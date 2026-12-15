import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { extname, resolve, sep } from "node:path";
import type pg from "pg";
import {
  buildKnowledgeQueryFromTicket,
  runTicketAssist,
  type EmbeddingProvider,
  type LLMProvider,
  type RetrievedChunk,
  type TicketAssistInput,
  type TicketAssistResult,
} from "@opspilot/ai";
import { formatTicketNumber, type Role } from "@opspilot/core";
import { writeAudit } from "../audit.js";
import { withTenant } from "../db.js";
import { env } from "../env.js";
import { AppError, forbidden, notFound } from "../errors.js";
import { resolveTenantAiRuntime } from "./aiSettings.js";
import { hybridSearchKnowledge } from "./knowledge.js";

const TEXT_ATTACHMENT_EXTENSIONS = new Set([
  ".txt",
  ".log",
  ".json",
  ".csv",
  ".md",
  ".yaml",
  ".yml",
  ".xml",
  ".sql",
  ".conf",
  ".ini",
  ".cfg",
  ".toml",
  ".err",
  ".out",
]);

const TEXT_ATTACHMENT_MIMES = new Set([
  "application/json",
  "application/xml",
  "application/yaml",
  "application/x-yaml",
  "application/sql",
]);

export function extractAttachmentTextExcerpt(
  filename: string,
  contentType: string,
  content: Buffer,
  maxChars = 2000,
): string | undefined {
  const mime = contentType.toLowerCase().split(";")[0]?.trim() ?? "";
  const ext = extname(filename).toLowerCase();
  const isText =
    mime.startsWith("text/") ||
    TEXT_ATTACHMENT_MIMES.has(mime) ||
    TEXT_ATTACHMENT_EXTENSIONS.has(ext);
  if (!isText) return undefined;

  const cleaned = content
    .subarray(0, Math.min(content.length, maxChars * 2))
    .toString("utf8")
    .replace(/\u0000/g, "")
    .trim();
  if (!cleaned) return undefined;
  return cleaned.slice(0, maxChars).trim();
}

export type AiTicketAssistRow = {
  id: string;
  tenant_id: string;
  ticket_id: string;
  requested_by_user_id: string | null;
  trigger_source: "manual" | "auto";
  idempotency_key: string;
  correlation_id: string;
  status: "completed" | "failed";
  provider: string;
  model: string;
  result: TicketAssistResult | null;
  citations: RetrievedChunk[];
  input_tokens: number;
  output_tokens: number;
  latency_ms: number;
  estimated_cost_usd: string | number;
  human_feedback: "helpful" | "inaccurate" | null;
  human_feedback_by: string | null;
  human_feedback_at: Date | null;
  error: string | null;
  created_at: Date;
};

type TicketSnapshotRow = {
  id: string;
  number: string;
  subject: string;
  description: string;
  status_key: string;
  category_name: string;
  priority_key: string;
  team_name: string | null;
  custom_fields: Record<string, unknown> | null;
};

async function loadTicketAssistContext(
  client: pg.PoolClient,
  tenantId: string,
  ticketId: string,
): Promise<TicketAssistInput> {
  const [ticketRes, settingsRes, commentsRes, attachmentsRes, categoriesRes, prioritiesRes] =
    await Promise.all([
      client.query<TicketSnapshotRow>(
        `select t.id, t.number, t.subject, t.description, t.custom_fields,
                s.key as status_key, c.name as category_name, p.key as priority_key,
                tm.name as team_name
         from tickets t
         join ticket_statuses s on s.tenant_id = t.tenant_id and s.id = t.status_id
         join categories c on c.tenant_id = t.tenant_id and c.id = t.category_id
         join priorities p on p.tenant_id = t.tenant_id and p.id = t.priority_id
         left join teams tm on tm.tenant_id = t.tenant_id and tm.id = t.team_id
         where t.tenant_id = $1 and t.id = $2 and t.deleted_at is null`,
        [tenantId, ticketId],
      ),
      client.query<{ ticket_prefix: string }>(
        `select ticket_prefix from tenant_settings where tenant_id = $1`,
        [tenantId],
      ),
      client.query<{
        author_name: string;
        visibility: "public" | "internal";
        body: string;
        created_at: Date;
      }>(
        `select u.display_name as author_name, c.visibility, c.body, c.created_at
         from ticket_comments c
         join users u on u.id = c.author_id
         where c.tenant_id = $1 and c.ticket_id = $2
         order by c.created_at asc
         limit 12`,
        [tenantId, ticketId],
      ),
      client.query<{
        filename: string;
        content_type: string;
        size: number;
        storage_key: string;
        content: Buffer | null;
      }>(
        `select filename, content_type, size, storage_key, content
         from ticket_attachments
         where tenant_id = $1 and ticket_id = $2
         order by created_at asc
         limit 6`,
        [tenantId, ticketId],
      ),
      client.query<{ slug: string; name: string }>(
        `select slug, name from categories
         where tenant_id = $1 and is_active = true
         order by name asc`,
        [tenantId],
      ),
      client.query<{ key: string; label: string; rank: number }>(
        `select key, label, rank from priorities
         where tenant_id = $1 and is_active = true
         order by rank asc`,
        [tenantId],
      ),
    ]);

  const ticket = ticketRes.rows[0];
  if (!ticket) notFound("Ticket not found");

  const prefix = settingsRes.rows[0]?.ticket_prefix ?? "OPS";
  const ticketNumber = formatTicketNumber(prefix, Number(ticket.number));
  const uploadRoot = resolve(env.UPLOAD_DIR);

  const attachments = await Promise.all(
    attachmentsRes.rows.map(async (row) => {
      let buf = row.content;
      if (!buf && row.size > 0 && row.size <= 512 * 1024) {
        const target = resolve(env.UPLOAD_DIR, row.storage_key);
        if (target.startsWith(`${uploadRoot}${sep}`)) {
          buf = await readFile(target).catch(() => null);
        }
      }
      const textExcerpt = buf
        ? extractAttachmentTextExcerpt(row.filename, row.content_type, buf)
        : undefined;
      return {
        filename: row.filename,
        contentType: row.content_type,
        size: Number(row.size),
        ...(textExcerpt ? { textExcerpt } : {}),
      };
    }),
  );

  return {
    ticketNumber,
    subject: ticket.subject,
    description: ticket.description,
    statusKey: ticket.status_key,
    categoryName: ticket.category_name,
    priorityKey: ticket.priority_key,
    teamName: ticket.team_name,
    customFields: ticket.custom_fields ?? {},
    comments: commentsRes.rows.map((c) => ({
      authorName: c.author_name,
      visibility: c.visibility,
      body: c.body,
      createdAt: c.created_at.toISOString(),
    })),
    attachments,
    availableCategories: categoriesRes.rows,
    availablePriorities: prioritiesRes.rows.map((p) => ({
      key: p.key,
      label: p.label,
      rank: Number(p.rank),
    })),
  };
}

export async function executeTicketAssist(input: {
  tenantId: string;
  ticketId: string;
  userId: string;
  role: Role;
  correlationId: string;
  idempotencyKey?: string;
  triggerSource?: "manual" | "auto";
  allowSystemTrigger?: boolean;
  providerOverride?: LLMProvider;
  embeddingProviderOverride?: EmbeddingProvider;
}): Promise<{ assist: AiTicketAssistRow; deduped: boolean }> {
  if (!input.allowSystemTrigger && input.role === "employee") {
    forbidden("AI Assist requires agent or administrator role");
  }

  const idemKey = input.idempotencyKey?.trim() || randomUUID();
  const triggerSource = input.triggerSource ?? "manual";

  // 1. Short DB transaction: resolve config, check idempotency/caps, load ticket + RAG context
  const prepared = await withTenant(input.tenantId, input.userId, async (client) => {
    const runtime = await resolveTenantAiRuntime(client, input.tenantId, {
      aiProvider: input.providerOverride,
      embeddingProvider: input.embeddingProviderOverride,
    });
    if (!runtime.enabled || !runtime.provider) {
      throw new AppError(
        503,
        "AI Assist is not configured for this workspace. Add an API key in Configuration -> AI Assistant.",
      );
    }

    const existing = await client.query<AiTicketAssistRow>(
      `select * from ai.ai_ticket_assists
       where tenant_id = $1 and idempotency_key = $2
       limit 1`,
      [input.tenantId, idemKey],
    );
    if (existing.rows[0]) {
      return { deduped: true as const, assist: existing.rows[0] };
    }

    const [hourlyRes, dailyRes] = await Promise.all([
      client.query<{ cnt: number }>(
        `select count(*)::int as cnt
         from ai.ai_ticket_assists
         where tenant_id = $1 and created_at >= now() - interval '1 hour'`,
        [input.tenantId],
      ),
      client.query<{ tokens: number }>(
        `select coalesce(sum(input_tokens + output_tokens), 0)::int as tokens
         from ai.ai_ticket_assists
         where tenant_id = $1 and created_at >= date_trunc('day', now())`,
        [input.tenantId],
      ),
    ]);

    if ((hourlyRes.rows[0]?.cnt ?? 0) >= runtime.maxRunsPerHour) {
      throw new AppError(429, "Hourly AI Assist limit reached for this workspace");
    }
    if ((dailyRes.rows[0]?.tokens ?? 0) >= runtime.dailyTokenCap) {
      throw new AppError(429, "Daily AI token cap reached for this workspace");
    }

    const ticketInput = await loadTicketAssistContext(client, input.tenantId, input.ticketId);
    const kbQuery = buildKnowledgeQueryFromTicket(ticketInput);
    const citations = await hybridSearchKnowledge(client, {
      tenantId: input.tenantId,
      query: kbQuery,
      topK: 4,
      embeddingProvider: runtime.embeddingProvider,
    });

    return {
      deduped: false as const,
      runtime,
      provider: runtime.provider,
      ticketInput,
      citations,
    };
  });

  if (prepared.deduped) {
    return { assist: prepared.assist, deduped: true };
  }

  // 2. Single fast LLM call outside DB transaction so no Postgres connection is held during HTTP latency
  try {
    const execution = await runTicketAssist({
      provider: prepared.provider,
      ticket: prepared.ticketInput,
      citations: prepared.citations,
      timeoutMs: env.AI_STEP_TIMEOUT_MS ?? 45_000,
    });

    const saved = await withTenant(input.tenantId, input.userId, async (client) => {
      const inserted = await client.query<AiTicketAssistRow>(
        `insert into ai.ai_ticket_assists
          (tenant_id, ticket_id, requested_by_user_id, trigger_source, idempotency_key,
           correlation_id, status, provider, model, result, citations,
           input_tokens, output_tokens, latency_ms, estimated_cost_usd)
         values ($1, $2, $3, $4, $5, $6, 'completed', $7, $8, $9, $10, $11, $12, $13, $14)
         on conflict (tenant_id, idempotency_key) do nothing
         returning *`,
        [
          input.tenantId,
          input.ticketId,
          input.userId,
          triggerSource,
          idemKey,
          input.correlationId,
          execution.provider,
          execution.model,
          JSON.stringify(execution.result),
          JSON.stringify(execution.citations),
          execution.inputTokens,
          execution.outputTokens,
          execution.latencyMs,
          execution.estimatedCostUsd,
        ],
      );

      let row = inserted.rows[0];
      if (!row) {
        const existing = await client.query<AiTicketAssistRow>(
          `select * from ai.ai_ticket_assists where tenant_id = $1 and idempotency_key = $2`,
          [input.tenantId, idemKey],
        );
        row = existing.rows[0]!;
        return { assist: row, deduped: true };
      }

      await writeAudit(
        client,
        input.tenantId,
        { id: input.userId, role: input.role },
        "ai.ticket_assisted",
        "ai_ticket_assist",
        row.id,
        null,
        {
          ticketId: input.ticketId,
          triggerSource,
          provider: execution.provider,
          model: execution.model,
          severity: execution.result.severity,
          prioritySuggestion: execution.result.prioritySuggestion,
          citationCount: execution.citations.length,
          latencyMs: execution.latencyMs,
        },
        input.correlationId,
      );

      return { assist: row, deduped: false };
    });

    return saved;
  } catch (caught) {
    const errorMessage = (caught instanceof Error ? caught.message : String(caught)).slice(0, 500);
    const failed = await withTenant(input.tenantId, input.userId, async (client) => {
      const inserted = await client.query<AiTicketAssistRow>(
        `insert into ai.ai_ticket_assists
          (tenant_id, ticket_id, requested_by_user_id, trigger_source, idempotency_key,
           correlation_id, status, provider, model, error)
         values ($1, $2, $3, $4, $5, $6, 'failed', $7, $8, $9)
         on conflict (tenant_id, idempotency_key) do nothing
         returning *`,
        [
          input.tenantId,
          input.ticketId,
          input.userId,
          triggerSource,
          idemKey,
          input.correlationId,
          prepared.runtime.providerName,
          prepared.runtime.model,
          errorMessage,
        ],
      );
      return inserted.rows[0] ?? null;
    });

    if (triggerSource === "manual") {
      throw new AppError(502, `AI provider failed: ${errorMessage}`);
    }
    if (failed) {
      return { assist: failed, deduped: false };
    }
    throw caught;
  }
}

export async function listTicketAssists(
  client: pg.PoolClient,
  tenantId: string,
  ticketId: string,
): Promise<AiTicketAssistRow[]> {
  const exists = await client.query(
    `select 1 from tickets where tenant_id = $1 and id = $2 and deleted_at is null`,
    [tenantId, ticketId],
  );
  if (exists.rowCount === 0) notFound("Ticket not found");

  const res = await client.query<AiTicketAssistRow>(
    `select * from ai.ai_ticket_assists
     where tenant_id = $1 and ticket_id = $2
     order by created_at desc
     limit 10`,
    [tenantId, ticketId],
  );
  return res.rows;
}

export async function submitAssistFeedback(
  client: pg.PoolClient,
  input: {
    tenantId: string;
    userId: string;
    role: Role;
    assistId: string;
    feedback: "helpful" | "inaccurate";
    correlationId: string;
  },
): Promise<AiTicketAssistRow> {
  if (input.role === "employee") {
    forbidden("AI feedback requires agent or administrator role");
  }

  const updated = await client.query<AiTicketAssistRow>(
    `update ai.ai_ticket_assists
     set human_feedback = $3,
         human_feedback_by = $4,
         human_feedback_at = now()
     where tenant_id = $1 and id = $2
     returning *`,
    [input.tenantId, input.assistId, input.feedback, input.userId],
  );
  const row = updated.rows[0];
  if (!row) notFound("AI assist record not found");

  await writeAudit(
    client,
    input.tenantId,
    { id: input.userId, role: input.role },
    "ai.assist_feedback_recorded",
    "ai_ticket_assist",
    row.id,
    null,
    { ticketId: row.ticket_id, feedback: input.feedback },
    input.correlationId,
  );

  return row;
}

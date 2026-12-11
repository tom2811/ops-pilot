import { randomUUID } from "node:crypto";
import type pg from "pg";
import {
  createLLMProvider,
  runIncidentTriage,
  type AiRunStatus,
  type EmbeddingProvider,
  type ExecutionBudget,
  type IncidentSnapshot,
  type LLMProvider,
  type RunIncidentTriageOutput,
  type TriageResult,
} from "@opspilot/ai";
import { formatTicketNumber, type Role } from "@opspilot/core";
import { writeAudit } from "../audit.js";
import { withTenant } from "../db.js";
import { env } from "../env.js";
import { AppError, forbidden, notFound } from "../errors.js";
import { hybridSearchKnowledge, resolveEmbeddingProvider } from "./knowledge.js";
import { assertCanRead, loadTicket } from "./tickets.js";

export type AiRunRow = {
  id: string;
  tenant_id: string;
  ticket_id: string;
  requested_by_user_id: string | null;
  trigger_source: "manual" | "outbox";
  idempotency_key: string;
  correlation_id: string;
  status: AiRunStatus;
  current_node: string | null;
  triage_output: TriageResult | null;
  final_output: Record<string, unknown> | null;
  budget: ExecutionBudget;
  error: string | null;
  started_at: Date | null;
  completed_at: Date | null;
  created_at: Date;
  updated_at: Date;
};

export type AiRunStepRow = {
  id: string;
  run_id: string;
  step_index: number;
  agent_key: string;
  node_name: string;
  status: string;
  input_summary: Record<string, unknown>;
  output_payload: Record<string, unknown> | null;
  duration_ms: number;
  input_tokens: number;
  output_tokens: number;
  error: string | null;
  created_at: Date;
};

export type AiToolExecutionRow = {
  id: string;
  run_id: string;
  step_id: string | null;
  tool_name: string;
  request_hash: string;
  status: string;
  latency_ms: number;
  output_summary: Record<string, unknown> | null;
  error: string | null;
  created_at: Date;
};

export type AiModelUsageRow = {
  id: string;
  run_id: string;
  agent_key: string;
  provider: string;
  model: string;
  prompt_version: string;
  input_tokens: number;
  output_tokens: number;
  latency_ms: number;
  estimated_cost_usd: string;
  created_at: Date;
};

const TEXT_ATTACHMENT_EXTENSIONS = /\.(log|txt|json|ya?ml|csv|md|conf|ini|xml)$/i;

export function extractAttachmentTextExcerpt(
  filename: string,
  contentType: string,
  content: Buffer | null,
  maxBytes = 2048,
): string | undefined {
  if (!content || content.length === 0) return undefined;
  const isText =
    contentType.startsWith("text/") ||
    contentType === "application/json" ||
    contentType === "application/xml" ||
    TEXT_ATTACHMENT_EXTENSIONS.test(filename);
  if (!isText) return undefined;
  const slice = content.subarray(0, maxBytes);
  const decoded = slice.toString("utf8").replace(/\u0000/g, "").trim();
  return decoded.length > 0 ? decoded : undefined;
}

export function resolveAiProvider(override?: LLMProvider): LLMProvider | null {
  if (override) return override;
  if (!env.AI_ENABLED) return null;
  if (env.LLM_PROVIDER !== "ollama" && env.LLM_PROVIDER !== "vllm" && !env.LLM_API_KEY) {
    return null;
  }
  return createLLMProvider({
    provider: env.LLM_PROVIDER,
    baseUrl: env.LLM_BASE_URL,
    apiKey: env.LLM_API_KEY,
    model: env.LLM_MODEL,
  });
}

export async function fetchIncidentSnapshotForTicket(
  client: pg.PoolClient,
  tenantId: string,
  ticketId: string,
): Promise<IncidentSnapshot> {
  const [ticketRes, commentsRes, attachmentsRes, categoriesRes, prioritiesRes, teamsRes, settingsRes] =
    await Promise.all([
      client.query<{
        id: string;
        number: string;
        subject: string;
        description: string;
        custom_fields: Record<string, unknown>;
        created_at: Date;
        status_key: string;
        status_stage: string;
        category_slug: string;
        category_name: string;
        priority_key: string;
        priority_label: string;
        team_name: string | null;
      }>(
        `select t.id, t.number, t.subject, t.description, t.custom_fields, t.created_at,
                s.key as status_key, s.stage as status_stage,
                c.slug as category_slug, c.name as category_name,
                p.key as priority_key, p.label as priority_label,
                tm.name as team_name
         from tickets t
         join ticket_statuses s on s.tenant_id = t.tenant_id and s.id = t.status_id
         join categories c on c.tenant_id = t.tenant_id and c.id = t.category_id
         join priorities p on p.tenant_id = t.tenant_id and p.id = t.priority_id
         left join teams tm on tm.tenant_id = t.tenant_id and tm.id = t.team_id
         where t.tenant_id = $1 and t.id = $2`,
        [tenantId, ticketId],
      ),
      client.query<{
        id: string;
        author_name: string;
        visibility: "public" | "internal";
        body: string;
        created_at: Date;
      }>(
        `select c.id, u.display_name as author_name, c.visibility, c.body, c.created_at
         from ticket_comments c
         join users u on u.id = c.author_id
         where c.tenant_id = $1 and c.ticket_id = $2
         order by c.created_at asc
         limit 12`,
        [tenantId, ticketId],
      ),
      client.query<{
        id: string;
        filename: string;
        content_type: string;
        size: number;
        content: Buffer | null;
      }>(
        `select id, filename, content_type, size, content
         from ticket_attachments
         where tenant_id = $1 and ticket_id = $2
         order by created_at asc
         limit 6`,
        [tenantId, ticketId],
      ),
      client.query<{ slug: string; name: string }>(
        `select slug, name from categories where tenant_id = $1 and is_active = true order by name`,
        [tenantId],
      ),
      client.query<{ key: string; label: string; rank: number }>(
        `select key, label, rank from priorities where tenant_id = $1 order by rank`,
        [tenantId],
      ),
      client.query<{ slug: string; name: string }>(
        `select slug, name from teams where tenant_id = $1 order by name`,
        [tenantId],
      ),
      client.query<{ ticket_prefix: string }>(
        `select ticket_prefix from tenant_settings where tenant_id = $1`,
        [tenantId],
      ),
    ]);

  const row = ticketRes.rows[0];
  if (!row) notFound("Ticket not found");

  const prefix = settingsRes.rows[0]?.ticket_prefix ?? "OPS";

  return {
    incident: {
      ticketId: row.id,
      ticketNumber: formatTicketNumber(prefix, row.number),
      subject: row.subject,
      description: row.description,
      statusKey: row.status_key,
      statusStage: row.status_stage,
      categoryKey: row.category_slug,
      categoryName: row.category_name,
      priorityKey: row.priority_key,
      priorityName: row.priority_label,
      teamName: row.team_name,
      customFields: row.custom_fields ?? {},
      comments: commentsRes.rows.map((c) => ({
        id: c.id,
        authorName: c.author_name,
        visibility: c.visibility,
        body: c.body,
        createdAt: c.created_at.toISOString(),
      })),
      attachments: attachmentsRes.rows.map((a) => ({
        id: a.id,
        filename: a.filename,
        contentType: a.content_type,
        sizeBytes: a.size,
        textExcerpt: extractAttachmentTextExcerpt(a.filename, a.content_type, a.content),
      })),
      createdAt: row.created_at.toISOString(),
    },
    taxonomy: {
      categories: categoriesRes.rows.map((c) => ({ key: c.slug, name: c.name })),
      priorities: prioritiesRes.rows.map((p) => ({ key: p.key, name: p.label, rank: p.rank })),
      teams: teamsRes.rows.map((t) => ({ key: t.slug, name: t.name })),
    },
  };
}

async function checkAiRateLimits(
  client: pg.PoolClient,
  tenantId: string,
  userId: string,
): Promise<void> {
  const [runsCount, tokensSum] = await Promise.all([
    client.query<{ count: number }>(
      `select count(*)::int as count
       from ai.ai_runs
       where tenant_id = $1
         and requested_by_user_id = $2
         and created_at > now() - interval '1 hour'`,
      [tenantId, userId],
    ),
    client.query<{ total: string }>(
      `select coalesce(sum(input_tokens + output_tokens), 0)::text as total
       from ai.ai_model_usage
       where tenant_id = $1
         and created_at > now() - interval '24 hours'`,
      [tenantId],
    ),
  ]);

  const userRuns = runsCount.rows[0]?.count ?? 0;
  if (userRuns >= env.AI_MAX_RUNS_PER_HOUR) {
    throw new AppError(
      429,
      `Hourly AI investigation limit (${env.AI_MAX_RUNS_PER_HOUR}/hour) reached. Try again later.`,
    );
  }

  const dailyTokens = Number(tokensSum.rows[0]?.total ?? "0");
  if (dailyTokens >= env.AI_DAILY_TOKEN_CAP) {
    throw new AppError(429, "Daily workspace AI token budget reached. Try again tomorrow.");
  }
}

async function persistRunOutcome(
  tenantId: string,
  userId: string,
  runId: string,
  ticketId: string,
  correlationId: string,
  outcome: RunIncidentTriageOutput,
): Promise<void> {
  await withTenant(tenantId, userId, async (client) => {
    const stepIdByNode = new Map<string, string>();
    for (const step of outcome.steps) {
      const inserted = await client.query<{ id: string }>(
        `insert into ai.ai_run_steps
          (tenant_id, run_id, step_index, agent_key, node_name, status, input_summary,
           output_payload, duration_ms, input_tokens, output_tokens, error)
         values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)
         on conflict (tenant_id, run_id, step_index) do nothing
         returning id`,
        [
          tenantId,
          runId,
          step.stepIndex,
          step.agentKey,
          step.nodeName,
          step.status,
          JSON.stringify(step.inputSummary),
          step.outputPayload ? JSON.stringify(step.outputPayload) : null,
          step.durationMs,
          step.inputTokens,
          step.outputTokens,
          step.error,
        ],
      );
      if (inserted.rows[0]?.id) {
        stepIdByNode.set(step.nodeName, inserted.rows[0].id);
      }
    }

    for (const tool of outcome.toolExecutions) {
      const linkedStepId =
        tool.toolName === "search_knowledge_base"
          ? (stepIdByNode.get("retrieve_knowledge") ?? null)
          : (stepIdByNode.get("fetch_incident_context") ?? null);
      await client.query(
        `insert into ai.ai_tool_executions
          (tenant_id, run_id, step_id, tool_name, request_hash, status, latency_ms, output_summary, error)
         values ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
        [
          tenantId,
          runId,
          linkedStepId,
          tool.toolName,
          tool.requestHash,
          tool.status,
          tool.latencyMs,
          tool.outputSummary ? JSON.stringify(tool.outputSummary) : null,
          tool.error,
        ],
      );
    }

    for (const usage of outcome.modelUsages) {
      await client.query(
        `insert into ai.ai_model_usage
          (tenant_id, run_id, agent_key, provider, model, prompt_version,
           input_tokens, output_tokens, latency_ms, estimated_cost_usd)
         values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`,
        [
          tenantId,
          runId,
          usage.agentKey,
          usage.provider,
          usage.model,
          usage.promptVersion,
          usage.inputTokens,
          usage.outputTokens,
          usage.latencyMs,
          usage.estimatedCostUsd,
        ],
      );
    }

    const finalOutput = outcome.triage
      ? {
          triage: outcome.triage,
          evidence: outcome.evidence,
          retrieved_knowledge: outcome.retrievedKnowledge,
        }
      : null;

    await client.query(
      `update ai.ai_runs
       set status = $3,
           current_node = $4,
           triage_output = $5,
           final_output = $6,
           budget = $7,
           error = $8,
           completed_at = now(),
           updated_at = now()
       where tenant_id = $1 and id = $2`,
      [
        tenantId,
        runId,
        outcome.status,
        outcome.currentNode,
        outcome.triage ? JSON.stringify(outcome.triage) : null,
        finalOutput ? JSON.stringify(finalOutput) : null,
        JSON.stringify(outcome.budget),
        outcome.error,
      ],
    );

    await writeAudit(
      client,
      tenantId,
      { id: null, role: "ai_agent" },
      outcome.status === "completed" ? "ai.investigation_completed" : "ai.investigation_failed",
      "ticket",
      ticketId,
      null,
      {
        runId,
        status: outcome.status,
        severity: outcome.triage?.severity ?? null,
        categoryKey: outcome.triage?.categoryKey ?? null,
        tokensUsed: outcome.budget.tokensUsed,
        error: outcome.error,
      },
      correlationId,
    );
  });
}

export async function startTicketInvestigation(input: {
  tenantId: string;
  tenantSlug: string;
  ticketId: string;
  userId: string;
  role: Role;
  correlationId: string;
  idempotencyKey?: string;
  providerOverride?: LLMProvider;
  embeddingProviderOverride?: EmbeddingProvider;
  onBackgroundError?: (error: unknown) => void;
}): Promise<{ run: AiRunRow; deduped: boolean }> {
  if (input.role === "employee") {
    forbidden("AI investigations are restricted to agents and administrators");
  }

  const provider = resolveAiProvider(input.providerOverride);
  if (!provider) {
    throw new AppError(
      503,
      "AI investigations are not configured on this server. Set AI_ENABLED=true and LLM credentials.",
    );
  }

  const idempotencyKey = input.idempotencyKey?.trim() || `manual:${input.ticketId}:${randomUUID()}`;

  const { run, deduped } = await withTenant(input.tenantId, input.userId, async (client) => {
    const ticket = await loadTicket(client, input.tenantId, input.ticketId);
    if (!ticket) notFound("Ticket not found");
    await assertCanRead(client, ticket, input.userId, input.role);

    const existing = await client.query<AiRunRow>(
      `select * from ai.ai_runs where tenant_id = $1 and idempotency_key = $2`,
      [input.tenantId, idempotencyKey],
    );
    if (existing.rows[0]) {
      return { run: existing.rows[0], deduped: true };
    }

    await checkAiRateLimits(client, input.tenantId, input.userId);

    const created = await client.query<AiRunRow>(
      `insert into ai.ai_runs
        (tenant_id, ticket_id, requested_by_user_id, trigger_source, idempotency_key,
         correlation_id, status, current_node, started_at)
       values ($1, $2, $3, 'manual', $4, $5, 'running', 'fetch_incident_context', now())
       returning *`,
      [input.tenantId, input.ticketId, input.userId, idempotencyKey, input.correlationId],
    );
    const createdRun = created.rows[0]!;

    await writeAudit(
      client,
      input.tenantId,
      { id: input.userId, role: input.role },
      "ai.investigation_started",
      "ticket",
      input.ticketId,
      null,
      { runId: createdRun.id, provider: provider.providerName, model: provider.model },
      input.correlationId,
    );

    return { run: createdRun, deduped: false };
  });

  if (!deduped) {
    const embeddingProvider = resolveEmbeddingProvider(input.embeddingProviderOverride);
    void (async () => {
      try {
        const outcome = await runIncidentTriage(
          {
            runId: run.id,
            tenantId: input.tenantId,
            tenantSlug: input.tenantSlug,
            ticketId: input.ticketId,
            correlationId: input.correlationId,
          },
          {
            provider,
            fetchIncidentSnapshot: ({ tenantId, ticketId }) =>
              withTenant(tenantId, input.userId, (client) =>
                fetchIncidentSnapshotForTicket(client, tenantId, ticketId),
              ),
            searchKnowledgeBase: ({ tenantId, query, topK }) =>
              withTenant(tenantId, input.userId, (client) =>
                hybridSearchKnowledge(client, {
                  tenantId,
                  query,
                  topK,
                  embeddingProvider,
                }),
              ),
          },
        );
        await persistRunOutcome(
          input.tenantId,
          input.userId,
          run.id,
          input.ticketId,
          input.correlationId,
          outcome,
        );
      } catch (caught) {
        input.onBackgroundError?.(caught);
        const message = caught instanceof Error ? caught.message : String(caught);
        await withTenant(input.tenantId, input.userId, async (client) => {
          await client.query(
            `update ai.ai_runs
             set status = 'failed', error = $3, completed_at = now(), updated_at = now()
             where tenant_id = $1 and id = $2`,
            [input.tenantId, run.id, message.slice(0, 2000)],
          );
        }).catch(() => {});
      }
    })();
  }

  return { run, deduped };
}

export async function listTicketAiRuns(
  client: pg.PoolClient,
  tenantId: string,
  ticketId: string,
): Promise<AiRunRow[]> {
  const result = await client.query<AiRunRow>(
    `select * from ai.ai_runs
     where tenant_id = $1 and ticket_id = $2
     order by created_at desc
     limit 20`,
    [tenantId, ticketId],
  );
  return result.rows;
}

export async function getAiRunDetail(
  client: pg.PoolClient,
  tenantId: string,
  runId: string,
): Promise<{
  run: AiRunRow;
  steps: AiRunStepRow[];
  tool_executions: AiToolExecutionRow[];
  model_usage: AiModelUsageRow[];
}> {
  const [runRes, stepsRes, toolsRes, usageRes] = await Promise.all([
    client.query<AiRunRow>(`select * from ai.ai_runs where tenant_id = $1 and id = $2`, [
      tenantId,
      runId,
    ]),
    client.query<AiRunStepRow>(
      `select * from ai.ai_run_steps where tenant_id = $1 and run_id = $2 order by step_index asc`,
      [tenantId, runId],
    ),
    client.query<AiToolExecutionRow>(
      `select * from ai.ai_tool_executions where tenant_id = $1 and run_id = $2 order by created_at asc`,
      [tenantId, runId],
    ),
    client.query<AiModelUsageRow>(
      `select * from ai.ai_model_usage where tenant_id = $1 and run_id = $2 order by created_at asc`,
      [tenantId, runId],
    ),
  ]);

  const run = runRes.rows[0];
  if (!run) notFound("AI investigation run not found");

  return {
    run,
    steps: stepsRes.rows,
    tool_executions: toolsRes.rows,
    model_usage: usageRes.rows,
  };
}

import { randomUUID } from "node:crypto";
import type pg from "pg";
import {
  createLLMProvider,
  createModelRouter,
  runIncidentTriage,
  runMultiAgentInvestigation,
  type A2AMessageEnvelope,
  type A2ATaskRecord,
  type AiRunStatus,
  type DiagnosisResult,
  type EmbeddingProvider,
  type EpisodicWriteback,
  type EvaluationResult,
  type ExecutionBudget,
  type IncidentSnapshot,
  type InvestigationPlan,
  type LLMProvider,
  type MemoryRecord,
  type ModelRouter,
  type ResolutionProposal,
  type RunIncidentTriageOutput,
  type RunMultiAgentOutput,
  type SpecialistFinding,
  type TriageResult,
  type WorkingMemorySnapshot,
} from "@opspilot/ai";
import { formatTicketNumber, type Role } from "@opspilot/core";
import { writeAudit } from "../audit.js";
import { withTenant } from "../db.js";
import { env } from "../env.js";
import { AppError, forbidden, notFound } from "../errors.js";
import {
  listApprovals,
  persistProposedApprovals,
  type AiApprovalRow,
} from "./approvals.js";
import { resolveTenantAiRuntime } from "./aiSettings.js";
import { hybridSearchKnowledge } from "./knowledge.js";
import {
  recallTenantMemories,
  upsertEpisodicMemory,
  type AiMemoryRow,
} from "./memory.js";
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
  human_feedback: "helpful" | "inaccurate" | null;
  human_feedback_note: string | null;
  human_feedback_by: string | null;
  human_feedback_at: Date | null;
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

export type AiPlanRow = {
  id: string;
  run_id: string;
  version: number;
  objective: string;
  strategy: string;
  revision_reason: string | null;
  status: string;
  created_at: Date;
};

export type AiPlanTaskRow = {
  id: string;
  plan_id: string;
  run_id: string;
  task_key: string;
  assigned_agent: string;
  title: string;
  instructions: string;
  depends_on: string[];
  status: string;
  output: SpecialistFinding | null;
  error: string | null;
  created_at: Date;
};

export type AiEvaluationRow = {
  id: string;
  run_id: string;
  iteration: number;
  verdict: string;
  confidence: string;
  evidence_sufficiency: string;
  issues: string[];
  missing_checks: string[];
  feedback: string;
  created_at: Date;
};

export type AiA2ATaskRow = {
  id: string;
  run_id: string;
  correlation_id: string;
  idempotency_key: string;
  task_type: string;
  sender_agent: string;
  recipient_agent: string;
  status: string;
  payload: Record<string, unknown>;
  constraints: Record<string, unknown>;
  result: Record<string, unknown> | null;
  error: string | null;
  attempt_count: number;
  deadline_at: Date | null;
  started_at: Date | null;
  completed_at: Date | null;
  created_at: Date;
};

export type AiA2AMessageRow = {
  id: string;
  run_id: string;
  task_id: string | null;
  correlation_id: string;
  idempotency_key: string;
  message_type: string;
  sender_agent: string;
  recipient_agent: string;
  payload: Record<string, unknown>;
  constraints: Record<string, unknown>;
  result_status: string | null;
  auth_signature: string;
  deadline_at: Date | null;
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

export function resolveModelRouter(
  defaultProvider: LLMProvider,
  override?: LLMProvider,
  source?: "override" | "tenant_byok" | "server_default" | "disabled",
): ModelRouter {
  if (
    override ||
    source === "tenant_byok" ||
    !env.AI_REASONING_PROVIDER ||
    !env.AI_REASONING_MODEL
  ) {
    return createModelRouter({ defaultProvider });
  }
  const reasoningProvider = createLLMProvider({
    provider: env.AI_REASONING_PROVIDER,
    baseUrl: env.AI_REASONING_BASE_URL,
    apiKey: env.AI_REASONING_API_KEY ?? env.LLM_API_KEY,
    model: env.AI_REASONING_MODEL,
  });
  return createModelRouter({
    defaultProvider,
    routes: {
      diagnosis: reasoningProvider,
      evaluator: reasoningProvider,
      resolution: reasoningProvider,
    },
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
  limits: { maxRunsPerHour: number; dailyTokenCap: number },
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
  if (userRuns >= limits.maxRunsPerHour) {
    throw new AppError(
      429,
      `Hourly AI investigation limit (${limits.maxRunsPerHour}/hour) reached. Try again later.`,
    );
  }

  const dailyTokens = Number(tokensSum.rows[0]?.total ?? "0");
  if (dailyTokens >= limits.dailyTokenCap) {
    throw new AppError(429, "Daily workspace AI token budget reached. Try again tomorrow.");
  }
}

type PersistableOutcome = RunIncidentTriageOutput & {
  retrievedMemories?: MemoryRecord[];
  workingMemory?: WorkingMemorySnapshot | null;
  episodicWriteback?: EpisodicWriteback | null;
  plans?: InvestigationPlan[];
  specialistFindings?: SpecialistFinding[];
  diagnosis?: DiagnosisResult | null;
  evaluations?: EvaluationResult[];
  resolutionProposal?: ResolutionProposal | null;
  a2aTasks?: A2ATaskRecord[];
  a2aMessages?: A2AMessageEnvelope[];
};

async function persistRunOutcome(
  tenantId: string,
  userId: string,
  runId: string,
  ticketId: string,
  correlationId: string,
  outcome: PersistableOutcome,
  embeddingProvider?: EmbeddingProvider | null,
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
        tool.toolName === "search_knowledge_base" || tool.toolName === "recall_memories"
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

    const plans = outcome.plans ?? [];
    const findings = outcome.specialistFindings ?? [];
    for (let pIdx = 0; pIdx < plans.length; pIdx += 1) {
      const plan = plans[pIdx]!;
      const isLast = pIdx === plans.length - 1;
      const planStatus = !isLast
        ? "revised"
        : outcome.status === "completed" || outcome.status === "awaiting_approval"
          ? "completed"
          : "failed";
      const insertedPlan = await client.query<{ id: string }>(
        `insert into ai.ai_plans
          (tenant_id, run_id, version, objective, strategy, revision_reason, status)
         values ($1, $2, $3, $4, $5, $6, $7)
         on conflict (tenant_id, run_id, version) do update set status = excluded.status, updated_at = now()
         returning id`,
        [tenantId, runId, plan.version, plan.objective, plan.strategy, plan.revisionReason, planStatus],
      );
      const planId = insertedPlan.rows[0]!.id;

      for (const task of plan.tasks) {
        const finding = findings.find(
          (f) => f.planVersion === plan.version && f.taskKey === task.taskKey,
        );
        const taskStatus = finding ? finding.status : "skipped";
        await client.query(
          `insert into ai.ai_plan_tasks
            (tenant_id, plan_id, run_id, task_key, assigned_agent, title, instructions, depends_on, status, output, error, completed_at)
           values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, now())
           on conflict (tenant_id, plan_id, task_key) do nothing`,
          [
            tenantId,
            planId,
            runId,
            task.taskKey,
            task.assignedAgent,
            task.title,
            task.instructions,
            JSON.stringify(task.dependsOn),
            taskStatus,
            finding ? JSON.stringify(finding) : null,
            finding?.error ?? null,
          ],
        );
      }
    }

    for (const evaluation of outcome.evaluations ?? []) {
      await client.query(
        `insert into ai.ai_evaluations
          (tenant_id, run_id, iteration, verdict, confidence, evidence_sufficiency, issues, missing_checks, feedback)
         values ($1, $2, $3, $4, $5, $6, $7, $8, $9)
         on conflict (tenant_id, run_id, iteration) do nothing`,
        [
          tenantId,
          runId,
          evaluation.iteration,
          evaluation.verdict,
          evaluation.confidence,
          evaluation.evidenceSufficiency,
          JSON.stringify(evaluation.issues),
          JSON.stringify(evaluation.missingChecks),
          evaluation.feedback,
        ],
      );
    }

    const persistedTaskIds = new Map<string, string>();
    for (const task of outcome.a2aTasks ?? []) {
      const insertedTask = await client.query<{ id: string }>(
        `insert into ai.ai_tasks
          (tenant_id, id, run_id, correlation_id, idempotency_key, task_type, sender_agent,
           recipient_agent, status, payload, constraints, result, error, attempt_count,
           deadline_at, started_at, completed_at)
         values ($1, $2, $3, $4, $5, $6, $7, $8, $9::ai.a2a_task_status, $10, $11, $12, $13, $14, $15, $16, $17)
         on conflict (tenant_id, idempotency_key) do nothing
         returning id`,
        [
          tenantId,
          task.id,
          runId,
          task.correlationId,
          task.idempotencyKey,
          task.taskType,
          task.senderAgent,
          task.recipientAgent,
          task.status,
          JSON.stringify(task.payload),
          JSON.stringify(task.constraints),
          task.result ? JSON.stringify(task.result) : null,
          task.error,
          task.attemptCount,
          task.deadlineAt,
          task.startedAt,
          task.completedAt,
        ],
      );
      if (insertedTask.rows[0]?.id) {
        persistedTaskIds.set(task.id, insertedTask.rows[0].id);
      }
    }

    for (const msg of outcome.a2aMessages ?? []) {
      const linkedTaskId = msg.taskId ? (persistedTaskIds.get(msg.taskId) ?? null) : null;
      await client.query(
        `insert into ai.ai_messages
          (tenant_id, id, run_id, task_id, correlation_id, idempotency_key, message_type,
           sender_agent, recipient_agent, payload, constraints, result_status, auth_signature, deadline_at)
         values ($1, $2, $3, $4, $5, $6, $7::ai.a2a_message_type, $8, $9, $10, $11, $12, $13, $14)
         on conflict (tenant_id, idempotency_key) do nothing`,
        [
          tenantId,
          msg.id,
          runId,
          linkedTaskId,
          msg.correlationId,
          msg.idempotencyKey,
          msg.messageType,
          msg.senderAgent,
          msg.recipientAgent,
          JSON.stringify(msg.payload),
          JSON.stringify(msg.constraints ?? {}),
          msg.resultStatus,
          msg.authSignature,
          msg.deadlineAt,
        ],
      );
    }

    if (outcome.resolutionProposal && outcome.resolutionProposal.actions.length > 0) {
      await persistProposedApprovals(client, {
        tenantId,
        runId,
        ticketId,
        actions: outcome.resolutionProposal.actions,
      });
    }

    const finalOutput = outcome.triage
      ? {
          triage: outcome.triage,
          evidence: outcome.evidence,
          retrieved_knowledge: outcome.retrievedKnowledge,
          retrieved_memories: outcome.retrievedMemories ?? [],
          working_memory: outcome.workingMemory ?? null,
          plans,
          specialist_findings: findings,
          diagnosis: outcome.diagnosis ?? null,
          evaluations: outcome.evaluations ?? [],
          resolution_proposal: outcome.resolutionProposal ?? null,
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
  mode?: "full" | "triage";
  triggerSource?: "manual" | "outbox";
  allowSystemTrigger?: boolean;
  providerOverride?: LLMProvider;
  embeddingProviderOverride?: EmbeddingProvider;
  onBackgroundError?: (error: unknown) => void;
}): Promise<{ run: AiRunRow; deduped: boolean }> {
  if (input.role === "employee" && !input.allowSystemTrigger) {
    forbidden("AI investigations are restricted to agents and administrators");
  }

  const idempotencyKey = input.idempotencyKey?.trim() || `manual:${input.ticketId}:${randomUUID()}`;
  const triggerSource = input.triggerSource ?? "manual";

  const { run, deduped, runtime } = await withTenant(input.tenantId, input.userId, async (client) => {
    const resolved = await resolveTenantAiRuntime(client, input.tenantId, {
      aiProvider: input.providerOverride,
      embeddingProvider: input.embeddingProviderOverride,
    });
    if (!resolved.provider) {
      throw new AppError(
        503,
        "AI investigations are not configured for this workspace. Configure an AI provider in AI operations settings.",
      );
    }

    const ticket = await loadTicket(client, input.tenantId, input.ticketId);
    if (!ticket) notFound("Ticket not found");
    if (!input.allowSystemTrigger) {
      await assertCanRead(client, ticket, input.userId, input.role);
    }

    const existing = await client.query<AiRunRow>(
      `select * from ai.ai_runs where tenant_id = $1 and idempotency_key = $2`,
      [input.tenantId, idempotencyKey],
    );
    if (existing.rows[0]) {
      return { run: existing.rows[0], deduped: true, runtime: resolved };
    }

    await checkAiRateLimits(client, input.tenantId, input.userId, {
      maxRunsPerHour: resolved.maxRunsPerHour,
      dailyTokenCap: resolved.dailyTokenCap,
    });

    const created = await client.query<AiRunRow>(
      `insert into ai.ai_runs
        (tenant_id, ticket_id, requested_by_user_id, trigger_source, idempotency_key,
         correlation_id, status, current_node, started_at)
       values ($1, $2, $3, $4, $5, $6, 'running', 'fetch_incident_context', now())
       returning *`,
      [input.tenantId, input.ticketId, input.userId, triggerSource, idempotencyKey, input.correlationId],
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
      {
        runId: createdRun.id,
        provider: resolved.provider.providerName,
        model: resolved.provider.model,
        source: resolved.source,
        triggerSource,
      },
      input.correlationId,
    );

    return { run: createdRun, deduped: false, runtime: resolved };
  });

  if (!deduped && runtime.provider) {
    const provider = runtime.provider;
    const embeddingProvider = runtime.embeddingProvider;
    const providerRouter = resolveModelRouter(provider, input.providerOverride, runtime.source);
    const mode = input.mode ?? runtime.defaultMode;
    void (async () => {
      try {
        const disabledRes = await withTenant(input.tenantId, input.userId, (client) =>
          client.query<{ agent_key: string }>(
            `select agent_key from ai.ai_agent_definitions where tenant_id = $1 and is_active = false`,
            [input.tenantId],
          ),
        );
        const disabledAgents = disabledRes.rows.map((r) => r.agent_key);

        const deps = {
          provider,
          providerRouter,
          fetchIncidentSnapshot: ({ tenantId, ticketId }: { tenantId: string; ticketId: string }) =>
            withTenant(tenantId, input.userId, (client) =>
              fetchIncidentSnapshotForTicket(client, tenantId, ticketId),
            ),
          searchKnowledgeBase: ({
            tenantId,
            query,
            topK,
          }: {
            tenantId: string;
            query: string;
            topK: number;
          }) =>
            withTenant(tenantId, input.userId, (client) =>
              hybridSearchKnowledge(client, {
                tenantId,
                query,
                topK,
                embeddingProvider,
              }),
            ),
          recallMemories: ({
            tenantId,
            query,
            layers,
            topK,
          }: {
            tenantId: string;
            query: string;
            layers: ("episodic" | "semantic")[];
            topK: number;
          }) =>
            withTenant(tenantId, input.userId, (client) =>
              recallTenantMemories(client, {
                tenantId,
                query,
                layers,
                topK,
                embeddingProvider,
              }),
            ),
          onNodeProgress: async (nodeName: string) => {
            await withTenant(input.tenantId, input.userId, async (client) => {
              await client.query(
                `update ai.ai_runs
                 set current_node = $3, updated_at = now()
                 where tenant_id = $1 and id = $2 and status = 'running'`,
                [input.tenantId, run.id, nodeName],
              );
            }).catch(() => {});
          },
          a2aSecret: env.AI_A2A_SECRET ?? env.INBOUND_WEBHOOK_SECRET,
        };
        const stepTimeoutMs =
          env.AI_STEP_TIMEOUT_MS ?? (provider.providerName === "ollama" ? 180_000 : 45_000);
        const runInput = {
          runId: run.id,
          tenantId: input.tenantId,
          tenantSlug: input.tenantSlug,
          ticketId: input.ticketId,
          correlationId: input.correlationId,
          enableResolution: mode === "full",
          disabledAgents,
          budget: { timeoutMs: stepTimeoutMs },
        };
        const outcome: PersistableOutcome =
          mode === "triage"
            ? await runIncidentTriage(runInput, deps)
            : ((await runMultiAgentInvestigation(runInput, deps)) satisfies RunMultiAgentOutput);

        await persistRunOutcome(
          input.tenantId,
          input.userId,
          run.id,
          input.ticketId,
          input.correlationId,
          outcome,
          embeddingProvider,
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

export async function reconcileStaleAiRuns(
  client: pg.PoolClient,
  tenantId: string,
  staleMinutes = 10,
): Promise<number> {
  const res = await client.query(
    `update ai.ai_runs
     set status = 'failed',
         error = coalesce(error, 'Investigation interrupted by server restart or timeout'),
         completed_at = now(),
         updated_at = now()
     where tenant_id = $1
       and status in ('queued', 'running')
       and updated_at < now() - ($2::text || ' minutes')::interval`,
    [tenantId, String(staleMinutes)],
  );
  return res.rowCount ?? 0;
}

export async function listTicketAiRuns(
  client: pg.PoolClient,
  tenantId: string,
  ticketId: string,
): Promise<AiRunRow[]> {
  await reconcileStaleAiRuns(client, tenantId);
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
  plans: AiPlanRow[];
  plan_tasks: AiPlanTaskRow[];
  evaluations: AiEvaluationRow[];
  a2a_tasks: AiA2ATaskRow[];
  a2a_messages: AiA2AMessageRow[];
  run_memories: AiMemoryRow[];
  approvals: AiApprovalRow[];
}> {
  await reconcileStaleAiRuns(client, tenantId);
  const [
    runRes,
    stepsRes,
    toolsRes,
    usageRes,
    plansRes,
    tasksRes,
    evalsRes,
    a2aTasksRes,
    a2aMsgsRes,
    runMemRes,
    approvals,
  ] = await Promise.all([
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
    client.query<AiPlanRow>(
      `select * from ai.ai_plans where tenant_id = $1 and run_id = $2 order by version asc`,
      [tenantId, runId],
    ),
    client.query<AiPlanTaskRow>(
      `select * from ai.ai_plan_tasks where tenant_id = $1 and run_id = $2 order by created_at asc`,
      [tenantId, runId],
    ),
    client.query<AiEvaluationRow>(
      `select * from ai.ai_evaluations where tenant_id = $1 and run_id = $2 order by iteration asc`,
      [tenantId, runId],
    ),
    client.query<AiA2ATaskRow>(
      `select * from ai.ai_tasks where tenant_id = $1 and run_id = $2 order by created_at asc`,
      [tenantId, runId],
    ),
    client.query<AiA2AMessageRow>(
      `select * from ai.ai_messages where tenant_id = $1 and run_id = $2 order by created_at asc`,
      [tenantId, runId],
    ),
    client.query<AiMemoryRow>(
      `select id, tenant_id, memory_layer, scope_run_id, scope_ticket_id, memory_key,
              title, summary, content, tags, confidence, source_agent, created_by,
              expires_at, created_at, updated_at
       from ai.ai_memories
       where tenant_id = $1 and scope_run_id = $2
       order by created_at asc`,
      [tenantId, runId],
    ),
    listApprovals(client, { tenantId, runId }),
  ]);

  const run = runRes.rows[0];
  if (!run) notFound("AI investigation run not found");

  return {
    run,
    steps: stepsRes.rows,
    tool_executions: toolsRes.rows,
    model_usage: usageRes.rows,
    plans: plansRes.rows,
    plan_tasks: tasksRes.rows,
    evaluations: evalsRes.rows,
    a2a_tasks: a2aTasksRes.rows,
    a2a_messages: a2aMsgsRes.rows,
    run_memories: runMemRes.rows,
    approvals,
  };
}

export async function submitAiRunFeedback(
  client: pg.PoolClient,
  input: {
    tenantId: string;
    userId: string;
    role: Role;
    runId: string;
    feedback: "helpful" | "inaccurate";
    note?: string;
    correlationId: string;
    embeddingProvider?: EmbeddingProvider | null;
  },
): Promise<{ run: AiRunRow; memoryPromoted: boolean }> {
  if (input.role === "employee") {
    forbidden("AI feedback requires agent or administrator role");
  }

  const runRes = await client.query<AiRunRow>(
    `select * from ai.ai_runs where tenant_id = $1 and id = $2 for update`,
    [input.tenantId, input.runId],
  );
  const existing = runRes.rows[0];
  if (!existing) notFound("AI investigation run not found");

  const note = input.note?.trim() || null;
  const updatedRes = await client.query<AiRunRow>(
    `update ai.ai_runs
     set human_feedback = $3,
         human_feedback_note = $4,
         human_feedback_by = $5,
         human_feedback_at = now(),
         updated_at = now()
     where tenant_id = $1 and id = $2
     returning *`,
    [input.tenantId, existing.id, input.feedback, note, input.userId],
  );
  const updated = updatedRes.rows[0]!;

  const memoryKey = `episodic:run:${existing.id}`;
  let memoryPromoted = false;

  if (input.feedback === "helpful") {
    const ticketRes = await client.query<{ number: string; subject: string; category_slug: string }>(
      `select t.number, t.subject, c.slug as category_slug
       from tickets t
       join categories c on c.tenant_id = t.tenant_id and c.id = t.category_id
       where t.tenant_id = $1 and t.id = $2`,
      [input.tenantId, existing.ticket_id],
    );
    const settingsRes = await client.query<{ ticket_prefix: string }>(
      `select ticket_prefix from tenant_settings where tenant_id = $1`,
      [input.tenantId],
    );
    const ticket = ticketRes.rows[0];
    const finalOutput = existing.final_output as {
      diagnosis?: DiagnosisResult | null;
      triage?: TriageResult | null;
    } | null;
    const diagnosis = finalOutput?.diagnosis ?? null;
    const triage = existing.triage_output ?? finalOutput?.triage ?? null;

    if (ticket && (diagnosis || triage)) {
      const ticketNumber = formatTicketNumber(settingsRes.rows[0]?.ticket_prefix ?? "OPS", ticket.number);
      const rootCause = diagnosis?.rootCause ?? triage?.summary ?? ticket.subject;
      const recommendedActions = diagnosis?.recommendedActions ?? [];
      await upsertEpisodicMemory(client, {
        tenantId: input.tenantId,
        runId: existing.id,
        ticketId: existing.ticket_id,
        episodic: {
          memoryKey,
          title: `${ticketNumber}: ${ticket.subject}`.slice(0, 220),
          summary: [
            `Verified incident ${ticketNumber}: ${ticket.subject}.`,
            `Confirmed root cause: ${rootCause}`,
            recommendedActions.length > 0 ? `Actions: ${recommendedActions.slice(0, 3).join("; ")}.` : "",
            note ? `Engineer note: ${note}` : "",
          ]
            .filter(Boolean)
            .join(" ")
            .slice(0, 1800),
          content: {
            ticketNumber,
            rootCause,
            verdict: "approved",
            confidence: diagnosis?.confidence ?? triage?.confidence ?? 0.9,
            recommendedActions: recommendedActions.slice(0, 6),
            failedApproaches: [],
            specialistHypotheses: [],
          },
          tags: [ticket.category_slug, "verified"].filter(Boolean),
          confidence: Math.max(0.85, diagnosis?.confidence ?? triage?.confidence ?? 0.9),
          sourceAgent: "human_verified",
        },
        embeddingProvider: input.embeddingProvider,
      });
      memoryPromoted = true;
    }
  } else {
    // Prevent inaccurate diagnoses from polluting future episodic recall
    await client.query(
      `delete from ai.ai_memories where tenant_id = $1 and memory_key = $2`,
      [input.tenantId, memoryKey],
    );
  }

  await writeAudit(
    client,
    input.tenantId,
    { id: input.userId, role: input.role },
    "ai.run_feedback",
    "ai_run",
    existing.id,
    { human_feedback: existing.human_feedback },
    { human_feedback: input.feedback, note, memoryPromoted },
    input.correlationId,
  );

  return { run: updated, memoryPromoted };
}

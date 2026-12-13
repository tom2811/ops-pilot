import type pg from "pg";
import { formatTicketNumber, type Role } from "@opspilot/core";
import { writeAudit } from "../audit.js";
import { forbidden, notFound } from "../errors.js";
import { reconcileStaleAiRuns } from "./ai.js";

export type AiAgentDefinitionRow = {
  id: string;
  tenant_id: string;
  agent_key: string;
  display_name: string;
  role_description: string;
  allowed_tools: string[];
  model_config: Record<string, unknown>;
  limits: Record<string, unknown>;
  is_active: boolean;
  created_at: Date;
  updated_at: Date;
};

export async function getAiDashboardMetrics(
  client: pg.PoolClient,
  tenantId: string,
  days = 30,
) {
  await reconcileStaleAiRuns(client, tenantId);
  const safeDays = Math.min(Math.max(days, 1), 365);

  const [
    runSummaryRes,
    usageSummaryRes,
    approvalsRes,
    ragRes,
    memoryRes,
    byModelRes,
    byAgentRes,
    evalRes,
    settingsRes,
    recentRunsRes,
  ] = await Promise.all([
    client.query<{
      total_runs: number;
      active_runs: number;
      awaiting_approval_runs: number;
      completed_runs: number;
      failed_runs: number;
      helpful_runs: number;
      inaccurate_runs: number;
      avg_duration_ms: number;
    }>(
      `select
         count(*)::int as total_runs,
         count(*) filter (where status in ('queued', 'running'))::int as active_runs,
         count(*) filter (where status = 'awaiting_approval')::int as awaiting_approval_runs,
         count(*) filter (where status = 'completed')::int as completed_runs,
         count(*) filter (where status in ('failed', 'budget_exceeded'))::int as failed_runs,
         count(*) filter (where human_feedback = 'helpful')::int as helpful_runs,
         count(*) filter (where human_feedback = 'inaccurate')::int as inaccurate_runs,
         coalesce(
           round(avg(extract(epoch from (coalesce(completed_at, updated_at) - coalesce(started_at, created_at))) * 1000))::int,
           0
         ) as avg_duration_ms
       from ai.ai_runs
       where tenant_id = $1
         and created_at >= now() - ($2::text || ' days')::interval`,
      [tenantId, String(safeDays)],
    ),
    client.query<{
      total_input_tokens: string;
      total_output_tokens: string;
      estimated_cost_usd: string;
      avg_llm_latency_ms: number;
    }>(
      `select
         coalesce(sum(input_tokens), 0)::text as total_input_tokens,
         coalesce(sum(output_tokens), 0)::text as total_output_tokens,
         coalesce(sum(estimated_cost_usd), 0)::text as estimated_cost_usd,
         coalesce(round(avg(latency_ms))::int, 0) as avg_llm_latency_ms
       from ai.ai_model_usage
       where tenant_id = $1
         and created_at >= now() - ($2::text || ' days')::interval`,
      [tenantId, String(safeDays)],
    ),
    client.query<{
      pending: number;
      executed: number;
      rejected: number;
    }>(
      `select
         count(*) filter (where status = 'pending')::int as pending,
         count(*) filter (where status = 'executed')::int as executed,
         count(*) filter (where status = 'rejected')::int as rejected
       from ai.ai_approvals
       where tenant_id = $1`,
      [tenantId],
    ),
    client.query<{
      documents: number;
      chunks: number;
      embedded_chunks: number;
    }>(
      `select
         (select count(*)::int from ai.ai_documents where tenant_id = $1 and status = 'indexed') as documents,
         (select count(*)::int from ai.ai_document_chunks where tenant_id = $1) as chunks,
         (select count(*)::int from ai.ai_document_chunks where tenant_id = $1 and embedding is not null) as embedded_chunks`,
      [tenantId],
    ),
    client.query<{
      working: number;
      episodic: number;
      semantic: number;
    }>(
      `select
         count(*) filter (where memory_layer = 'working')::int as working,
         count(*) filter (where memory_layer = 'episodic')::int as episodic,
         count(*) filter (where memory_layer = 'semantic')::int as semantic
       from ai.ai_memories
       where tenant_id = $1 and (expires_at is null or expires_at > now())`,
      [tenantId],
    ),
    client.query<{
      provider: string;
      model: string;
      calls: number;
      input_tokens: string;
      output_tokens: string;
      avg_latency_ms: number;
      estimated_cost_usd: string;
    }>(
      `select
         provider,
         model,
         count(*)::int as calls,
         coalesce(sum(input_tokens), 0)::text as input_tokens,
         coalesce(sum(output_tokens), 0)::text as output_tokens,
         coalesce(round(avg(latency_ms))::int, 0) as avg_latency_ms,
         coalesce(sum(estimated_cost_usd), 0)::text as estimated_cost_usd
       from ai.ai_model_usage
       where tenant_id = $1
         and created_at >= now() - ($2::text || ' days')::interval
       group by provider, model
       order by calls desc`,
      [tenantId, String(safeDays)],
    ),
    client.query<{
      agent_key: string;
      executions: number;
      succeeded: number;
      failed: number;
      avg_duration_ms: number;
      total_tokens: string;
    }>(
      `select
         agent_key,
         count(*)::int as executions,
         count(*) filter (where status = 'completed')::int as succeeded,
         count(*) filter (where status = 'failed')::int as failed,
         coalesce(round(avg(duration_ms))::int, 0) as avg_duration_ms,
         coalesce(sum(input_tokens + output_tokens), 0)::text as total_tokens
       from ai.ai_run_steps
       where tenant_id = $1
         and created_at >= now() - ($2::text || ' days')::interval
       group by agent_key
       order by executions desc`,
      [tenantId, String(safeDays)],
    ),
    client.query<{
      approved: number;
      revise: number;
      insufficient_evidence: number;
      avg_confidence: string;
      avg_evidence_sufficiency: string;
    }>(
      `select
         count(*) filter (where verdict = 'approved')::int as approved,
         count(*) filter (where verdict = 'revise')::int as revise,
         count(*) filter (where verdict = 'insufficient_evidence')::int as insufficient_evidence,
         coalesce(round(avg(confidence)::numeric, 3), 0)::text as avg_confidence,
         coalesce(round(avg(evidence_sufficiency)::numeric, 3), 0)::text as avg_evidence_sufficiency
       from ai.ai_evaluations
       where tenant_id = $1
         and created_at >= now() - ($2::text || ' days')::interval`,
      [tenantId, String(safeDays)],
    ),
    client.query<{ ticket_prefix: string }>(
      `select ticket_prefix from tenant_settings where tenant_id = $1`,
      [tenantId],
    ),
    client.query<{
      id: string;
      ticket_id: string;
      raw_ticket_number: string;
      ticket_subject: string;
      status: string;
      severity: string | null;
      tokens_used: number;
      created_at: Date;
      completed_at: Date | null;
    }>(
      `select r.id, r.ticket_id, t.number as raw_ticket_number, t.subject as ticket_subject,
              r.status,
              r.triage_output->>'severity' as severity,
              coalesce((r.budget->>'tokensUsed')::int, 0) as tokens_used,
              r.created_at, r.completed_at
       from ai.ai_runs r
       join tickets t on t.tenant_id = r.tenant_id and t.id = r.ticket_id
       where r.tenant_id = $1
       order by r.created_at desc
       limit 10`,
      [tenantId],
    ),
  ]);

  const prefix = settingsRes.rows[0]?.ticket_prefix ?? "OPS";
  const runs = runSummaryRes.rows[0]!;
  const usage = usageSummaryRes.rows[0]!;
  const approvals = approvalsRes.rows[0]!;
  const rag = ragRes.rows[0]!;
  const memories = memoryRes.rows[0]!;
  const evals = evalRes.rows[0]!;

  const feedbackTotal = runs.helpful_runs + runs.inaccurate_runs;
  const humanAccuracyPercent =
    feedbackTotal > 0 ? Number(((runs.helpful_runs / feedbackTotal) * 100).toFixed(1)) : null;

  return {
    periodDays: safeDays,
    summary: {
      total_runs: runs.total_runs,
      active_runs: runs.active_runs,
      awaiting_approval_runs: runs.awaiting_approval_runs,
      completed_runs: runs.completed_runs,
      failed_runs: runs.failed_runs,
      helpful_runs: runs.helpful_runs,
      inaccurate_runs: runs.inaccurate_runs,
      human_accuracy_percent: humanAccuracyPercent,
      avg_duration_ms: runs.avg_duration_ms,
      total_tokens: Number(usage.total_input_tokens) + Number(usage.total_output_tokens),
      total_input_tokens: Number(usage.total_input_tokens),
      total_output_tokens: Number(usage.total_output_tokens),
      estimated_cost_usd: Number(usage.estimated_cost_usd),
      avg_llm_latency_ms: usage.avg_llm_latency_ms,
      pending_approvals: approvals.pending,
      executed_approvals: approvals.executed,
      rejected_approvals: approvals.rejected,
      indexed_documents: rag.documents,
      knowledge_chunks: rag.chunks,
      embedded_chunks: rag.embedded_chunks,
      memories,
    },
    evaluations: {
      approved: evals.approved,
      revise: evals.revise,
      insufficient_evidence: evals.insufficient_evidence,
      avg_confidence: Number(evals.avg_confidence),
      avg_evidence_sufficiency: Number(evals.avg_evidence_sufficiency),
    },
    by_model: byModelRes.rows.map((m) => ({
      ...m,
      input_tokens: Number(m.input_tokens),
      output_tokens: Number(m.output_tokens),
      estimated_cost_usd: Number(m.estimated_cost_usd),
    })),
    by_agent: byAgentRes.rows.map((a) => ({
      ...a,
      total_tokens: Number(a.total_tokens),
      success_rate: a.executions > 0 ? Number(((a.succeeded / a.executions) * 100).toFixed(1)) : 0,
    })),
    recent_runs: recentRunsRes.rows.map(({ raw_ticket_number, ...row }) => ({
      ...row,
      ticket_number: formatTicketNumber(prefix, raw_ticket_number),
    })),
  };
}

export async function listAgentDefinitions(
  client: pg.PoolClient,
  tenantId: string,
): Promise<AiAgentDefinitionRow[]> {
  const res = await client.query<AiAgentDefinitionRow>(
    `select * from ai.ai_agent_definitions where tenant_id = $1 order by agent_key asc`,
    [tenantId],
  );
  return res.rows;
}

export async function updateAgentDefinition(
  client: pg.PoolClient,
  input: {
    tenantId: string;
    userId: string;
    role: Role;
    agentKey: string;
    isActive?: boolean;
    modelConfig?: Record<string, unknown>;
    limits?: Record<string, unknown>;
    correlationId: string;
  },
): Promise<AiAgentDefinitionRow> {
  if (input.role !== "tenant_admin") {
    forbidden("Only tenant administrators can update AI agent configurations");
  }
  const existingRes = await client.query<AiAgentDefinitionRow>(
    `select * from ai.ai_agent_definitions where tenant_id = $1 and agent_key = $2`,
    [input.tenantId, input.agentKey],
  );
  const existing = existingRes.rows[0];
  if (!existing) notFound(`Agent definition '${input.agentKey}' not found`);

  const updated = await client.query<AiAgentDefinitionRow>(
    `update ai.ai_agent_definitions
     set is_active = coalesce($3, is_active),
         model_config = coalesce($4, model_config),
         limits = coalesce($5, limits),
         updated_at = now()
     where tenant_id = $1 and agent_key = $2
     returning *`,
    [
      input.tenantId,
      input.agentKey,
      input.isActive ?? null,
      input.modelConfig ? JSON.stringify(input.modelConfig) : null,
      input.limits ? JSON.stringify(input.limits) : null,
    ],
  );

  await writeAudit(
    client,
    input.tenantId,
    { id: input.userId, role: input.role },
    "ai.agent_definition_updated",
    "ai_agent_definition",
    existing.id,
    { is_active: existing.is_active, model_config: existing.model_config, limits: existing.limits },
    {
      is_active: updated.rows[0]!.is_active,
      model_config: updated.rows[0]!.model_config,
      limits: updated.rows[0]!.limits,
    },
    input.correlationId,
  );

  return updated.rows[0]!;
}

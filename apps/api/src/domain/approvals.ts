import { createHash } from "node:crypto";
import type pg from "pg";
import type { ProposedAction } from "@opspilot/ai";
import { formatTicketNumber, type Role } from "@opspilot/core";
import { writeAudit } from "../audit.js";
import { badRequest, conflict, forbidden, notFound } from "../errors.js";

export type AiApprovalRow = {
  id: string;
  tenant_id: string;
  run_id: string;
  ticket_id: string;
  ticket_number?: string;
  ticket_subject?: string;
  agent_key: string;
  action_type:
    | "update_ticket_priority"
    | "reassign_ticket_team"
    | "post_internal_note"
    | "post_public_reply";
  title: string;
  rationale: string;
  risk_level: "low" | "medium" | "high";
  payload: Record<string, unknown>;
  supporting_evidence: string[];
  status: "pending" | "approved" | "rejected" | "executed" | "failed";
  idempotency_key: string;
  decided_by_user_id: string | null;
  decided_by_name?: string | null;
  decision_note: string | null;
  decided_at: Date | null;
  executed_at: Date | null;
  execution_result: Record<string, unknown> | null;
  error: string | null;
  created_at: Date;
  updated_at: Date;
};

export async function persistProposedApprovals(
  client: pg.PoolClient,
  input: {
    tenantId: string;
    runId: string;
    ticketId: string;
    actions: ProposedAction[];
  },
): Promise<void> {
  for (let idx = 0; idx < input.actions.length; idx += 1) {
    const action = input.actions[idx]!;
    const idempotencyKey = `approval:${input.runId}:${idx}:${action.actionType}`;
    await client.query(
      `insert into ai.ai_approvals
        (tenant_id, run_id, ticket_id, agent_key, action_type, title, rationale,
         risk_level, payload, supporting_evidence, status, idempotency_key)
       values ($1, $2, $3, 'resolution', $4, $5, $6, $7::ai.action_risk_level, $8, $9, 'pending', $10)
       on conflict (tenant_id, idempotency_key) do nothing`,
      [
        input.tenantId,
        input.runId,
        input.ticketId,
        action.actionType,
        action.title,
        action.rationale,
        action.riskLevel,
        JSON.stringify(action.payload),
        JSON.stringify(action.supportingEvidence),
        idempotencyKey,
      ],
    );
  }
}

export async function listApprovals(
  client: pg.PoolClient,
  input: {
    tenantId: string;
    status?: "pending" | "approved" | "rejected" | "executed" | "failed";
    ticketId?: string;
    runId?: string;
    limit?: number;
  },
): Promise<AiApprovalRow[]> {
  const limit = Math.min(Math.max(input.limit ?? 50, 1), 100);
  const conditions = ["a.tenant_id = $1"];
  const params: unknown[] = [input.tenantId];

  if (input.status) {
    params.push(input.status);
    conditions.push(`a.status = $${params.length}::ai.approval_status`);
  }
  if (input.ticketId) {
    params.push(input.ticketId);
    conditions.push(`a.ticket_id = $${params.length}`);
  }
  if (input.runId) {
    params.push(input.runId);
    conditions.push(`a.run_id = $${params.length}`);
  }
  params.push(limit);

  const [settingsRes, rowsRes] = await Promise.all([
    client.query<{ ticket_prefix: string }>(
      `select ticket_prefix from tenant_settings where tenant_id = $1`,
      [input.tenantId],
    ),
    client.query<AiApprovalRow & { raw_ticket_number: string }>(
      `select a.*,
              t.number as raw_ticket_number,
              t.subject as ticket_subject,
              u.display_name as decided_by_name
       from ai.ai_approvals a
       join tickets t on t.tenant_id = a.tenant_id and t.id = a.ticket_id
       left join users u on u.id = a.decided_by_user_id
       where ${conditions.join(" and ")}
       order by
         case when a.status = 'pending' then 0 else 1 end asc,
         a.created_at desc
       limit $${params.length}`,
      params,
    ),
  ]);

  const prefix = settingsRes.rows[0]?.ticket_prefix ?? "OPS";
  return rowsRes.rows.map(({ raw_ticket_number, ...row }) => ({
    ...row,
    ticket_number: formatTicketNumber(prefix, raw_ticket_number),
  }));
}

async function executeAllowlistedAction(
  client: pg.PoolClient,
  input: {
    tenantId: string;
    userId: string;
    role: Role;
    approval: AiApprovalRow;
  },
): Promise<Record<string, unknown>> {
  const { tenantId, userId, role, approval } = input;
  const payload = approval.payload ?? {};

  if (approval.action_type === "post_internal_note" || approval.action_type === "post_public_reply") {
    const body = typeof payload.body === "string" ? payload.body.trim() : "";
    if (!body) badRequest("Proposed comment body is empty");
    const visibility = approval.action_type === "post_public_reply" ? "public" : "internal";
    const commentRes = await client.query<{ id: string }>(
      `insert into ticket_comments (tenant_id, ticket_id, author_id, body, visibility)
       values ($1, $2, $3, $4, $5)
       returning id`,
      [tenantId, approval.ticket_id, userId, body, visibility],
    );
    if (visibility === "public") {
      await client.query(
        `update tickets
         set first_responded_at = coalesce(first_responded_at, now()),
             updated_at = now()
         where tenant_id = $1 and id = $2`,
        [tenantId, approval.ticket_id],
      );
    } else {
      await client.query(
        `update tickets set updated_at = now() where tenant_id = $1 and id = $2`,
        [tenantId, approval.ticket_id],
      );
    }
    return { commentId: commentRes.rows[0]!.id, visibility };
  }

  if (approval.action_type === "update_ticket_priority") {
    const priorityKey = typeof payload.priorityKey === "string" ? payload.priorityKey.trim() : "";
    if (!priorityKey) badRequest("Missing priorityKey in approval payload");
    const prioRes = await client.query<{ id: string; label: string }>(
      `select id, label from priorities where tenant_id = $1 and key = $2`,
      [tenantId, priorityKey],
    );
    const prio = prioRes.rows[0];
    if (!prio) badRequest(`Priority '${priorityKey}' not found in this workspace`);
    await client.query(
      `update tickets
       set priority_id = $3, version = version + 1, updated_at = now()
       where tenant_id = $1 and id = $2`,
      [tenantId, approval.ticket_id, prio.id],
    );
    return { priorityId: prio.id, priorityKey, priorityLabel: prio.label };
  }

  if (approval.action_type === "reassign_ticket_team") {
    const teamKey = typeof payload.teamKey === "string" ? payload.teamKey.trim() : "";
    if (!teamKey) badRequest("Missing teamKey in approval payload");
    const [teamRes, currentTicketRes] = await Promise.all([
      client.query<{ id: string; name: string }>(
        `select id, name from teams where tenant_id = $1 and slug = $2`,
        [tenantId, teamKey],
      ),
      client.query<{ team_id: string | null; assignee_id: string | null }>(
        `select team_id, assignee_id from tickets where tenant_id = $1 and id = $2`,
        [tenantId, approval.ticket_id],
      ),
    ]);
    const team = teamRes.rows[0];
    if (!team) badRequest(`Team '${teamKey}' not found in this workspace`);
    const current = currentTicketRes.rows[0];
    await client.query(
      `update tickets
       set team_id = $3, version = version + 1, updated_at = now()
       where tenant_id = $1 and id = $2`,
      [tenantId, approval.ticket_id, team.id],
    );
    await client.query(
      `insert into ticket_assignment_history
        (tenant_id, ticket_id, from_team_id, to_team_id, from_assignee_id, to_assignee_id, actor_id, actor_role, source)
       values ($1, $2, $3, $4, $5, $6, $7, $8, 'automation')`,
      [
        tenantId,
        approval.ticket_id,
        current?.team_id ?? null,
        team.id,
        current?.assignee_id ?? null,
        current?.assignee_id ?? null,
        userId,
        role,
      ],
    );
    return { teamId: team.id, teamKey, teamName: team.name };
  }

  badRequest(`Unsupported action type '${String(approval.action_type)}'`);
}

async function maybeFinalizeRunAfterApprovals(
  client: pg.PoolClient,
  tenantId: string,
  runId: string,
): Promise<void> {
  const remaining = await client.query<{ count: number }>(
    `select count(*)::int as count
     from ai.ai_approvals
     where tenant_id = $1 and run_id = $2 and status = 'pending'`,
    [tenantId, runId],
  );
  if ((remaining.rows[0]?.count ?? 0) === 0) {
    await client.query(
      `update ai.ai_runs
       set status = 'completed', completed_at = coalesce(completed_at, now()), updated_at = now()
       where tenant_id = $1 and id = $2 and status = 'awaiting_approval'`,
      [tenantId, runId],
    );
  }
}

export async function decideApproval(
  client: pg.PoolClient,
  input: {
    tenantId: string;
    userId: string;
    role: Role;
    approvalId: string;
    decision: "approve" | "reject";
    decisionNote?: string;
    correlationId: string;
  },
): Promise<AiApprovalRow> {
  if (input.role === "employee") {
    forbidden("Only agents and administrators can approve or reject AI actions");
  }

  const found = await client.query<AiApprovalRow>(
    `select * from ai.ai_approvals where tenant_id = $1 and id = $2 for update`,
    [input.tenantId, input.approvalId],
  );
  const approval = found.rows[0];
  if (!approval) notFound("Approval request not found");
  if (approval.status !== "pending") {
    conflict(`Approval request has already been ${approval.status}`);
  }

  const note = input.decisionNote?.trim() || null;

  if (input.decision === "reject") {
    const updated = await client.query<AiApprovalRow>(
      `update ai.ai_approvals
       set status = 'rejected',
           decided_by_user_id = $3,
           decision_note = $4,
           decided_at = now(),
           updated_at = now()
       where tenant_id = $1 and id = $2
       returning *`,
      [input.tenantId, approval.id, input.userId, note],
    );
    await maybeFinalizeRunAfterApprovals(client, input.tenantId, approval.run_id);
    await writeAudit(
      client,
      input.tenantId,
      { id: input.userId, role: input.role },
      "ai.approval_rejected",
      "ticket",
      approval.ticket_id,
      { approvalId: approval.id, actionType: approval.action_type },
      { status: "rejected", decisionNote: note },
      input.correlationId,
    );
    return updated.rows[0]!;
  }

  const started = Date.now();
  const reqHash = createHash("sha256")
    .update(JSON.stringify({ approvalId: approval.id, actionType: approval.action_type, payload: approval.payload }))
    .digest("hex");

  const executionResult = await executeAllowlistedAction(client, {
    tenantId: input.tenantId,
    userId: input.userId,
    role: input.role,
    approval,
  });
  const latencyMs = Date.now() - started;

  await client.query(
    `insert into ai.ai_tool_executions
      (tenant_id, run_id, tool_name, request_hash, status, latency_ms, output_summary, error)
     values ($1, $2, $3, $4, 'completed', $5, $6, null)`,
    [
      input.tenantId,
      approval.run_id,
      approval.action_type,
      reqHash,
      latencyMs,
      JSON.stringify(executionResult),
    ],
  );

  const updated = await client.query<AiApprovalRow>(
    `update ai.ai_approvals
     set status = 'executed',
         decided_by_user_id = $3,
         decision_note = $4,
         decided_at = now(),
         executed_at = now(),
         execution_result = $5,
         updated_at = now()
     where tenant_id = $1 and id = $2
     returning *`,
    [input.tenantId, approval.id, input.userId, note, JSON.stringify(executionResult)],
  );

  await maybeFinalizeRunAfterApprovals(client, input.tenantId, approval.run_id);

  await writeAudit(
    client,
    input.tenantId,
    { id: input.userId, role: input.role },
    "ai.approval_executed",
    "ticket",
    approval.ticket_id,
    { approvalId: approval.id, actionType: approval.action_type },
    { status: "executed", decisionNote: note, executionResult },
    input.correlationId,
  );

  return updated.rows[0]!;
}

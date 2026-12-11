import { createHmac, randomUUID, timingSafeEqual } from "node:crypto";
import {
  a2aConstraintsSchema,
  a2aMessageEnvelopeSchema,
  a2aTaskRecordSchema,
  type A2AConstraints,
  type A2AMessageEnvelope,
  type A2AMessageType,
  type A2ATaskRecord,
} from "../schemas.js";

/**
 * Explicit agent-to-agent authorization matrix.
 * Prevents unauthorized or lateral agent calls across roles.
 */
export const AGENT_DELEGATION_POLICY: Record<string, ReadonlySet<string>> = {
  incident_triage: new Set(["knowledge_retrieval", "planning"]),
  knowledge_retrieval: new Set(["planning"]),
  planning: new Set([
    "database_investigation",
    "infrastructure_investigation",
    "application_investigation",
    "diagnosis",
  ]),
  database_investigation: new Set(["planning", "diagnosis"]),
  infrastructure_investigation: new Set(["planning", "diagnosis"]),
  application_investigation: new Set(["planning", "diagnosis"]),
  diagnosis: new Set(["evaluator", "resolution"]),
  evaluator: new Set(["planning", "diagnosis"]),
  resolution: new Set(["diagnosis"]),
};

export class A2AAuthorizationError extends Error {
  constructor(sender: string, recipient: string) {
    super(`A2A authorization denied: agent '${sender}' is not permitted to message '${recipient}'`);
    this.name = "A2AAuthorizationError";
  }
}

export class A2AProtocolError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "A2AProtocolError";
  }
}

export function assertA2AAuthorized(senderAgent: string, recipientAgent: string): void {
  const allowed = AGENT_DELEGATION_POLICY[senderAgent];
  if (!allowed || !allowed.has(recipientAgent)) {
    throw new A2AAuthorizationError(senderAgent, recipientAgent);
  }
}

function canonicalSigningInput(envelope: {
  tenantId: string;
  runId: string;
  taskId: string | null;
  correlationId: string;
  idempotencyKey: string;
  messageType: A2AMessageType;
  senderAgent: string;
  recipientAgent: string;
  payload: Record<string, unknown>;
  resultStatus: string | null;
  deadlineAt: string | null;
}): string {
  return JSON.stringify({
    tenantId: envelope.tenantId,
    runId: envelope.runId,
    taskId: envelope.taskId,
    correlationId: envelope.correlationId,
    idempotencyKey: envelope.idempotencyKey,
    messageType: envelope.messageType,
    senderAgent: envelope.senderAgent,
    recipientAgent: envelope.recipientAgent,
    payload: envelope.payload,
    resultStatus: envelope.resultStatus,
    deadlineAt: envelope.deadlineAt,
  });
}

export function signA2AMessage(
  envelope: Parameters<typeof canonicalSigningInput>[0],
  secret: string,
): string {
  return createHmac("sha256", secret).update(canonicalSigningInput(envelope)).digest("hex");
}

export function verifyA2AMessage(envelope: A2AMessageEnvelope, secret: string): boolean {
  const expected = signA2AMessage(
    {
      tenantId: envelope.tenantId,
      runId: envelope.runId,
      taskId: envelope.taskId,
      correlationId: envelope.correlationId,
      idempotencyKey: envelope.idempotencyKey,
      messageType: envelope.messageType,
      senderAgent: envelope.senderAgent,
      recipientAgent: envelope.recipientAgent,
      payload: envelope.payload,
      resultStatus: envelope.resultStatus,
      deadlineAt: envelope.deadlineAt,
    },
    secret,
  );
  const a = Buffer.from(envelope.authSignature, "utf8");
  const b = Buffer.from(expected, "utf8");
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

export type DispatchA2ATaskInput = {
  idempotencyKey: string;
  taskType: string;
  senderAgent: string;
  recipientAgent: string;
  payload: Record<string, unknown>;
  constraints?: Partial<A2AConstraints>;
  deadlineMs?: number;
};

export class A2ABus {
  private readonly tenantId: string;
  private readonly runId: string;
  private readonly correlationId: string;
  private readonly secret: string;
  private readonly tasksById = new Map<string, A2ATaskRecord>();
  private readonly tasksByIdempotencyKey = new Map<string, A2ATaskRecord>();
  private readonly messages: A2AMessageEnvelope[] = [];
  private readonly messageKeys = new Set<string>();

  constructor(config: {
    tenantId: string;
    runId: string;
    correlationId: string;
    secret: string;
  }) {
    this.tenantId = config.tenantId;
    this.runId = config.runId;
    this.correlationId = config.correlationId;
    this.secret = config.secret;
  }

  dispatchTask(input: DispatchA2ATaskInput): {
    task: A2ATaskRecord;
    requestMessage: A2AMessageEnvelope | null;
    duplicate: boolean;
  } {
    assertA2AAuthorized(input.senderAgent, input.recipientAgent);

    const existing = this.tasksByIdempotencyKey.get(input.idempotencyKey);
    if (existing) {
      return { task: existing, requestMessage: null, duplicate: true };
    }

    const constraints = a2aConstraintsSchema.parse(input.constraints ?? {});
    const now = new Date();
    const deadlineAt = new Date(now.getTime() + (input.deadlineMs ?? constraints.timeoutMs)).toISOString();

    const task = a2aTaskRecordSchema.parse({
      id: randomUUID(),
      runId: this.runId,
      tenantId: this.tenantId,
      correlationId: this.correlationId,
      idempotencyKey: input.idempotencyKey,
      taskType: input.taskType,
      senderAgent: input.senderAgent,
      recipientAgent: input.recipientAgent,
      status: "running",
      payload: input.payload,
      constraints,
      result: null,
      error: null,
      attemptCount: 1,
      deadlineAt,
      startedAt: now.toISOString(),
      completedAt: null,
    });

    this.tasksById.set(task.id, task);
    this.tasksByIdempotencyKey.set(task.idempotencyKey, task);

    const requestMessage = this.recordMessage({
      taskId: task.id,
      idempotencyKey: `${task.idempotencyKey}:request`,
      messageType: "task_request",
      senderAgent: task.senderAgent,
      recipientAgent: task.recipientAgent,
      payload: task.payload,
      constraints: task.constraints,
      resultStatus: "dispatched",
      deadlineAt: task.deadlineAt,
    });

    return { task, requestMessage, duplicate: false };
  }

  completeTask(taskId: string, result: Record<string, unknown>): {
    task: A2ATaskRecord;
    message: A2AMessageEnvelope;
  } {
    const task = this.tasksById.get(taskId);
    if (!task) throw new A2AProtocolError(`Unknown A2A task ${taskId}`);
    assertA2AAuthorized(task.recipientAgent, task.senderAgent);

    const completedAt = new Date().toISOString();
    const timedOut = task.deadlineAt ? Date.now() > Date.parse(task.deadlineAt) : false;

    const updated: A2ATaskRecord = {
      ...task,
      status: timedOut ? "timed_out" : "completed",
      result,
      error: timedOut ? "Task completed after deadline" : null,
      completedAt,
    };
    this.tasksById.set(taskId, updated);
    this.tasksByIdempotencyKey.set(updated.idempotencyKey, updated);

    const message = this.recordMessage({
      taskId: updated.id,
      idempotencyKey: `${updated.idempotencyKey}:result`,
      messageType: timedOut ? "task_error" : "task_result",
      senderAgent: updated.recipientAgent,
      recipientAgent: updated.senderAgent,
      payload: result,
      resultStatus: updated.status,
      deadlineAt: updated.deadlineAt,
    });

    return { task: updated, message };
  }

  failTask(taskId: string, error: string, timedOut = false): {
    task: A2ATaskRecord;
    message: A2AMessageEnvelope;
  } {
    const task = this.tasksById.get(taskId);
    if (!task) throw new A2AProtocolError(`Unknown A2A task ${taskId}`);
    assertA2AAuthorized(task.recipientAgent, task.senderAgent);

    const updated: A2ATaskRecord = {
      ...task,
      status: timedOut ? "timed_out" : "failed",
      error,
      completedAt: new Date().toISOString(),
    };
    this.tasksById.set(taskId, updated);
    this.tasksByIdempotencyKey.set(updated.idempotencyKey, updated);

    const message = this.recordMessage({
      taskId: updated.id,
      idempotencyKey: `${updated.idempotencyKey}:error`,
      messageType: "task_error",
      senderAgent: updated.recipientAgent,
      recipientAgent: updated.senderAgent,
      payload: { error },
      resultStatus: updated.status,
      deadlineAt: updated.deadlineAt,
    });

    return { task: updated, message };
  }

  sendMessage(input: {
    idempotencyKey: string;
    messageType: A2AMessageType;
    senderAgent: string;
    recipientAgent: string;
    payload: Record<string, unknown>;
    resultStatus?: string | null;
    taskId?: string | null;
  }): A2AMessageEnvelope {
    assertA2AAuthorized(input.senderAgent, input.recipientAgent);
    return this.recordMessage({
      taskId: input.taskId ?? null,
      idempotencyKey: input.idempotencyKey,
      messageType: input.messageType,
      senderAgent: input.senderAgent,
      recipientAgent: input.recipientAgent,
      payload: input.payload,
      resultStatus: input.resultStatus ?? "delivered",
      deadlineAt: null,
    });
  }

  snapshot(): { tasks: A2ATaskRecord[]; messages: A2AMessageEnvelope[] } {
    return {
      tasks: Array.from(this.tasksById.values()),
      messages: [...this.messages],
    };
  }

  private recordMessage(input: {
    taskId: string | null;
    idempotencyKey: string;
    messageType: A2AMessageType;
    senderAgent: string;
    recipientAgent: string;
    payload: Record<string, unknown>;
    constraints?: A2AConstraints;
    resultStatus: string | null;
    deadlineAt: string | null;
  }): A2AMessageEnvelope {
    if (this.messageKeys.has(input.idempotencyKey)) {
      const existing = this.messages.find((m) => m.idempotencyKey === input.idempotencyKey);
      if (existing) return existing;
    }

    const base = {
      tenantId: this.tenantId,
      runId: this.runId,
      taskId: input.taskId,
      correlationId: this.correlationId,
      idempotencyKey: input.idempotencyKey,
      messageType: input.messageType,
      senderAgent: input.senderAgent,
      recipientAgent: input.recipientAgent,
      payload: input.payload,
      resultStatus: input.resultStatus,
      deadlineAt: input.deadlineAt,
    };
    const authSignature = signA2AMessage(base, this.secret);
    const envelope = a2aMessageEnvelopeSchema.parse({
      id: randomUUID(),
      ...base,
      constraints: input.constraints,
      authSignature,
      createdAt: new Date().toISOString(),
    });
    this.messages.push(envelope);
    this.messageKeys.add(envelope.idempotencyKey);
    return envelope;
  }
}

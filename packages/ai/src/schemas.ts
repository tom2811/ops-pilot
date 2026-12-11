import { z } from "zod";

export const aiRunStatusSchema = z.enum([
  "queued",
  "running",
  "awaiting_approval",
  "completed",
  "failed",
  "budget_exceeded",
]);
export type AiRunStatus = z.infer<typeof aiRunStatusSchema>;

export const aiStepStatusSchema = z.enum(["running", "completed", "failed", "skipped"]);
export type AiStepStatus = z.infer<typeof aiStepStatusSchema>;

export const aiSeveritySchema = z.enum(["low", "medium", "high", "critical"]);
export type AiSeverity = z.infer<typeof aiSeveritySchema>;

export const executionBudgetSchema = z.object({
  maxSteps: z.number().int().positive().default(6),
  stepsUsed: z.number().int().nonnegative().default(0),
  maxTokens: z.number().int().positive().default(12_000),
  tokensUsed: z.number().int().nonnegative().default(0),
  timeoutMs: z.number().int().positive().default(45_000),
  maxRevisions: z.number().int().nonnegative().default(1),
  revisionsUsed: z.number().int().nonnegative().default(0),
});
export type ExecutionBudget = z.infer<typeof executionBudgetSchema>;

export const triageResultSchema = z.object({
  categoryKey: z.string().min(1).max(120),
  severity: aiSeveritySchema,
  prioritySuggestion: z.string().min(1).max(120),
  confidence: z.number().min(0).max(1),
  summary: z.string().min(1).max(1000),
  affectedComponents: z.array(z.string().min(1).max(160)).max(12).default([]),
  symptoms: z.array(z.string().min(1).max(240)).max(12).default([]),
  missingInformation: z.array(z.string().min(1).max(240)).max(10).default([]),
  recommendedNextAgents: z.array(z.string().min(1).max(80)).max(6).default([]),
  reasoning: z.string().min(1).max(2000),
});
export type TriageResult = z.infer<typeof triageResultSchema>;

export const evidenceItemSchema = z.object({
  sourceType: z.enum(["ticket", "comment", "attachment", "rag_doc", "tool_output", "memory"]),
  sourceId: z.string().min(1),
  excerpt: z.string().min(1).max(1000),
  relevanceNote: z.string().min(1).max(400),
  collectedBy: z.string().min(1).max(80),
});
export type EvidenceItem = z.infer<typeof evidenceItemSchema>;

export const stepRecordSchema = z.object({
  stepIndex: z.number().int().nonnegative(),
  agentKey: z.string().min(1).max(80),
  nodeName: z.string().min(1).max(80),
  status: aiStepStatusSchema,
  inputSummary: z.record(z.unknown()).default({}),
  outputPayload: z.record(z.unknown()).nullable().default(null),
  durationMs: z.number().int().nonnegative().default(0),
  inputTokens: z.number().int().nonnegative().default(0),
  outputTokens: z.number().int().nonnegative().default(0),
  error: z.string().nullable().default(null),
});
export type StepRecord = z.infer<typeof stepRecordSchema>;

export const toolExecutionRecordSchema = z.object({
  toolName: z.string().min(1).max(120),
  requestHash: z.string().min(1),
  status: aiStepStatusSchema,
  latencyMs: z.number().int().nonnegative().default(0),
  outputSummary: z.record(z.unknown()).nullable().default(null),
  error: z.string().nullable().default(null),
});
export type ToolExecutionRecord = z.infer<typeof toolExecutionRecordSchema>;

export const modelUsageRecordSchema = z.object({
  agentKey: z.string().min(1).max(80),
  provider: z.string().min(1).max(60),
  model: z.string().min(1).max(120),
  promptVersion: z.string().min(1).max(60),
  inputTokens: z.number().int().nonnegative().default(0),
  outputTokens: z.number().int().nonnegative().default(0),
  latencyMs: z.number().int().nonnegative().default(0),
  estimatedCostUsd: z.number().nonnegative().default(0),
});
export type ModelUsageRecord = z.infer<typeof modelUsageRecordSchema>;

export const incidentCommentContextSchema = z.object({
  id: z.string(),
  authorName: z.string(),
  visibility: z.enum(["public", "internal"]),
  body: z.string(),
  createdAt: z.string(),
});

export const incidentAttachmentContextSchema = z.object({
  id: z.string(),
  filename: z.string(),
  contentType: z.string(),
  sizeBytes: z.number().int().nonnegative(),
  textExcerpt: z.string().optional(),
});

export const incidentContextSchema = z.object({
  ticketId: z.string().uuid(),
  ticketNumber: z.string(),
  subject: z.string(),
  description: z.string(),
  statusKey: z.string(),
  statusStage: z.string(),
  categoryKey: z.string(),
  categoryName: z.string(),
  priorityKey: z.string(),
  priorityName: z.string(),
  teamName: z.string().nullable(),
  customFields: z.record(z.unknown()).default({}),
  comments: z.array(incidentCommentContextSchema).default([]),
  attachments: z.array(incidentAttachmentContextSchema).default([]),
  createdAt: z.string(),
});
export type IncidentContext = z.infer<typeof incidentContextSchema>;

export const tenantTaxonomySchema = z.object({
  categories: z.array(z.object({ key: z.string(), name: z.string() })).min(1),
  priorities: z.array(z.object({ key: z.string(), name: z.string(), rank: z.number().int() })).min(1),
  teams: z.array(z.object({ key: z.string(), name: z.string() })).default([]),
});
export type TenantTaxonomy = z.infer<typeof tenantTaxonomySchema>;

export const incidentSnapshotSchema = z.object({
  incident: incidentContextSchema,
  taxonomy: tenantTaxonomySchema,
});
export type IncidentSnapshot = z.infer<typeof incidentSnapshotSchema>;

export const specialistAgentKeySchema = z.enum([
  "database_investigation",
  "infrastructure_investigation",
  "application_investigation",
]);
export type SpecialistAgentKey = z.infer<typeof specialistAgentKeySchema>;

export const planTaskSchema = z.object({
  taskKey: z.string().min(1).max(80),
  assignedAgent: specialistAgentKeySchema,
  title: z.string().min(1).max(200),
  instructions: z.string().min(1).max(1200),
  dependsOn: z.array(z.string().min(1).max(80)).max(5).default([]),
});
export type PlanTask = z.infer<typeof planTaskSchema>;

export const investigationPlanSchema = z.object({
  version: z.number().int().positive().default(1),
  objective: z.string().min(1).max(600),
  strategy: z.string().min(1).max(1200),
  revisionReason: z.string().max(600).nullable().default(null),
  tasks: z.array(planTaskSchema).min(1).max(3),
});
export type InvestigationPlan = z.infer<typeof investigationPlanSchema>;

export const specialistFindingSchema = z.object({
  agentKey: specialistAgentKeySchema,
  taskKey: z.string().min(1).max(80),
  planVersion: z.number().int().positive().default(1),
  status: z.enum(["completed", "failed"]),
  hypothesis: z.string().min(1).max(1000),
  findings: z.array(z.string().min(1).max(400)).max(10).default([]),
  supportingCitations: z.array(z.string().min(1).max(120)).max(10).default([]),
  confidence: z.number().min(0).max(1),
  recommendedChecks: z.array(z.string().min(1).max(300)).max(8).default([]),
  error: z.string().nullable().default(null),
});
export type SpecialistFinding = z.infer<typeof specialistFindingSchema>;

export const diagnosisResultSchema = z.object({
  rootCause: z.string().min(1).max(1200),
  confidence: z.number().min(0).max(1),
  impactAssessment: z.string().min(1).max(800),
  supportingEvidence: z.array(z.string().min(1).max(400)).max(12).default([]),
  alternativeHypotheses: z.array(z.string().min(1).max(400)).max(6).default([]),
  recommendedActions: z.array(z.string().min(1).max(400)).max(10).default([]),
  reasoning: z.string().min(1).max(2000),
});
export type DiagnosisResult = z.infer<typeof diagnosisResultSchema>;

export const evaluationVerdictSchema = z.enum(["approved", "revise", "insufficient_evidence"]);
export type EvaluationVerdict = z.infer<typeof evaluationVerdictSchema>;

export const evaluationResultSchema = z.object({
  iteration: z.number().int().positive().default(1),
  verdict: evaluationVerdictSchema,
  confidence: z.number().min(0).max(1),
  evidenceSufficiency: z.number().min(0).max(1),
  issues: z.array(z.string().min(1).max(400)).max(8).default([]),
  missingChecks: z.array(z.string().min(1).max(300)).max(8).default([]),
  feedback: z.string().min(1).max(1200),
});
export type EvaluationResult = z.infer<typeof evaluationResultSchema>;

export const memoryLayerSchema = z.enum(["working", "episodic", "semantic"]);
export type MemoryLayer = z.infer<typeof memoryLayerSchema>;

export const memoryRecordSchema = z.object({
  id: z.string().min(1),
  layer: memoryLayerSchema,
  memoryKey: z.string().nullable().default(null),
  title: z.string().min(1).max(240),
  summary: z.string().min(1).max(2000),
  content: z.record(z.unknown()).default({}),
  tags: z.array(z.string().min(1).max(80)).default([]),
  confidence: z.number().min(0).max(1).default(0.8),
  sourceAgent: z.string().nullable().default(null),
  relevanceScore: z.number().nonnegative().optional(),
});
export type MemoryRecord = z.infer<typeof memoryRecordSchema>;

export const workingMemorySnapshotSchema = z.object({
  runId: z.string().min(1),
  ticketId: z.string().min(1),
  incidentSubject: z.string(),
  planVersion: z.number().int().nonnegative(),
  currentObjective: z.string().nullable(),
  activeHypotheses: z.array(z.string()).default([]),
  pendingTasks: z.array(z.string()).default([]),
  completedTasks: z.array(z.string()).default([]),
  keyEvidenceCount: z.number().int().nonnegative().default(0),
});
export type WorkingMemorySnapshot = z.infer<typeof workingMemorySnapshotSchema>;

export const episodicWritebackSchema = z.object({
  memoryKey: z.string().min(1).max(180),
  title: z.string().min(1).max(240),
  summary: z.string().min(1).max(2000),
  content: z.object({
    ticketNumber: z.string(),
    rootCause: z.string(),
    verdict: evaluationVerdictSchema.nullable(),
    confidence: z.number().min(0).max(1),
    recommendedActions: z.array(z.string()).default([]),
    failedApproaches: z.array(z.string()).default([]),
    specialistHypotheses: z.array(z.string()).default([]),
  }),
  tags: z.array(z.string().min(1).max(80)).max(12).default([]),
  confidence: z.number().min(0).max(1),
  sourceAgent: z.string().min(1).max(80),
});
export type EpisodicWriteback = z.infer<typeof episodicWritebackSchema>;

export const a2aTaskStatusSchema = z.enum([
  "queued",
  "running",
  "completed",
  "failed",
  "timed_out",
  "cancelled",
]);
export type A2ATaskStatus = z.infer<typeof a2aTaskStatusSchema>;

export const a2aMessageTypeSchema = z.enum([
  "task_request",
  "task_result",
  "task_error",
  "plan_revision",
  "evaluation_feedback",
]);
export type A2AMessageType = z.infer<typeof a2aMessageTypeSchema>;

export const a2aConstraintsSchema = z.object({
  maxTokens: z.number().int().positive().default(1200),
  timeoutMs: z.number().int().positive().default(30_000),
  allowedTools: z.array(z.string().min(1).max(80)).default([]),
});
export type A2AConstraints = z.infer<typeof a2aConstraintsSchema>;

export const a2aTaskRecordSchema = z.object({
  id: z.string().min(1),
  runId: z.string().min(1),
  tenantId: z.string().min(1),
  correlationId: z.string().min(1).max(120),
  idempotencyKey: z.string().min(1).max(180),
  taskType: z.string().min(1).max(80),
  senderAgent: z.string().min(1).max(80),
  recipientAgent: z.string().min(1).max(80),
  status: a2aTaskStatusSchema,
  payload: z.record(z.unknown()).default({}),
  constraints: a2aConstraintsSchema,
  result: z.record(z.unknown()).nullable().default(null),
  error: z.string().nullable().default(null),
  attemptCount: z.number().int().positive().default(1),
  deadlineAt: z.string().nullable().default(null),
  startedAt: z.string().nullable().default(null),
  completedAt: z.string().nullable().default(null),
});
export type A2ATaskRecord = z.infer<typeof a2aTaskRecordSchema>;

export const a2aMessageEnvelopeSchema = z.object({
  id: z.string().min(1),
  runId: z.string().min(1),
  tenantId: z.string().min(1),
  taskId: z.string().min(1).nullable().default(null),
  correlationId: z.string().min(1).max(120),
  idempotencyKey: z.string().min(1).max(180),
  messageType: a2aMessageTypeSchema,
  senderAgent: z.string().min(1).max(80),
  recipientAgent: z.string().min(1).max(80),
  payload: z.record(z.unknown()).default({}),
  constraints: a2aConstraintsSchema.optional(),
  resultStatus: z.string().nullable().default(null),
  authSignature: z.string().min(16),
  deadlineAt: z.string().nullable().default(null),
  createdAt: z.string(),
});
export type A2AMessageEnvelope = z.infer<typeof a2aMessageEnvelopeSchema>;

export const allowlistedActionTypeSchema = z.enum([
  "update_ticket_priority",
  "reassign_ticket_team",
  "post_internal_note",
  "post_public_reply",
]);
export type AllowlistedActionType = z.infer<typeof allowlistedActionTypeSchema>;

export const actionRiskLevelSchema = z.enum(["low", "medium", "high"]);
export type ActionRiskLevel = z.infer<typeof actionRiskLevelSchema>;

export const proposedActionSchema = z.object({
  actionType: allowlistedActionTypeSchema,
  title: z.string().min(1).max(200),
  rationale: z.string().min(1).max(1000),
  riskLevel: actionRiskLevelSchema,
  payload: z.record(z.unknown()),
  supportingEvidence: z.array(z.string().min(1).max(300)).max(6).default([]),
});
export type ProposedAction = z.infer<typeof proposedActionSchema>;

export const resolutionProposalSchema = z.object({
  summary: z.string().min(1).max(1000),
  actions: z.array(proposedActionSchema).max(3).default([]),
});
export type ResolutionProposal = z.infer<typeof resolutionProposalSchema>;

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
  sourceType: z.enum(["ticket", "comment", "attachment", "rag_doc", "tool_output"]),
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

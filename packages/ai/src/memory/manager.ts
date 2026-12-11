import { escapeUntrustedTags } from "../agents/jsonUtils.js";
import {
  episodicWritebackSchema,
  workingMemorySnapshotSchema,
  type DiagnosisResult,
  type EpisodicWriteback,
  type EvaluationResult,
  type EvidenceItem,
  type IncidentContext,
  type InvestigationPlan,
  type MemoryRecord,
  type SpecialistFinding,
  type TriageResult,
  type WorkingMemorySnapshot,
} from "../schemas.js";

export function formatMemoriesForPrompt(memories: MemoryRecord[]): string {
  if (memories.length === 0) return "No relevant episodic or semantic memories recalled.";
  return memories
    .slice(0, 6)
    .map((m, idx) => {
      const tag = m.layer === "episodic" ? `MEM-E${idx + 1}` : `MEM-S${idx + 1}`;
      return `[${tag} | ${m.layer.toUpperCase()} | conf=${m.confidence.toFixed(2)}] ${escapeUntrustedTags(m.title)}: ${escapeUntrustedTags(m.summary.slice(0, 420))}`;
    })
    .join("\n");
}

export function buildWorkingMemorySnapshot(input: {
  runId: string;
  incident: IncidentContext;
  plans: InvestigationPlan[];
  specialistFindings: SpecialistFinding[];
  evidence: EvidenceItem[];
}): WorkingMemorySnapshot {
  const latestPlan = input.plans.at(-1) ?? null;
  const completedKeys = new Set(
    input.specialistFindings
      .filter((f) => f.planVersion === (latestPlan?.version ?? 1) && f.status === "completed")
      .map((f) => f.taskKey),
  );
  const pendingTasks = latestPlan
    ? latestPlan.tasks.filter((t) => !completedKeys.has(t.taskKey)).map((t) => `${t.taskKey}:${t.assignedAgent}`)
    : [];
  const completedTasks = input.specialistFindings
    .filter((f) => f.status === "completed")
    .map((f) => `${f.taskKey}:${f.agentKey}`);
  const activeHypotheses = input.specialistFindings
    .filter((f) => f.status === "completed")
    .map((f) => `[${f.agentKey}] ${f.hypothesis}`)
    .slice(0, 6);

  return workingMemorySnapshotSchema.parse({
    runId: input.runId,
    ticketId: input.incident.ticketId,
    incidentSubject: input.incident.subject,
    planVersion: latestPlan?.version ?? 0,
    currentObjective: latestPlan?.objective ?? null,
    activeHypotheses,
    pendingTasks,
    completedTasks,
    keyEvidenceCount: input.evidence.length,
  });
}

export function buildEpisodicWriteback(input: {
  runId: string;
  incident: IncidentContext;
  triage: TriageResult | null;
  diagnosis: DiagnosisResult;
  evaluations: EvaluationResult[];
  specialistFindings: SpecialistFinding[];
}): EpisodicWriteback {
  const latestEval = input.evaluations.at(-1) ?? null;
  const failedApproaches = input.specialistFindings
    .filter((f) => f.status === "failed" && f.error)
    .map((f) => `${f.agentKey} (${f.taskKey}) failed: ${f.error}`);

  const rawTags = [
    input.incident.categoryKey,
    input.triage?.severity ?? "medium",
    ...(input.triage?.affectedComponents ?? []).slice(0, 4),
  ]
    .map((t) => t.toLowerCase().replace(/[^a-z0-9_-]/g, "-").slice(0, 40))
    .filter((t) => t.length > 0);
  const tags = Array.from(new Set(rawTags)).slice(0, 8);

  const summary = [
    `Incident ${input.incident.ticketNumber}: ${input.incident.subject}.`,
    `Probable root cause: ${input.diagnosis.rootCause}`,
    input.diagnosis.recommendedActions.length > 0
      ? `Recommended actions: ${input.diagnosis.recommendedActions.slice(0, 3).join("; ")}.`
      : "",
  ]
    .filter(Boolean)
    .join(" ")
    .slice(0, 1800);

  return episodicWritebackSchema.parse({
    memoryKey: `episodic:run:${input.runId}`,
    title: `${input.incident.ticketNumber}: ${input.incident.subject}`.slice(0, 220),
    summary,
    content: {
      ticketNumber: input.incident.ticketNumber,
      rootCause: input.diagnosis.rootCause,
      verdict: latestEval?.verdict ?? null,
      confidence: input.diagnosis.confidence,
      recommendedActions: input.diagnosis.recommendedActions.slice(0, 6),
      failedApproaches: failedApproaches.slice(0, 6),
      specialistHypotheses: input.specialistFindings
        .filter((f) => f.status === "completed")
        .map((f) => `${f.agentKey}: ${f.hypothesis}`)
        .slice(0, 6),
    },
    tags,
    confidence: Math.min(1, Math.max(0.1, input.diagnosis.confidence)),
    sourceAgent: "diagnosis",
  });
}

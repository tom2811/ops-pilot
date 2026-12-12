import { createHash } from "node:crypto";
import { Annotation, END, START, StateGraph } from "@langchain/langgraph";
import { A2ABus } from "../a2a/protocol.js";
import {
  buildDiagnosisMessages,
  DIAGNOSIS_AGENT_KEY,
  DIAGNOSIS_PROMPT_VERSION,
  parseDiagnosisOutput,
} from "../agents/diagnosis.js";
import {
  buildEvaluatorMessages,
  EVALUATOR_AGENT_KEY,
  EVALUATOR_PROMPT_VERSION,
  parseEvaluatorOutput,
} from "../agents/evaluator.js";
import {
  buildPlannerMessages,
  parsePlanOutput,
  PLANNER_PROMPT_VERSION,
  PLANNING_AGENT_KEY,
} from "../agents/planner.js";
import {
  buildResolutionMessages,
  parseResolutionOutput,
  RESOLUTION_AGENT_KEY,
  RESOLUTION_PROMPT_VERSION,
} from "../agents/resolution.js";
import {
  buildSpecialistMessages,
  parseSpecialistOutput,
  SPECIALIST_PROMPT_VERSION,
} from "../agents/specialists.js";
import {
  buildTriageMessages,
  parseAndValidateTriage,
  TRIAGE_AGENT_KEY,
  TRIAGE_PROMPT_VERSION,
} from "../agents/triage.js";
import type { LLMProvider } from "../llm/provider.js";
import type { ModelRouter } from "../llm/router.js";
import { buildEpisodicWriteback, buildWorkingMemorySnapshot } from "../memory/manager.js";
import { buildKnowledgeQueryFromTriage, type RetrievedChunk } from "../rag/retrieval.js";
import {
  executionBudgetSchema,
  incidentSnapshotSchema,
  type A2AMessageEnvelope,
  type A2ATaskRecord,
  type AiRunStatus,
  type DiagnosisResult,
  type EpisodicWriteback,
  type EvaluationResult,
  type EvidenceItem,
  type ExecutionBudget,
  type IncidentContext,
  type IncidentSnapshot,
  type InvestigationPlan,
  type MemoryRecord,
  type ModelUsageRecord,
  type ResolutionProposal,
  type SpecialistFinding,
  type StepRecord,
  type TenantTaxonomy,
  type ToolExecutionRecord,
  type TriageResult,
  type WorkingMemorySnapshot,
} from "../schemas.js";

const KNOWLEDGE_AGENT_KEY = "knowledge_retrieval";

const MultiAgentAnnotation = Annotation.Root({
  runId: Annotation<string>(),
  tenantId: Annotation<string>(),
  tenantSlug: Annotation<string>(),
  ticketId: Annotation<string>(),
  correlationId: Annotation<string>(),

  incident: Annotation<IncidentContext | null>({
    reducer: (_l, r) => r,
    default: () => null,
  }),
  taxonomy: Annotation<TenantTaxonomy | null>({
    reducer: (_l, r) => r,
    default: () => null,
  }),
  triage: Annotation<TriageResult | null>({
    reducer: (_l, r) => r,
    default: () => null,
  }),
  retrievedKnowledge: Annotation<RetrievedChunk[]>({
    reducer: (_l, r) => r,
    default: () => [],
  }),
  retrievedMemories: Annotation<MemoryRecord[]>({
    reducer: (_l, r) => r,
    default: () => [],
  }),
  workingMemory: Annotation<WorkingMemorySnapshot | null>({
    reducer: (_l, r) => r,
    default: () => null,
  }),
  episodicWriteback: Annotation<EpisodicWriteback | null>({
    reducer: (_l, r) => r,
    default: () => null,
  }),
  plans: Annotation<InvestigationPlan[]>({
    reducer: (l, r) => l.concat(r),
    default: () => [],
  }),
  specialistFindings: Annotation<SpecialistFinding[]>({
    reducer: (l, r) => l.concat(r),
    default: () => [],
  }),
  diagnosis: Annotation<DiagnosisResult | null>({
    reducer: (_l, r) => r,
    default: () => null,
  }),
  evaluations: Annotation<EvaluationResult[]>({
    reducer: (l, r) => l.concat(r),
    default: () => [],
  }),
  resolutionProposal: Annotation<ResolutionProposal | null>({
    reducer: (_l, r) => r,
    default: () => null,
  }),
  enableResolution: Annotation<boolean>({
    reducer: (_l, r) => r,
    default: () => false,
  }),
  disabledAgents: Annotation<string[]>({
    reducer: (_l, r) => r,
    default: () => [],
  }),
  evidence: Annotation<EvidenceItem[]>({
    reducer: (l, r) => l.concat(r),
    default: () => [],
  }),
  steps: Annotation<StepRecord[]>({
    reducer: (l, r) => l.concat(r),
    default: () => [],
  }),
  toolExecutions: Annotation<ToolExecutionRecord[]>({
    reducer: (l, r) => l.concat(r),
    default: () => [],
  }),
  modelUsages: Annotation<ModelUsageRecord[]>({
    reducer: (l, r) => l.concat(r),
    default: () => [],
  }),
  budget: Annotation<ExecutionBudget>({
    reducer: (_l, r) => r,
    default: () =>
      executionBudgetSchema.parse({
        maxSteps: 16,
        maxTokens: 28_000,
        timeoutMs: 45_000,
        maxRevisions: 1,
      }),
  }),
  currentNode: Annotation<string>({
    reducer: (_l, r) => r,
    default: () => "start",
  }),
  status: Annotation<AiRunStatus>({
    reducer: (_l, r) => r,
    default: () => "running",
  }),
  error: Annotation<string | null>({
    reducer: (_l, r) => r,
    default: () => null,
  }),
});

type MultiAgentState = typeof MultiAgentAnnotation.State;

export type MultiAgentDependencies = {
  provider: LLMProvider;
  providerRouter?: ModelRouter;
  fetchIncidentSnapshot: (input: { tenantId: string; ticketId: string }) => Promise<IncidentSnapshot>;
  searchKnowledgeBase?: (input: {
    tenantId: string;
    query: string;
    topK: number;
  }) => Promise<RetrievedChunk[]>;
  recallMemories?: (input: {
    tenantId: string;
    query: string;
    layers: ("episodic" | "semantic")[];
    topK: number;
  }) => Promise<MemoryRecord[]>;
  a2aSecret?: string;
  onNodeProgress?: (nodeName: string) => Promise<void> | void;
};

export type RunMultiAgentInput = {
  runId: string;
  tenantId: string;
  tenantSlug: string;
  ticketId: string;
  correlationId: string;
  enableResolution?: boolean;
  disabledAgents?: string[];
  budget?: Partial<ExecutionBudget>;
};

export type RunMultiAgentOutput = {
  status: AiRunStatus;
  currentNode: string;
  triage: TriageResult | null;
  retrievedKnowledge: RetrievedChunk[];
  retrievedMemories: MemoryRecord[];
  workingMemory: WorkingMemorySnapshot | null;
  episodicWriteback: EpisodicWriteback | null;
  plans: InvestigationPlan[];
  specialistFindings: SpecialistFinding[];
  diagnosis: DiagnosisResult | null;
  evaluations: EvaluationResult[];
  resolutionProposal: ResolutionProposal | null;
  a2aTasks: A2ATaskRecord[];
  a2aMessages: A2AMessageEnvelope[];
  evidence: EvidenceItem[];
  budget: ExecutionBudget;
  steps: StepRecord[];
  toolExecutions: ToolExecutionRecord[];
  modelUsages: ModelUsageRecord[];
  error: string | null;
};

function hashPayload(value: unknown): string {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

function budgetExceeded(budget: ExecutionBudget): string | null {
  if (budget.stepsUsed > budget.maxSteps) {
    return `Step budget exceeded (${budget.stepsUsed}/${budget.maxSteps})`;
  }
  if (budget.tokensUsed >= budget.maxTokens) {
    return `Token budget exceeded (${budget.tokensUsed}/${budget.maxTokens})`;
  }
  return null;
}

function buildMultiAgentGraph(deps: MultiAgentDependencies, a2aBus: A2ABus) {
  const providerFor = (agentKey: string): LLMProvider =>
    deps.providerRouter ? deps.providerRouter.forAgent(agentKey) : deps.provider;
  const notifyNode = async (nodeName: string): Promise<void> => {
    try {
      await deps.onNodeProgress?.(nodeName);
    } catch {
      // Non-fatal progress telemetry must never interrupt execution
    }
  };
  const isDisabled = (state: MultiAgentState, agentKey: string): boolean =>
    state.disabledAgents.includes(agentKey);
  const fetchIncidentContext = async (state: MultiAgentState): Promise<Partial<MultiAgentState>> => {
    await notifyNode("fetch_incident_context");
    const started = Date.now();
    const stepIndex = state.steps.length;
    const nextBudget: ExecutionBudget = { ...state.budget, stepsUsed: state.budget.stepsUsed + 1 };
    const req = { tenantId: state.tenantId, ticketId: state.ticketId };
    const requestHash = hashPayload(req);

    try {
      const snapshot = incidentSnapshotSchema.parse(await deps.fetchIncidentSnapshot(req));
      const durationMs = Date.now() - started;

      const evidence: EvidenceItem[] = [
        {
          sourceType: "ticket",
          sourceId: snapshot.incident.ticketId,
          excerpt: `${snapshot.incident.subject}: ${snapshot.incident.description.slice(0, 320)}`,
          relevanceNote: "Primary incident report",
          collectedBy: TRIAGE_AGENT_KEY,
        },
        ...snapshot.incident.attachments.slice(0, 4).map(
          (att): EvidenceItem => ({
            sourceType: "attachment",
            sourceId: att.id,
            excerpt: att.textExcerpt
              ? `${att.filename}: ${att.textExcerpt.slice(0, 280)}`
              : `Attachment ${att.filename} (${att.contentType})`,
            relevanceNote: "Diagnostic attachment",
            collectedBy: TRIAGE_AGENT_KEY,
          }),
        ),
      ];

      const summary = {
        ticketNumber: snapshot.incident.ticketNumber,
        commentCount: snapshot.incident.comments.length,
        attachmentCount: snapshot.incident.attachments.length,
      };
      return {
        currentNode: "fetch_incident_context",
        incident: snapshot.incident,
        taxonomy: snapshot.taxonomy,
        evidence,
        budget: nextBudget,
        toolExecutions: [
          {
            toolName: "fetch_ticket_context",
            requestHash,
            status: "completed",
            latencyMs: durationMs,
            outputSummary: summary,
            error: null,
          },
        ],
        steps: [
          {
            stepIndex,
            agentKey: TRIAGE_AGENT_KEY,
            nodeName: "fetch_incident_context",
            status: "completed",
            inputSummary: { ticketId: state.ticketId },
            outputPayload: summary,
            durationMs,
            inputTokens: 0,
            outputTokens: 0,
            error: null,
          },
        ],
      };
    } catch (caught) {
      const durationMs = Date.now() - started;
      const message = caught instanceof Error ? caught.message : String(caught);
      return {
        currentNode: "fetch_incident_context",
        status: "failed",
        budget: nextBudget,
        error: message,
        toolExecutions: [
          {
            toolName: "fetch_ticket_context",
            requestHash,
            status: "failed",
            latencyMs: durationMs,
            outputSummary: null,
            error: message,
          },
        ],
        steps: [
          {
            stepIndex,
            agentKey: TRIAGE_AGENT_KEY,
            nodeName: "fetch_incident_context",
            status: "failed",
            inputSummary: { ticketId: state.ticketId },
            outputPayload: null,
            durationMs,
            inputTokens: 0,
            outputTokens: 0,
            error: message,
          },
        ],
      };
    }
  };

  const triageIncident = async (state: MultiAgentState): Promise<Partial<MultiAgentState>> => {
    await notifyNode("triage_incident");
    const started = Date.now();
    const stepIndex = state.steps.length;
    const nextBudget: ExecutionBudget = { ...state.budget, stepsUsed: state.budget.stepsUsed + 1 };
    const over = budgetExceeded(nextBudget);
    if (over) {
      return { currentNode: "triage_incident", status: "budget_exceeded", budget: nextBudget, error: over };
    }
    if (!state.incident || !state.taxonomy) {
      return { currentNode: "triage_incident", status: "failed", budget: nextBudget, error: "Missing incident context" };
    }

    try {
      const completion = await providerFor(TRIAGE_AGENT_KEY).complete({
        messages: buildTriageMessages(state.incident, state.taxonomy),
        temperature: 0.1,
        maxTokens: 1200,
        timeoutMs: nextBudget.timeoutMs,
        jsonMode: true,
      });
      const updatedBudget: ExecutionBudget = {
        ...nextBudget,
        tokensUsed: nextBudget.tokensUsed + completion.inputTokens + completion.outputTokens,
      };
      const usage: ModelUsageRecord = {
        agentKey: TRIAGE_AGENT_KEY,
        provider: completion.provider,
        model: completion.model,
        promptVersion: TRIAGE_PROMPT_VERSION,
        inputTokens: completion.inputTokens,
        outputTokens: completion.outputTokens,
        latencyMs: completion.latencyMs,
        estimatedCostUsd: completion.estimatedCostUsd,
      };

      const { result, normalizedNotes } = parseAndValidateTriage(
        completion.text,
        state.incident,
        state.taxonomy,
      );
      return {
        currentNode: "triage_incident",
        triage: result,
        budget: updatedBudget,
        modelUsages: [usage],
        steps: [
          {
            stepIndex,
            agentKey: TRIAGE_AGENT_KEY,
            nodeName: "triage_incident",
            status: "completed",
            inputSummary: { promptVersion: TRIAGE_PROMPT_VERSION },
            outputPayload: {
              categoryKey: result.categoryKey,
              severity: result.severity,
              confidence: result.confidence,
              normalizedNotes,
            },
            durationMs: Date.now() - started,
            inputTokens: completion.inputTokens,
            outputTokens: completion.outputTokens,
            error: null,
          },
        ],
      };
    } catch (caught) {
      const message = caught instanceof Error ? caught.message : String(caught);
      return {
        currentNode: "triage_incident",
        status: "failed",
        budget: nextBudget,
        error: message,
        steps: [
          {
            stepIndex,
            agentKey: TRIAGE_AGENT_KEY,
            nodeName: "triage_incident",
            status: "failed",
            inputSummary: { promptVersion: TRIAGE_PROMPT_VERSION },
            outputPayload: null,
            durationMs: Date.now() - started,
            inputTokens: 0,
            outputTokens: 0,
            error: message,
          },
        ],
      };
    }
  };

  const retrieveKnowledge = async (state: MultiAgentState): Promise<Partial<MultiAgentState>> => {
    await notifyNode("retrieve_knowledge");
    const started = Date.now();
    const stepIndex = state.steps.length;
    const nextBudget: ExecutionBudget = { ...state.budget, stepsUsed: state.budget.stepsUsed + 1 };
    if (isDisabled(state, KNOWLEDGE_AGENT_KEY)) {
      return {
        currentNode: "retrieve_knowledge",
        budget: nextBudget,
        steps: [
          {
            stepIndex,
            agentKey: KNOWLEDGE_AGENT_KEY,
            nodeName: "retrieve_knowledge",
            status: "skipped",
            inputSummary: { reason: "agent_disabled" },
            outputPayload: null,
            durationMs: Date.now() - started,
            inputTokens: 0,
            outputTokens: 0,
            error: null,
          },
        ],
      };
    }
    if ((!deps.searchKnowledgeBase && !deps.recallMemories) || !state.incident) {
      return { currentNode: "retrieve_knowledge", budget: nextBudget };
    }

    const query = buildKnowledgeQueryFromTriage(state.incident, state.triage);
    const toolExecutions: ToolExecutionRecord[] = [];
    const evidence: EvidenceItem[] = [];
    let chunks: RetrievedChunk[] = [];
    let memories: MemoryRecord[] = [];
    let kbFailed: string | null = null;

    if (deps.searchKnowledgeBase) {
      const kbStarted = Date.now();
      const req = { tenantId: state.tenantId, query, topK: 5 };
      const requestHash = hashPayload(req);
      try {
        chunks = await deps.searchKnowledgeBase(req);
        const kbDurationMs = Date.now() - kbStarted;
        for (const chunk of chunks) {
          evidence.push({
            sourceType: "rag_doc",
            sourceId: chunk.documentId,
            excerpt: `[${chunk.citationKey}] ${chunk.documentTitle}: ${chunk.content.slice(0, 320)}`,
            relevanceNote: `Hybrid RAG match (score ${chunk.fusedScore.toFixed(4)})`,
            collectedBy: KNOWLEDGE_AGENT_KEY,
          });
        }
        toolExecutions.push({
          toolName: "search_knowledge_base",
          requestHash,
          status: "completed",
          latencyMs: kbDurationMs,
          outputSummary: {
            query,
            hitCount: chunks.length,
            citations: chunks.map((c) => `${c.citationKey}: ${c.documentTitle}`),
          },
          error: null,
        });
      } catch (caught) {
        kbFailed = caught instanceof Error ? caught.message : String(caught);
        toolExecutions.push({
          toolName: "search_knowledge_base",
          requestHash,
          status: "failed",
          latencyMs: Date.now() - kbStarted,
          outputSummary: null,
          error: kbFailed,
        });
      }
    }

    if (deps.recallMemories) {
      const memStarted = Date.now();
      const memReq = {
        tenantId: state.tenantId,
        query,
        layers: ["episodic", "semantic"] as ("episodic" | "semantic")[],
        topK: 5,
      };
      const memHash = hashPayload(memReq);
      try {
        memories = await deps.recallMemories(memReq);
        for (const mem of memories) {
          evidence.push({
            sourceType: "memory",
            sourceId: mem.id,
            excerpt: `[${mem.layer.toUpperCase()}] ${mem.title}: ${mem.summary.slice(0, 300)}`,
            relevanceNote: `Recalled ${mem.layer} memory (conf ${mem.confidence.toFixed(2)})`,
            collectedBy: KNOWLEDGE_AGENT_KEY,
          });
        }
        toolExecutions.push({
          toolName: "recall_memories",
          requestHash: memHash,
          status: "completed",
          latencyMs: Date.now() - memStarted,
          outputSummary: {
            query,
            memoryCount: memories.length,
            layers: memories.map((m) => m.layer),
          },
          error: null,
        });
      } catch (caught) {
        const memErr = caught instanceof Error ? caught.message : String(caught);
        toolExecutions.push({
          toolName: "recall_memories",
          requestHash: memHash,
          status: "failed",
          latencyMs: Date.now() - memStarted,
          outputSummary: null,
          error: memErr,
        });
      }
    }

    const durationMs = Date.now() - started;
    const summary = {
      query,
      hitCount: chunks.length,
      memoryCount: memories.length,
      citations: chunks.map((c) => `${c.citationKey}: ${c.documentTitle}`),
    };
    return {
      currentNode: "retrieve_knowledge",
      retrievedKnowledge: chunks,
      retrievedMemories: memories,
      evidence,
      budget: nextBudget,
      toolExecutions,
      steps: [
        {
          stepIndex,
          agentKey: KNOWLEDGE_AGENT_KEY,
          nodeName: "retrieve_knowledge",
          status: kbFailed && memories.length === 0 ? "failed" : "completed",
          inputSummary: { query, topK: 5 },
          outputPayload: summary,
          durationMs,
          inputTokens: 0,
          outputTokens: 0,
          error: kbFailed && memories.length === 0 ? kbFailed : null,
        },
      ],
    };
  };

  const planInvestigation = async (state: MultiAgentState): Promise<Partial<MultiAgentState>> => {
    await notifyNode("plan_investigation");
    const started = Date.now();
    const stepIndex = state.steps.length;
    const nextBudget: ExecutionBudget = { ...state.budget, stepsUsed: state.budget.stepsUsed + 1 };
    const over = budgetExceeded(nextBudget);
    if (over) {
      return { currentNode: "plan_investigation", status: "budget_exceeded", budget: nextBudget, error: over };
    }
    if (!state.incident || !state.triage) {
      return { currentNode: "plan_investigation", status: "failed", budget: nextBudget, error: "Missing triage state" };
    }

    const nextVersion = state.plans.length + 1;
    const previousPlan = state.plans.at(-1) ?? null;
    const criticFeedback = state.evaluations.at(-1) ?? null;

    try {
      const completion = await providerFor(PLANNING_AGENT_KEY).complete({
        messages: buildPlannerMessages({
          incident: state.incident,
          triage: state.triage,
          knowledge: state.retrievedKnowledge,
          memories: state.retrievedMemories,
          nextVersion,
          previousPlan,
          criticFeedback,
        }),
        temperature: 0.1,
        maxTokens: 1000,
        timeoutMs: nextBudget.timeoutMs,
        jsonMode: true,
      });

      const updatedBudget: ExecutionBudget = {
        ...nextBudget,
        tokensUsed: nextBudget.tokensUsed + completion.inputTokens + completion.outputTokens,
      };
      const usage: ModelUsageRecord = {
        agentKey: PLANNING_AGENT_KEY,
        provider: completion.provider,
        model: completion.model,
        promptVersion: PLANNER_PROMPT_VERSION,
        inputTokens: completion.inputTokens,
        outputTokens: completion.outputTokens,
        latencyMs: completion.latencyMs,
        estimatedCostUsd: completion.estimatedCostUsd,
      };

      const plan = parsePlanOutput(completion.text, nextVersion);
      return {
        currentNode: "plan_investigation",
        plans: [plan],
        budget: updatedBudget,
        modelUsages: [usage],
        steps: [
          {
            stepIndex,
            agentKey: PLANNING_AGENT_KEY,
            nodeName: "plan_investigation",
            status: "completed",
            inputSummary: { version: nextVersion, revised: Boolean(criticFeedback) },
            outputPayload: {
              version: plan.version,
              taskCount: plan.tasks.length,
              agents: plan.tasks.map((t) => t.assignedAgent),
              revisionReason: plan.revisionReason,
            },
            durationMs: Date.now() - started,
            inputTokens: completion.inputTokens,
            outputTokens: completion.outputTokens,
            error: null,
          },
        ],
      };
    } catch (caught) {
      const message = caught instanceof Error ? caught.message : String(caught);
      return {
        currentNode: "plan_investigation",
        status: "failed",
        budget: nextBudget,
        error: message,
        steps: [
          {
            stepIndex,
            agentKey: PLANNING_AGENT_KEY,
            nodeName: "plan_investigation",
            status: "failed",
            inputSummary: { version: nextVersion },
            outputPayload: null,
            durationMs: Date.now() - started,
            inputTokens: 0,
            outputTokens: 0,
            error: message,
          },
        ],
      };
    }
  };

  const executeSpecialists = async (state: MultiAgentState): Promise<Partial<MultiAgentState>> => {
    await notifyNode("execute_specialists");
    const activePlan = state.plans.at(-1);
    const nextBudget: ExecutionBudget = { ...state.budget, stepsUsed: state.budget.stepsUsed + 1 };
    const over = budgetExceeded(nextBudget);
    if (over) {
      return { currentNode: "execute_specialists", status: "budget_exceeded", budget: nextBudget, error: over };
    }
    if (!activePlan || !state.incident || !state.triage) {
      return { currentNode: "execute_specialists", status: "failed", budget: nextBudget, error: "No active plan" };
    }

    const baseStepIndex = state.steps.length;
    const activeTasks = activePlan.tasks.filter((task) => !isDisabled(state, task.assignedAgent));
    const skippedTasks = activePlan.tasks.filter((task) => isDisabled(state, task.assignedAgent));

    if (activeTasks.length === 0) {
      return {
        currentNode: "execute_specialists",
        budget: nextBudget,
        steps: skippedTasks.map((task, idx) => ({
          stepIndex: baseStepIndex + idx,
          agentKey: task.assignedAgent,
          nodeName: `specialist_${task.assignedAgent}`,
          status: "skipped",
          inputSummary: { planVersion: activePlan.version, taskKey: task.taskKey, reason: "agent_disabled" },
          outputPayload: null,
          durationMs: 0,
          inputTokens: 0,
          outputTokens: 0,
          error: null,
        })),
      };
    }

    const settled = await Promise.allSettled(
      activeTasks.map(async (task, idx) => {
        const started = Date.now();
        const { task: a2aTask } = a2aBus.dispatchTask({
          idempotencyKey: `${state.runId}:plan-v${activePlan.version}:${task.taskKey}`,
          taskType: task.assignedAgent,
          senderAgent: PLANNING_AGENT_KEY,
          recipientAgent: task.assignedAgent,
          payload: {
            planVersion: activePlan.version,
            taskKey: task.taskKey,
            title: task.title,
            instructions: task.instructions,
          },
          constraints: {
            maxTokens: 1000,
            timeoutMs: nextBudget.timeoutMs,
            allowedTools: ["search_knowledge_base", "recall_memories"],
          },
          deadlineMs: nextBudget.timeoutMs,
        });
        try {
          const completion = await providerFor(task.assignedAgent).complete({
            messages: buildSpecialistMessages({
              task,
              incident: state.incident!,
              triage: state.triage!,
              knowledge: state.retrievedKnowledge,
            }),
            temperature: 0.1,
            maxTokens: 1000,
            timeoutMs: nextBudget.timeoutMs,
            jsonMode: true,
          });
          const finding = parseSpecialistOutput(
            completion.text,
            task,
            activePlan.version,
            state.retrievedKnowledge,
          );
          a2aBus.completeTask(a2aTask.id, {
            hypothesis: finding.hypothesis,
            confidence: finding.confidence,
            findings: finding.findings,
            supportingCitations: finding.supportingCitations,
          });
          return {
            idx,
            task,
            finding,
            completion,
            durationMs: Date.now() - started,
          };
        } catch (err) {
          const errMsg = err instanceof Error ? err.message : String(err);
          a2aBus.failTask(a2aTask.id, errMsg, /timeout|abort/i.test(errMsg));
          throw err;
        }
      }),
    );

    const findings: SpecialistFinding[] = [];
    const steps: StepRecord[] = [];
    const usages: ModelUsageRecord[] = [];
    let addedTokens = 0;

    settled.forEach((outcome, idx) => {
      const task = activeTasks[idx]!;
      if (outcome.status === "fulfilled") {
        const { finding, completion, durationMs } = outcome.value;
        addedTokens += completion.inputTokens + completion.outputTokens;
        findings.push(finding);
        usages.push({
          agentKey: task.assignedAgent,
          provider: completion.provider,
          model: completion.model,
          promptVersion: SPECIALIST_PROMPT_VERSION,
          inputTokens: completion.inputTokens,
          outputTokens: completion.outputTokens,
          latencyMs: completion.latencyMs,
          estimatedCostUsd: completion.estimatedCostUsd,
        });
        steps.push({
          stepIndex: baseStepIndex + idx,
          agentKey: task.assignedAgent,
          nodeName: `specialist_${task.assignedAgent}`,
          status: "completed",
          inputSummary: { planVersion: activePlan.version, taskKey: task.taskKey },
          outputPayload: {
            hypothesis: finding.hypothesis,
            confidence: finding.confidence,
            findingCount: finding.findings.length,
          },
          durationMs,
          inputTokens: completion.inputTokens,
          outputTokens: completion.outputTokens,
          error: null,
        });
      } else {
        const errMsg =
          outcome.reason instanceof Error ? outcome.reason.message : String(outcome.reason);
        findings.push({
          agentKey: task.assignedAgent,
          taskKey: task.taskKey,
          planVersion: activePlan.version,
          status: "failed",
          hypothesis: "Specialist execution failed before producing findings.",
          findings: [],
          supportingCitations: [],
          confidence: 0,
          recommendedChecks: [],
          error: errMsg,
        });
        steps.push({
          stepIndex: baseStepIndex + idx,
          agentKey: task.assignedAgent,
          nodeName: `specialist_${task.assignedAgent}`,
          status: "failed",
          inputSummary: { planVersion: activePlan.version, taskKey: task.taskKey },
          outputPayload: null,
          durationMs: 0,
          inputTokens: 0,
          outputTokens: 0,
          error: errMsg,
        });
      }
    });

    skippedTasks.forEach((task, sIdx) => {
      steps.push({
        stepIndex: baseStepIndex + activeTasks.length + sIdx,
        agentKey: task.assignedAgent,
        nodeName: `specialist_${task.assignedAgent}`,
        status: "skipped",
        inputSummary: { planVersion: activePlan.version, taskKey: task.taskKey, reason: "agent_disabled" },
        outputPayload: null,
        durationMs: 0,
        inputTokens: 0,
        outputTokens: 0,
        error: null,
      });
    });

    const updatedBudget: ExecutionBudget = {
      ...nextBudget,
      tokensUsed: nextBudget.tokensUsed + addedTokens,
    };

    const anyCompleted = findings.some((f) => f.status === "completed");
    if (!anyCompleted) {
      return {
        currentNode: "execute_specialists",
        status: "failed",
        error: "All specialist investigation agents failed",
        specialistFindings: findings,
        steps,
        modelUsages: usages,
        budget: updatedBudget,
      };
    }

    return {
      currentNode: "execute_specialists",
      specialistFindings: findings,
      steps,
      modelUsages: usages,
      budget: updatedBudget,
    };
  };

  const synthesizeDiagnosis = async (state: MultiAgentState): Promise<Partial<MultiAgentState>> => {
    await notifyNode("synthesize_diagnosis");
    const started = Date.now();
    const stepIndex = state.steps.length;
    const nextBudget: ExecutionBudget = { ...state.budget, stepsUsed: state.budget.stepsUsed + 1 };
    const over = budgetExceeded(nextBudget);
    if (over) {
      return { currentNode: "synthesize_diagnosis", status: "budget_exceeded", budget: nextBudget, error: over };
    }
    if (!state.incident || !state.triage) {
      return { currentNode: "synthesize_diagnosis", status: "failed", budget: nextBudget, error: "Missing state" };
    }

    try {
      const completion = await providerFor(DIAGNOSIS_AGENT_KEY).complete({
        messages: buildDiagnosisMessages({
          incident: state.incident,
          triage: state.triage,
          knowledge: state.retrievedKnowledge,
          memories: state.retrievedMemories,
          specialistFindings: state.specialistFindings,
          priorCritic: state.evaluations.at(-1) ?? null,
        }),
        temperature: 0.1,
        maxTokens: 1400,
        timeoutMs: nextBudget.timeoutMs,
        jsonMode: true,
      });

      const updatedBudget: ExecutionBudget = {
        ...nextBudget,
        tokensUsed: nextBudget.tokensUsed + completion.inputTokens + completion.outputTokens,
      };
      const usage: ModelUsageRecord = {
        agentKey: DIAGNOSIS_AGENT_KEY,
        provider: completion.provider,
        model: completion.model,
        promptVersion: DIAGNOSIS_PROMPT_VERSION,
        inputTokens: completion.inputTokens,
        outputTokens: completion.outputTokens,
        latencyMs: completion.latencyMs,
        estimatedCostUsd: completion.estimatedCostUsd,
      };

      const diagnosis = parseDiagnosisOutput(completion.text);
      return {
        currentNode: "synthesize_diagnosis",
        diagnosis,
        budget: updatedBudget,
        modelUsages: [usage],
        steps: [
          {
            stepIndex,
            agentKey: DIAGNOSIS_AGENT_KEY,
            nodeName: "synthesize_diagnosis",
            status: "completed",
            inputSummary: { specialistFindingCount: state.specialistFindings.length },
            outputPayload: {
              rootCause: diagnosis.rootCause,
              confidence: diagnosis.confidence,
              actionCount: diagnosis.recommendedActions.length,
            },
            durationMs: Date.now() - started,
            inputTokens: completion.inputTokens,
            outputTokens: completion.outputTokens,
            error: null,
          },
        ],
      };
    } catch (caught) {
      const message = caught instanceof Error ? caught.message : String(caught);
      return {
        currentNode: "synthesize_diagnosis",
        status: "failed",
        budget: nextBudget,
        error: message,
        steps: [
          {
            stepIndex,
            agentKey: DIAGNOSIS_AGENT_KEY,
            nodeName: "synthesize_diagnosis",
            status: "failed",
            inputSummary: {},
            outputPayload: null,
            durationMs: Date.now() - started,
            inputTokens: 0,
            outputTokens: 0,
            error: message,
          },
        ],
      };
    }
  };

  const evaluateDiagnosis = async (state: MultiAgentState): Promise<Partial<MultiAgentState>> => {
    await notifyNode("evaluate_diagnosis");
    const started = Date.now();
    const stepIndex = state.steps.length;
    const nextBudget: ExecutionBudget = { ...state.budget, stepsUsed: state.budget.stepsUsed + 1 };
    if (isDisabled(state, EVALUATOR_AGENT_KEY)) {
      return {
        currentNode: "evaluate_diagnosis",
        budget: nextBudget,
        steps: [
          {
            stepIndex,
            agentKey: EVALUATOR_AGENT_KEY,
            nodeName: "evaluate_diagnosis",
            status: "skipped",
            inputSummary: { reason: "agent_disabled" },
            outputPayload: null,
            durationMs: Date.now() - started,
            inputTokens: 0,
            outputTokens: 0,
            error: null,
          },
        ],
      };
    }
    const over = budgetExceeded(nextBudget);
    if (over) {
      return { currentNode: "evaluate_diagnosis", status: "budget_exceeded", budget: nextBudget, error: over };
    }
    if (!state.incident || !state.diagnosis) {
      return { currentNode: "evaluate_diagnosis", status: "failed", budget: nextBudget, error: "Missing diagnosis" };
    }

    const iteration = state.evaluations.length + 1;
    try {
      const completion = await providerFor(EVALUATOR_AGENT_KEY).complete({
        messages: buildEvaluatorMessages({
          iteration,
          incident: state.incident,
          diagnosis: state.diagnosis,
          specialistFindings: state.specialistFindings,
          knowledge: state.retrievedKnowledge,
        }),
        temperature: 0.1,
        maxTokens: 900,
        timeoutMs: nextBudget.timeoutMs,
        jsonMode: true,
      });

      const evaluation = parseEvaluatorOutput(completion.text, iteration);
      const willRevise =
        evaluation.verdict === "revise" &&
        nextBudget.revisionsUsed < nextBudget.maxRevisions &&
        nextBudget.stepsUsed + 3 <= nextBudget.maxSteps;

      a2aBus.sendMessage({
        idempotencyKey: `${state.runId}:eval-${iteration}`,
        messageType: willRevise ? "plan_revision" : "evaluation_feedback",
        senderAgent: EVALUATOR_AGENT_KEY,
        recipientAgent: willRevise ? PLANNING_AGENT_KEY : DIAGNOSIS_AGENT_KEY,
        payload: {
          iteration,
          verdict: evaluation.verdict,
          confidence: evaluation.confidence,
          evidenceSufficiency: evaluation.evidenceSufficiency,
          missingChecks: evaluation.missingChecks,
          feedback: evaluation.feedback,
        },
        resultStatus: evaluation.verdict,
      });

      const updatedBudget: ExecutionBudget = {
        ...nextBudget,
        tokensUsed: nextBudget.tokensUsed + completion.inputTokens + completion.outputTokens,
        revisionsUsed: willRevise ? nextBudget.revisionsUsed + 1 : nextBudget.revisionsUsed,
      };
      const usage: ModelUsageRecord = {
        agentKey: EVALUATOR_AGENT_KEY,
        provider: completion.provider,
        model: completion.model,
        promptVersion: EVALUATOR_PROMPT_VERSION,
        inputTokens: completion.inputTokens,
        outputTokens: completion.outputTokens,
        latencyMs: completion.latencyMs,
        estimatedCostUsd: completion.estimatedCostUsd,
      };

      return {
        currentNode: "evaluate_diagnosis",
        evaluations: [evaluation],
        budget: updatedBudget,
        modelUsages: [usage],
        steps: [
          {
            stepIndex,
            agentKey: EVALUATOR_AGENT_KEY,
            nodeName: "evaluate_diagnosis",
            status: "completed",
            inputSummary: { iteration, willRevise },
            outputPayload: {
              verdict: evaluation.verdict,
              confidence: evaluation.confidence,
              evidenceSufficiency: evaluation.evidenceSufficiency,
              willRevise,
            },
            durationMs: Date.now() - started,
            inputTokens: completion.inputTokens,
            outputTokens: completion.outputTokens,
            error: null,
          },
        ],
      };
    } catch (caught) {
      const message = caught instanceof Error ? caught.message : String(caught);
      return {
        currentNode: "evaluate_diagnosis",
        status: "failed",
        budget: nextBudget,
        error: message,
        steps: [
          {
            stepIndex,
            agentKey: EVALUATOR_AGENT_KEY,
            nodeName: "evaluate_diagnosis",
            status: "failed",
            inputSummary: { iteration },
            outputPayload: null,
            durationMs: Date.now() - started,
            inputTokens: 0,
            outputTokens: 0,
            error: message,
          },
        ],
      };
    }
  };

  const proposeResolution = async (state: MultiAgentState): Promise<Partial<MultiAgentState>> => {
    await notifyNode("propose_resolution");
    const started = Date.now();
    const stepIndex = state.steps.length;
    const nextBudget: ExecutionBudget = { ...state.budget, stepsUsed: state.budget.stepsUsed + 1 };
    if (isDisabled(state, RESOLUTION_AGENT_KEY)) {
      return {
        currentNode: "propose_resolution",
        budget: nextBudget,
        steps: [
          {
            stepIndex,
            agentKey: RESOLUTION_AGENT_KEY,
            nodeName: "propose_resolution",
            status: "skipped",
            inputSummary: { reason: "agent_disabled" },
            outputPayload: null,
            durationMs: Date.now() - started,
            inputTokens: 0,
            outputTokens: 0,
            error: null,
          },
        ],
      };
    }
    const over = budgetExceeded(nextBudget);
    if (over) {
      return { currentNode: "propose_resolution", status: "budget_exceeded", budget: nextBudget, error: over };
    }
    if (!state.incident || !state.taxonomy || !state.triage || !state.diagnosis) {
      return { currentNode: "propose_resolution", budget: nextBudget };
    }

    const { task: resTask } = a2aBus.dispatchTask({
      idempotencyKey: `${state.runId}:resolution-v1`,
      taskType: "resolution_proposal",
      senderAgent: DIAGNOSIS_AGENT_KEY,
      recipientAgent: RESOLUTION_AGENT_KEY,
      payload: {
        rootCause: state.diagnosis.rootCause,
        confidence: state.diagnosis.confidence,
      },
      constraints: {
        maxTokens: 1000,
        timeoutMs: nextBudget.timeoutMs,
        allowedTools: ["propose_allowlisted_action"],
      },
      deadlineMs: nextBudget.timeoutMs,
    });

    try {
      const completion = await providerFor(RESOLUTION_AGENT_KEY).complete({
        messages: buildResolutionMessages({
          incident: state.incident,
          taxonomy: state.taxonomy,
          triage: state.triage,
          diagnosis: state.diagnosis,
        }),
        temperature: 0.1,
        maxTokens: 1000,
        timeoutMs: nextBudget.timeoutMs,
        jsonMode: true,
      });

      const { proposal, rejectedActions } = parseResolutionOutput(completion.text, state.taxonomy);
      a2aBus.completeTask(resTask.id, {
        summary: proposal.summary,
        proposedActionCount: proposal.actions.length,
        rejectedActions,
      });

      const updatedBudget: ExecutionBudget = {
        ...nextBudget,
        tokensUsed: nextBudget.tokensUsed + completion.inputTokens + completion.outputTokens,
      };
      const usage: ModelUsageRecord = {
        agentKey: RESOLUTION_AGENT_KEY,
        provider: completion.provider,
        model: completion.model,
        promptVersion: RESOLUTION_PROMPT_VERSION,
        inputTokens: completion.inputTokens,
        outputTokens: completion.outputTokens,
        latencyMs: completion.latencyMs,
        estimatedCostUsd: completion.estimatedCostUsd,
      };

      return {
        currentNode: "propose_resolution",
        resolutionProposal: proposal,
        budget: updatedBudget,
        modelUsages: [usage],
        steps: [
          {
            stepIndex,
            agentKey: RESOLUTION_AGENT_KEY,
            nodeName: "propose_resolution",
            status: "completed",
            inputSummary: { diagnosisConfidence: state.diagnosis.confidence },
            outputPayload: {
              summary: proposal.summary,
              actionCount: proposal.actions.length,
              actionTypes: proposal.actions.map((a) => a.actionType),
              rejectedActions,
            },
            durationMs: Date.now() - started,
            inputTokens: completion.inputTokens,
            outputTokens: completion.outputTokens,
            error: null,
          },
        ],
      };
    } catch (caught) {
      const message = caught instanceof Error ? caught.message : String(caught);
      a2aBus.failTask(resTask.id, message);
      // Resolution proposal failure should not discard a verified diagnosis; record failed step and continue
      return {
        currentNode: "propose_resolution",
        resolutionProposal: null,
        budget: nextBudget,
        steps: [
          {
            stepIndex,
            agentKey: RESOLUTION_AGENT_KEY,
            nodeName: "propose_resolution",
            status: "failed",
            inputSummary: {},
            outputPayload: null,
            durationMs: Date.now() - started,
            inputTokens: 0,
            outputTokens: 0,
            error: message,
          },
        ],
      };
    }
  };

  const finalizeInvestigation = async (state: MultiAgentState): Promise<Partial<MultiAgentState>> => {
    await notifyNode("finalize_investigation");
    const started = Date.now();
    const latestEval = state.evaluations.at(-1) ?? null;
    const workingMemory = state.incident
      ? buildWorkingMemorySnapshot({
          runId: state.runId,
          incident: state.incident,
          plans: state.plans,
          specialistFindings: state.specialistFindings,
          evidence: state.evidence,
        })
      : null;
    const episodicWriteback =
      state.incident && state.diagnosis
        ? buildEpisodicWriteback({
            runId: state.runId,
            incident: state.incident,
            triage: state.triage,
            diagnosis: state.diagnosis,
            evaluations: state.evaluations,
            specialistFindings: state.specialistFindings,
          })
        : null;

    const hasPendingApprovals = (state.resolutionProposal?.actions.length ?? 0) > 0;

    return {
      currentNode: "finalize_investigation",
      status: hasPendingApprovals ? "awaiting_approval" : "completed",
      error: null,
      workingMemory,
      episodicWriteback,
      steps: [
        {
          stepIndex: state.steps.length,
          agentKey: DIAGNOSIS_AGENT_KEY,
          nodeName: "finalize_investigation",
          status: "completed",
          inputSummary: { planVersions: state.plans.length, evaluations: state.evaluations.length },
          outputPayload: {
            severity: state.triage?.severity ?? null,
            verdict: latestEval?.verdict ?? null,
            knowledgeHits: state.retrievedKnowledge.length,
            memoryHits: state.retrievedMemories.length,
            specialistCount: state.specialistFindings.length,
            proposedActionCount: state.resolutionProposal?.actions.length ?? 0,
          },
          durationMs: Date.now() - started,
          inputTokens: 0,
          outputTokens: 0,
          error: null,
        },
      ],
    };
  };

  const handleFailure = async (state: MultiAgentState): Promise<Partial<MultiAgentState>> => ({
    currentNode: "handle_failure",
    status: state.status === "budget_exceeded" ? "budget_exceeded" : "failed",
    error: state.error ?? "Multi-agent investigation failed",
  });

  const okOrFail = (next: string) => (state: MultiAgentState): string => {
    if (state.status === "failed" || state.status === "budget_exceeded") return "handle_failure";
    return next;
  };

  const routeAfterEvaluate = (state: MultiAgentState): string => {
    if (state.status === "failed" || state.status === "budget_exceeded") return "handle_failure";
    const latest = state.evaluations.at(-1);
    const revisedNow =
      latest?.verdict === "revise" &&
      state.plans.length <= state.budget.revisionsUsed &&
      state.budget.tokensUsed < state.budget.maxTokens;
    if (revisedNow) return "plan_investigation";
    return state.enableResolution ? "propose_resolution" : "finalize_investigation";
  };

  return new StateGraph(MultiAgentAnnotation)
    .addNode("fetch_incident_context", fetchIncidentContext)
    .addNode("triage_incident", triageIncident)
    .addNode("retrieve_knowledge", retrieveKnowledge)
    .addNode("plan_investigation", planInvestigation)
    .addNode("execute_specialists", executeSpecialists)
    .addNode("synthesize_diagnosis", synthesizeDiagnosis)
    .addNode("evaluate_diagnosis", evaluateDiagnosis)
    .addNode("propose_resolution", proposeResolution)
    .addNode("finalize_investigation", finalizeInvestigation)
    .addNode("handle_failure", handleFailure)
    .addEdge(START, "fetch_incident_context")
    .addConditionalEdges("fetch_incident_context", okOrFail("triage_incident"), {
      triage_incident: "triage_incident",
      handle_failure: "handle_failure",
    })
    .addConditionalEdges("triage_incident", okOrFail("retrieve_knowledge"), {
      retrieve_knowledge: "retrieve_knowledge",
      handle_failure: "handle_failure",
    })
    .addConditionalEdges("retrieve_knowledge", okOrFail("plan_investigation"), {
      plan_investigation: "plan_investigation",
      handle_failure: "handle_failure",
    })
    .addConditionalEdges("plan_investigation", okOrFail("execute_specialists"), {
      execute_specialists: "execute_specialists",
      handle_failure: "handle_failure",
    })
    .addConditionalEdges("execute_specialists", okOrFail("synthesize_diagnosis"), {
      synthesize_diagnosis: "synthesize_diagnosis",
      handle_failure: "handle_failure",
    })
    .addConditionalEdges("synthesize_diagnosis", okOrFail("evaluate_diagnosis"), {
      evaluate_diagnosis: "evaluate_diagnosis",
      handle_failure: "handle_failure",
    })
    .addConditionalEdges("evaluate_diagnosis", routeAfterEvaluate, {
      plan_investigation: "plan_investigation",
      propose_resolution: "propose_resolution",
      finalize_investigation: "finalize_investigation",
      handle_failure: "handle_failure",
    })
    .addConditionalEdges("propose_resolution", okOrFail("finalize_investigation"), {
      finalize_investigation: "finalize_investigation",
      handle_failure: "handle_failure",
    })
    .addEdge("finalize_investigation", END)
    .addEdge("handle_failure", END)
    .compile();
}

export async function runMultiAgentInvestigation(
  input: RunMultiAgentInput,
  deps: MultiAgentDependencies,
): Promise<RunMultiAgentOutput> {
  const a2aBus = new A2ABus({
    tenantId: input.tenantId,
    runId: input.runId,
    correlationId: input.correlationId,
    secret: deps.a2aSecret ?? "opspilot-dev-a2a-secret",
  });
  const graph = buildMultiAgentGraph(deps, a2aBus);
  const budget = executionBudgetSchema.parse({
    maxSteps: 18,
    maxTokens: 28_000,
    timeoutMs: 45_000,
    maxRevisions: 1,
    ...(input.budget ?? {}),
  });

  const finalState = await graph.invoke({
    runId: input.runId,
    tenantId: input.tenantId,
    tenantSlug: input.tenantSlug,
    ticketId: input.ticketId,
    correlationId: input.correlationId,
    enableResolution: input.enableResolution ?? false,
    disabledAgents: input.disabledAgents ?? [],
    budget,
    status: "running",
    currentNode: "start",
  });

  const a2aSnapshot = a2aBus.snapshot();

  return {
    status: finalState.status,
    currentNode: finalState.currentNode,
    triage: finalState.triage,
    retrievedKnowledge: finalState.retrievedKnowledge,
    retrievedMemories: finalState.retrievedMemories,
    workingMemory: finalState.workingMemory,
    episodicWriteback: finalState.episodicWriteback,
    plans: finalState.plans,
    specialistFindings: finalState.specialistFindings,
    diagnosis: finalState.diagnosis,
    evaluations: finalState.evaluations,
    resolutionProposal: finalState.resolutionProposal,
    a2aTasks: a2aSnapshot.tasks,
    a2aMessages: a2aSnapshot.messages,
    evidence: finalState.evidence,
    budget: finalState.budget,
    steps: finalState.steps,
    toolExecutions: finalState.toolExecutions,
    modelUsages: finalState.modelUsages,
    error: finalState.error,
  };
}

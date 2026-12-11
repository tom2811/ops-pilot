import { createHash } from "node:crypto";
import { Annotation, END, START, StateGraph } from "@langchain/langgraph";
import {
  buildTriageMessages,
  parseAndValidateTriage,
  TRIAGE_AGENT_KEY,
  TRIAGE_PROMPT_VERSION,
} from "../agents/triage.js";
import type { LLMProvider } from "../llm/provider.js";
import {
  executionBudgetSchema,
  incidentSnapshotSchema,
  type AiRunStatus,
  type EvidenceItem,
  type ExecutionBudget,
  type IncidentContext,
  type IncidentSnapshot,
  type ModelUsageRecord,
  type StepRecord,
  type TenantTaxonomy,
  type ToolExecutionRecord,
  type TriageResult,
} from "../schemas.js";

const InvestigationAnnotation = Annotation.Root({
  runId: Annotation<string>(),
  tenantId: Annotation<string>(),
  tenantSlug: Annotation<string>(),
  ticketId: Annotation<string>(),
  correlationId: Annotation<string>(),

  incident: Annotation<IncidentContext | null>({
    reducer: (_left, right) => right,
    default: () => null,
  }),
  taxonomy: Annotation<TenantTaxonomy | null>({
    reducer: (_left, right) => right,
    default: () => null,
  }),
  triage: Annotation<TriageResult | null>({
    reducer: (_left, right) => right,
    default: () => null,
  }),
  evidence: Annotation<EvidenceItem[]>({
    reducer: (left, right) => left.concat(right),
    default: () => [],
  }),
  steps: Annotation<StepRecord[]>({
    reducer: (left, right) => left.concat(right),
    default: () => [],
  }),
  toolExecutions: Annotation<ToolExecutionRecord[]>({
    reducer: (left, right) => left.concat(right),
    default: () => [],
  }),
  modelUsages: Annotation<ModelUsageRecord[]>({
    reducer: (left, right) => left.concat(right),
    default: () => [],
  }),
  budget: Annotation<ExecutionBudget>({
    reducer: (_left, right) => right,
    default: () => executionBudgetSchema.parse({}),
  }),
  currentNode: Annotation<string>({
    reducer: (_left, right) => right,
    default: () => "start",
  }),
  status: Annotation<AiRunStatus>({
    reducer: (_left, right) => right,
    default: () => "running",
  }),
  repairError: Annotation<string | null>({
    reducer: (_left, right) => right,
    default: () => null,
  }),
  error: Annotation<string | null>({
    reducer: (_left, right) => right,
    default: () => null,
  }),
});

export type InvestigationGraphState = typeof InvestigationAnnotation.State;

export type TriageGraphDependencies = {
  provider: LLMProvider;
  fetchIncidentSnapshot: (input: {
    tenantId: string;
    ticketId: string;
  }) => Promise<IncidentSnapshot>;
  onStep?: (step: StepRecord) => Promise<void> | void;
};

export type RunIncidentTriageInput = {
  runId: string;
  tenantId: string;
  tenantSlug: string;
  ticketId: string;
  correlationId: string;
  budget?: Partial<ExecutionBudget>;
};

export type RunIncidentTriageOutput = {
  status: AiRunStatus;
  currentNode: string;
  triage: TriageResult | null;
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

function buildTriageGraph(deps: TriageGraphDependencies) {
  const fetchIncidentContext = async (
    state: InvestigationGraphState,
  ): Promise<Partial<InvestigationGraphState>> => {
    const started = Date.now();
    const stepIndex = state.steps.length;
    const nextBudget: ExecutionBudget = {
      ...state.budget,
      stepsUsed: state.budget.stepsUsed + 1,
    };

    if (nextBudget.stepsUsed > nextBudget.maxSteps) {
      const step: StepRecord = {
        stepIndex,
        agentKey: TRIAGE_AGENT_KEY,
        nodeName: "fetch_incident_context",
        status: "failed",
        inputSummary: { ticketId: state.ticketId },
        outputPayload: null,
        durationMs: Date.now() - started,
        inputTokens: 0,
        outputTokens: 0,
        error: "Execution step budget exceeded before context fetch",
      };
      await deps.onStep?.(step);
      return {
        currentNode: "fetch_incident_context",
        status: "budget_exceeded",
        budget: nextBudget,
        steps: [step],
        error: step.error,
      };
    }

    const requestPayload = { tenantId: state.tenantId, ticketId: state.ticketId };
    const requestHash = hashPayload(requestPayload);

    try {
      const rawSnapshot = await deps.fetchIncidentSnapshot(requestPayload);
      const snapshot = incidentSnapshotSchema.parse(rawSnapshot);
      const durationMs = Date.now() - started;

      const evidence: EvidenceItem[] = [
        {
          sourceType: "ticket",
          sourceId: snapshot.incident.ticketId,
          excerpt: `${snapshot.incident.subject}: ${snapshot.incident.description.slice(0, 320)}`,
          relevanceNote: "Primary incident report submitted by requester",
          collectedBy: TRIAGE_AGENT_KEY,
        },
      ];
      for (const attachment of snapshot.incident.attachments.slice(0, 4)) {
        evidence.push({
          sourceType: "attachment",
          sourceId: attachment.id,
          excerpt: attachment.textExcerpt
            ? `${attachment.filename}: ${attachment.textExcerpt.slice(0, 280)}`
            : `Attachment ${attachment.filename} (${attachment.contentType}, ${attachment.sizeBytes} bytes)`,
          relevanceNote: "Diagnostic artifact attached to ticket",
          collectedBy: TRIAGE_AGENT_KEY,
        });
      }

      const toolExecution: ToolExecutionRecord = {
        toolName: "fetch_ticket_context",
        requestHash,
        status: "completed",
        latencyMs: durationMs,
        outputSummary: {
          ticketNumber: snapshot.incident.ticketNumber,
          commentCount: snapshot.incident.comments.length,
          attachmentCount: snapshot.incident.attachments.length,
          categoryCount: snapshot.taxonomy.categories.length,
        },
        error: null,
      };

      const step: StepRecord = {
        stepIndex,
        agentKey: TRIAGE_AGENT_KEY,
        nodeName: "fetch_incident_context",
        status: "completed",
        inputSummary: { ticketId: state.ticketId },
        outputPayload: toolExecution.outputSummary,
        durationMs,
        inputTokens: 0,
        outputTokens: 0,
        error: null,
      };
      await deps.onStep?.(step);

      return {
        currentNode: "fetch_incident_context",
        incident: snapshot.incident,
        taxonomy: snapshot.taxonomy,
        evidence,
        budget: nextBudget,
        toolExecutions: [toolExecution],
        steps: [step],
      };
    } catch (caught) {
      const durationMs = Date.now() - started;
      const message = caught instanceof Error ? caught.message : String(caught);
      const toolExecution: ToolExecutionRecord = {
        toolName: "fetch_ticket_context",
        requestHash,
        status: "failed",
        latencyMs: durationMs,
        outputSummary: null,
        error: message,
      };
      const step: StepRecord = {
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
      };
      await deps.onStep?.(step);
      return {
        currentNode: "fetch_incident_context",
        status: "failed",
        budget: nextBudget,
        toolExecutions: [toolExecution],
        steps: [step],
        error: message,
      };
    }
  };

  const triageIncident = async (
    state: InvestigationGraphState,
  ): Promise<Partial<InvestigationGraphState>> => {
    const started = Date.now();
    const stepIndex = state.steps.length;
    const nextBudget: ExecutionBudget = {
      ...state.budget,
      stepsUsed: state.budget.stepsUsed + 1,
    };

    if (
      nextBudget.stepsUsed > nextBudget.maxSteps ||
      nextBudget.tokensUsed >= nextBudget.maxTokens
    ) {
      const error = "AI execution budget exceeded during triage";
      const step: StepRecord = {
        stepIndex,
        agentKey: TRIAGE_AGENT_KEY,
        nodeName: "triage_incident",
        status: "failed",
        inputSummary: { attempt: state.budget.revisionsUsed + 1 },
        outputPayload: null,
        durationMs: Date.now() - started,
        inputTokens: 0,
        outputTokens: 0,
        error,
      };
      await deps.onStep?.(step);
      return {
        currentNode: "triage_incident",
        status: "budget_exceeded",
        budget: nextBudget,
        steps: [step],
        error,
      };
    }

    if (!state.incident || !state.taxonomy) {
      return {
        currentNode: "triage_incident",
        status: "failed",
        budget: nextBudget,
        error: "Incident context missing before triage",
      };
    }

    const messages = buildTriageMessages(
      state.incident,
      state.taxonomy,
      state.repairError ?? undefined,
    );

    try {
      const completion = await deps.provider.complete({
        messages,
        temperature: 0.1,
        maxTokens: Math.min(1400, Math.max(256, nextBudget.maxTokens - nextBudget.tokensUsed)),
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

      if (updatedBudget.tokensUsed > updatedBudget.maxTokens) {
        const error = `Token budget exceeded (${updatedBudget.tokensUsed}/${updatedBudget.maxTokens})`;
        const step: StepRecord = {
          stepIndex,
          agentKey: TRIAGE_AGENT_KEY,
          nodeName: "triage_incident",
          status: "failed",
          inputSummary: { attempt: state.budget.revisionsUsed + 1 },
          outputPayload: null,
          durationMs: Date.now() - started,
          inputTokens: completion.inputTokens,
          outputTokens: completion.outputTokens,
          error,
        };
        await deps.onStep?.(step);
        return {
          currentNode: "triage_incident",
          status: "budget_exceeded",
          budget: updatedBudget,
          modelUsages: [usage],
          steps: [step],
          error,
        };
      }

      try {
        const { result, normalizedNotes } = parseAndValidateTriage(
          completion.text,
          state.incident,
          state.taxonomy,
        );
        const step: StepRecord = {
          stepIndex,
          agentKey: TRIAGE_AGENT_KEY,
          nodeName: "triage_incident",
          status: "completed",
          inputSummary: {
            attempt: state.budget.revisionsUsed + 1,
            promptVersion: TRIAGE_PROMPT_VERSION,
          },
          outputPayload: {
            categoryKey: result.categoryKey,
            severity: result.severity,
            prioritySuggestion: result.prioritySuggestion,
            confidence: result.confidence,
            normalizedNotes,
          },
          durationMs: Date.now() - started,
          inputTokens: completion.inputTokens,
          outputTokens: completion.outputTokens,
          error: null,
        };
        await deps.onStep?.(step);
        return {
          currentNode: "triage_incident",
          triage: result,
          budget: updatedBudget,
          repairError: null,
          modelUsages: [usage],
          steps: [step],
        };
      } catch (validationError) {
        const message =
          validationError instanceof Error ? validationError.message : String(validationError);
        const canRetry = updatedBudget.revisionsUsed < updatedBudget.maxRevisions;
        const retryBudget: ExecutionBudget = {
          ...updatedBudget,
          revisionsUsed: updatedBudget.revisionsUsed + 1,
        };
        const step: StepRecord = {
          stepIndex,
          agentKey: TRIAGE_AGENT_KEY,
          nodeName: "triage_incident",
          status: "failed",
          inputSummary: {
            attempt: state.budget.revisionsUsed + 1,
            willRetry: canRetry,
          },
          outputPayload: null,
          durationMs: Date.now() - started,
          inputTokens: completion.inputTokens,
          outputTokens: completion.outputTokens,
          error: message,
        };
        await deps.onStep?.(step);
        return {
          currentNode: "triage_incident",
          triage: null,
          budget: retryBudget,
          repairError: canRetry ? message : null,
          status: canRetry ? "running" : "failed",
          error: canRetry ? null : message,
          modelUsages: [usage],
          steps: [step],
        };
      }
    } catch (providerError) {
      const message =
        providerError instanceof Error ? providerError.message : String(providerError);
      const step: StepRecord = {
        stepIndex,
        agentKey: TRIAGE_AGENT_KEY,
        nodeName: "triage_incident",
        status: "failed",
        inputSummary: { attempt: state.budget.revisionsUsed + 1 },
        outputPayload: null,
        durationMs: Date.now() - started,
        inputTokens: 0,
        outputTokens: 0,
        error: message,
      };
      await deps.onStep?.(step);
      return {
        currentNode: "triage_incident",
        status: "failed",
        budget: nextBudget,
        steps: [step],
        error: message,
      };
    }
  };

  const finalizeInvestigation = async (
    state: InvestigationGraphState,
  ): Promise<Partial<InvestigationGraphState>> => {
    const started = Date.now();
    const step: StepRecord = {
      stepIndex: state.steps.length,
      agentKey: TRIAGE_AGENT_KEY,
      nodeName: "finalize_investigation",
      status: "completed",
      inputSummary: { hasTriage: Boolean(state.triage) },
      outputPayload: state.triage
        ? {
            severity: state.triage.severity,
            recommendedNextAgents: state.triage.recommendedNextAgents,
            evidenceCount: state.evidence.length,
          }
        : null,
      durationMs: Date.now() - started,
      inputTokens: 0,
      outputTokens: 0,
      error: null,
    };
    await deps.onStep?.(step);
    return {
      currentNode: "finalize_investigation",
      status: "completed",
      steps: [step],
      error: null,
    };
  };

  const handleFailure = async (
    state: InvestigationGraphState,
  ): Promise<Partial<InvestigationGraphState>> => {
    return {
      currentNode: "handle_failure",
      status: state.status === "budget_exceeded" ? "budget_exceeded" : "failed",
      error: state.error ?? "Investigation failed",
    };
  };

  const routeAfterFetch = (state: InvestigationGraphState): string => {
    if (state.status === "failed" || state.status === "budget_exceeded" || !state.incident) {
      return "handle_failure";
    }
    return "triage_incident";
  };

  const routeAfterTriage = (state: InvestigationGraphState): string => {
    if (state.status === "failed" || state.status === "budget_exceeded") {
      return "handle_failure";
    }
    if (state.triage) {
      return "finalize_investigation";
    }
    if (state.repairError) {
      return "triage_incident";
    }
    return "handle_failure";
  };

  return new StateGraph(InvestigationAnnotation)
    .addNode("fetch_incident_context", fetchIncidentContext)
    .addNode("triage_incident", triageIncident)
    .addNode("finalize_investigation", finalizeInvestigation)
    .addNode("handle_failure", handleFailure)
    .addEdge(START, "fetch_incident_context")
    .addConditionalEdges("fetch_incident_context", routeAfterFetch, {
      triage_incident: "triage_incident",
      handle_failure: "handle_failure",
    })
    .addConditionalEdges("triage_incident", routeAfterTriage, {
      triage_incident: "triage_incident",
      finalize_investigation: "finalize_investigation",
      handle_failure: "handle_failure",
    })
    .addEdge("finalize_investigation", END)
    .addEdge("handle_failure", END)
    .compile();
}

export async function runIncidentTriage(
  input: RunIncidentTriageInput,
  deps: TriageGraphDependencies,
): Promise<RunIncidentTriageOutput> {
  const graph = buildTriageGraph(deps);
  const budget = executionBudgetSchema.parse(input.budget ?? {});
  const finalState = await graph.invoke({
    runId: input.runId,
    tenantId: input.tenantId,
    tenantSlug: input.tenantSlug,
    ticketId: input.ticketId,
    correlationId: input.correlationId,
    budget,
    status: "running",
    currentNode: "start",
  });

  return {
    status: finalState.status,
    currentNode: finalState.currentNode,
    triage: finalState.triage,
    evidence: finalState.evidence,
    budget: finalState.budget,
    steps: finalState.steps,
    toolExecutions: finalState.toolExecutions,
    modelUsages: finalState.modelUsages,
    error: finalState.error,
  };
}

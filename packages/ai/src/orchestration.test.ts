import { describe, expect, it } from "vitest";
import {
  LLMTimeoutError,
  runMultiAgentInvestigation,
  type IncidentSnapshot,
  type LLMCompletionRequest,
  type LLMProvider,
  type RetrievedChunk,
} from "./index.js";

const SNAPSHOT: IncidentSnapshot = {
  incident: {
    ticketId: "00000000-0000-4000-8000-000000000301",
    ticketNumber: "APX-000019",
    subject: "Production API slow with 10-15s timeouts",
    description: "Customers report 504 timeouts on checkout endpoints; pg pool exhausted logged.",
    statusKey: "open",
    statusStage: "open",
    categoryKey: "software",
    categoryName: "Application",
    priorityKey: "high",
    priorityName: "High",
    teamName: "IT Ops",
    customFields: { site: "HQ" },
    comments: [],
    attachments: [
      {
        id: "att-1",
        filename: "checkout-api.log",
        contentType: "text/plain",
        sizeBytes: 1024,
        textExcerpt: "ERROR pg pool exhausted after 10000ms",
      },
    ],
    createdAt: "2026-12-11T10:00:00Z",
  },
  taxonomy: {
    categories: [{ key: "software", name: "Application" }],
    priorities: [
      { key: "high", name: "High", rank: 3 },
      { key: "critical", name: "Critical", rank: 4 },
    ],
    teams: [{ key: "it-ops", name: "IT Ops" }],
  },
};

const KB_CHUNKS: RetrievedChunk[] = [
  {
    chunkId: "chunk-1",
    documentId: "doc-1",
    documentTitle: "Production API Latency Runbook",
    documentVersion: 1,
    sourceType: "runbook",
    sectionTitle: "Mitigation",
    content: "Inspect pg_stat_activity for idle-in-transaction locks older than 5 minutes.",
    metadata: {},
    semanticScore: 0.91,
    keywordScore: 0.84,
    fusedScore: 0.044,
    citationKey: "KB-1",
  },
];

function createRoutedProvider(options: {
  criticVerdicts: Array<"approved" | "revise" | "insufficient_evidence">;
  failApplicationSpecialist?: boolean;
}): LLMProvider {
  let criticCount = 0;
  return {
    providerName: "gemini",
    model: "gemini-2.5-flash",
    async complete(req: LLMCompletionRequest) {
      const sys = req.messages[0]?.content ?? "";
      const user = req.messages[1]?.content ?? "";

      if (sys.includes("Incident Triage Agent")) {
        return {
          text: JSON.stringify({
            categoryKey: "software",
            severity: "critical",
            prioritySuggestion: "critical",
            confidence: 0.92,
            summary: "Checkout API 504 timeouts linked to PostgreSQL connection pool exhaustion.",
            affectedComponents: ["checkout-api", "postgresql"],
            symptoms: ["10-15s latency", "pg pool exhausted"],
            missingInformation: ["Active transaction lock tree"],
            recommendedNextAgents: ["database_investigation", "application_investigation"],
            reasoning: "Attachment log confirms pg pool saturation.",
          }),
          inputTokens: 200,
          outputTokens: 100,
          latencyMs: 50,
          provider: "gemini",
          model: "gemini-2.5-flash",
          estimatedCostUsd: 0.00006,
        };
      }

      if (sys.includes("Planning Agent")) {
        const isRevision = user.includes("PREVIOUS PLAN");
        return {
          text: JSON.stringify({
            objective: "Confirm database pool saturation and application transaction leaks.",
            strategy: isRevision
              ? "Focus deeply on DB lock contention per critic feedback."
              : "Run parallel DB and application investigations.",
            revisionReason: isRevision ? "Evaluator requested deeper lock verification." : null,
            tasks: isRevision
              ? [
                  {
                    taskKey: "t_db_rev",
                    assignedAgent: "database_investigation",
                    title: "Verify idle-in-transaction locks",
                    instructions: "Correlate pg_stat_activity guidance in KB-1 with timeout window.",
                    dependsOn: [],
                  },
                ]
              : [
                  {
                    taskKey: "t_db",
                    assignedAgent: "database_investigation",
                    title: "Check PostgreSQL pool exhaustion",
                    instructions: "Inspect pg pool saturation signals and KB-1 guidance.",
                    dependsOn: [],
                  },
                  {
                    taskKey: "t_app",
                    assignedAgent: "application_investigation",
                    title: "Check checkout API transaction lifecycle",
                    instructions: "Review checkout API timeout patterns for leaked clients.",
                    dependsOn: [],
                  },
                ],
          }),
          inputTokens: 220,
          outputTokens: 110,
          latencyMs: 40,
          provider: "gemini",
          model: "gemini-2.5-flash",
          estimatedCostUsd: 0.000066,
        };
      }

      if (sys.includes("Database Investigation Agent")) {
        return {
          text: JSON.stringify({
            hypothesis: "Idle-in-transaction queries exhausted the PostgreSQL connection pool.",
            findings: ["Log confirms pg pool exhausted after 10000ms", "Matches KB-1 mitigation criteria"],
            supportingCitations: ["KB-1", "attachment"],
            confidence: 0.9,
            recommendedChecks: ["Query pg_stat_activity for idle in transaction > 5m"],
          }),
          inputTokens: 180,
          outputTokens: 90,
          latencyMs: 45,
          provider: "gemini",
          model: "gemini-2.5-flash",
          estimatedCostUsd: 0.000054,
        };
      }

      if (sys.includes("Application Investigation Agent")) {
        if (options.failApplicationSpecialist) {
          throw new LLMTimeoutError("application specialist timed out");
        }
        return {
          text: JSON.stringify({
            hypothesis: "Checkout API handler leaks DB client on upstream retry timeout.",
            findings: ["504 timeouts align with 10000ms pool wait timeout"],
            supportingCitations: ["ticket", "attachment"],
            confidence: 0.82,
            recommendedChecks: ["Audit try/finally client.release() in /v2/orders"],
          }),
          inputTokens: 170,
          outputTokens: 85,
          latencyMs: 42,
          provider: "gemini",
          model: "gemini-2.5-flash",
          estimatedCostUsd: 0.000051,
        };
      }

      if (sys.includes("Root-Cause Diagnosis Agent")) {
        return {
          text: JSON.stringify({
            rootCause: "PostgreSQL connection pool exhaustion caused by leaked idle-in-transaction checkout queries.",
            confidence: 0.91,
            impactAssessment: "High customer impact on checkout endpoints with 10-15s latency and 504 errors.",
            supportingEvidence: ["attachment: pg pool exhausted after 10000ms", "KB-1: Production API Latency Runbook"],
            alternativeHypotheses: ["Upstream payment provider slow response holding transactions open"],
            recommendedActions: [
              "Inspect pg_stat_activity and terminate idle-in-transaction sessions > 5m (KB-1)",
              "Audit client.release() paths in checkout API",
            ],
            reasoning: "Both database and application findings converge with KB-1.",
          }),
          inputTokens: 260,
          outputTokens: 140,
          latencyMs: 60,
          provider: "gemini",
          model: "gemini-2.5-flash",
          estimatedCostUsd: 0.000082,
        };
      }

      // Evaluator / Critic
      const verdict = options.criticVerdicts[criticCount] ?? options.criticVerdicts.at(-1) ?? "approved";
      criticCount += 1;
      return {
        text: JSON.stringify({
          verdict,
          confidence: verdict === "approved" ? 0.9 : 0.62,
          evidenceSufficiency: verdict === "approved" ? 0.88 : 0.55,
          issues: verdict === "approved" ? [] : ["Need explicit verification of idle-in-transaction lock duration"],
          missingChecks: verdict === "approved" ? [] : ["Check pg_stat_activity lock tree"],
          feedback:
            verdict === "approved"
              ? "Diagnosis is well-grounded in attachment logs and KB-1."
              : "Revise plan to validate database lock contention explicitly.",
        }),
        inputTokens: 190,
        outputTokens: 90,
        latencyMs: 35,
        provider: "gemini",
        model: "gemini-2.5-flash",
        estimatedCostUsd: 0.000055,
      };
    },
  };
}

describe("Phase 3 multi-agent LangGraph orchestration", () => {
  it("runs triage, RAG, planner, parallel specialists, diagnosis, and critic approval end-to-end", async () => {
    const result = await runMultiAgentInvestigation(
      {
        runId: "run-1",
        tenantId: "tenant-1",
        tenantSlug: "acme",
        ticketId: SNAPSHOT.incident.ticketId,
        correlationId: "corr-1",
      },
      {
        provider: createRoutedProvider({ criticVerdicts: ["approved"] }),
        fetchIncidentSnapshot: async () => SNAPSHOT,
        searchKnowledgeBase: async () => KB_CHUNKS,
      },
    );

    expect(result.status).toBe("completed");
    expect(result.plans).toHaveLength(1);
    expect(result.specialistFindings).toHaveLength(2);
    expect(result.specialistFindings.every((f) => f.status === "completed")).toBe(true);
    expect(result.diagnosis?.rootCause).toContain("PostgreSQL connection pool exhaustion");
    expect(result.evaluations).toHaveLength(1);
    expect(result.evaluations[0]?.verdict).toBe("approved");
    expect(result.steps.map((s) => s.nodeName)).toEqual([
      "fetch_incident_context",
      "triage_incident",
      "retrieve_knowledge",
      "plan_investigation",
      "specialist_database_investigation",
      "specialist_application_investigation",
      "synthesize_diagnosis",
      "evaluate_diagnosis",
      "finalize_investigation",
    ]);
  });

  it("executes a bounded self-correction loop when Critic requests revision", async () => {
    const result = await runMultiAgentInvestigation(
      {
        runId: "run-2",
        tenantId: "tenant-1",
        tenantSlug: "acme",
        ticketId: SNAPSHOT.incident.ticketId,
        correlationId: "corr-2",
        budget: { maxRevisions: 1 },
      },
      {
        provider: createRoutedProvider({ criticVerdicts: ["revise", "approved"] }),
        fetchIncidentSnapshot: async () => SNAPSHOT,
        searchKnowledgeBase: async () => KB_CHUNKS,
      },
    );

    expect(result.status).toBe("completed");
    expect(result.plans).toHaveLength(2);
    expect(result.plans[1]?.version).toBe(2);
    expect(result.plans[1]?.revisionReason).toContain("lock verification");
    expect(result.evaluations.map((e) => e.verdict)).toEqual(["revise", "approved"]);
    expect(result.budget.revisionsUsed).toBe(1);
  });

  it("recovers cleanly when one parallel specialist fails while another succeeds", async () => {
    const result = await runMultiAgentInvestigation(
      {
        runId: "run-3",
        tenantId: "tenant-1",
        tenantSlug: "acme",
        ticketId: SNAPSHOT.incident.ticketId,
        correlationId: "corr-3",
      },
      {
        provider: createRoutedProvider({
          criticVerdicts: ["approved"],
          failApplicationSpecialist: true,
        }),
        fetchIncidentSnapshot: async () => SNAPSHOT,
        searchKnowledgeBase: async () => KB_CHUNKS,
      },
    );

    expect(result.status).toBe("completed");
    expect(result.specialistFindings.find((f) => f.agentKey === "database_investigation")?.status).toBe("completed");
    expect(result.specialistFindings.find((f) => f.agentKey === "application_investigation")?.status).toBe("failed");
    expect(result.diagnosis).not.toBeNull();
  });

  it("terminates safely at maxRevisions even if Critic repeatedly requests revision", async () => {
    const result = await runMultiAgentInvestigation(
      {
        runId: "run-4",
        tenantId: "tenant-1",
        tenantSlug: "acme",
        ticketId: SNAPSHOT.incident.ticketId,
        correlationId: "corr-4",
        budget: { maxRevisions: 1 },
      },
      {
        provider: createRoutedProvider({ criticVerdicts: ["revise", "revise", "revise"] }),
        fetchIncidentSnapshot: async () => SNAPSHOT,
        searchKnowledgeBase: async () => KB_CHUNKS,
      },
    );

    expect(result.status).toBe("completed");
    expect(result.plans).toHaveLength(2);
    expect(result.evaluations).toHaveLength(2);
    expect(result.budget.revisionsUsed).toBe(1);
  });
});

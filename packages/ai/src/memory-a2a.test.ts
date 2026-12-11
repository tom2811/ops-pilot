import { describe, expect, it } from "vitest";
import {
  A2AAuthorizationError,
  A2ABus,
  verifyA2AMessage,
} from "./a2a/protocol.js";
import { runMultiAgentInvestigation } from "./graph/investigationGraph.js";
import type { LLMCompletionRequest, LLMCompletionResponse, LLMProvider } from "./llm/provider.js";
import type { IncidentSnapshot, MemoryRecord } from "./schemas.js";

const TENANT_ID = "00000000-0000-4000-8000-000000000001";
const RUN_ID = "00000000-0000-4000-8000-000000000201";
const TICKET_ID = "00000000-0000-4000-8000-000000000301";
const SECRET = "test-a2a-signing-secret-2026";

const sampleSnapshot: IncidentSnapshot = {
  incident: {
    ticketId: TICKET_ID,
    ticketNumber: "ACM-99",
    subject: "Production checkout API 504 timeouts and 12s latency",
    description: "Checkout requests stall for 12 seconds under peak load.",
    statusKey: "in_progress",
    statusStage: "in_progress",
    categoryKey: "software",
    categoryName: "Software",
    priorityKey: "p1",
    priorityName: "Critical",
    teamName: "IT Operations",
    customFields: { site: "HQ" },
    comments: [],
    attachments: [],
    createdAt: "2026-11-10T10:00:00Z",
  },
  taxonomy: {
    categories: [{ key: "software", name: "Software" }],
    priorities: [{ key: "p1", name: "Critical", rank: 1 }],
    teams: [{ key: "it-ops", name: "IT Operations" }],
  },
};

const sampleMemories: MemoryRecord[] = [
  {
    id: "00000000-0000-4000-8000-000000000501",
    layer: "semantic",
    memoryKey: "seed:checkout-pgbouncer",
    title: "Checkout API PgBouncer Topology",
    summary: "checkout-api uses PgBouncer transaction pooling with default_pool_size=25.",
    content: { service: "checkout-api" },
    tags: ["postgres", "pgbouncer"],
    confidence: 0.95,
    sourceAgent: "semantic_curated",
  },
  {
    id: "00000000-0000-4000-8000-000000000502",
    layer: "episodic",
    memoryKey: "seed:past-leak",
    title: "Prior Transaction Leak Incident",
    summary: "Webhook inside DB transaction caused idle-in-transaction pool starvation.",
    content: { rootCause: "Leaked transaction around HTTP call" },
    tags: ["latency", "postgres"],
    confidence: 0.91,
    sourceAgent: "diagnosis",
  },
];

function scriptedProvider(responses: string[]): LLMProvider {
  let idx = 0;
  return {
    providerName: "stub",
    model: "stub-v1",
    async complete(_req: LLMCompletionRequest): Promise<LLMCompletionResponse> {
      const text = responses[idx] ?? responses[responses.length - 1] ?? "{}";
      idx += 1;
      return {
        text,
        provider: "stub",
        model: "stub-v1",
        inputTokens: 120,
        outputTokens: 80,
        latencyMs: 5,
        estimatedCostUsd: 0,
      };
    },
  };
}

describe("A2A protocol security & idempotency", () => {
  it("enforces agent authorization policy and rejects lateral unauthorized delegation", () => {
    const bus = new A2ABus({
      tenantId: TENANT_ID,
      runId: RUN_ID,
      correlationId: "corr-auth-1",
      secret: SECRET,
    });

    expect(() =>
      bus.dispatchTask({
        idempotencyKey: "k-unauth",
        taskType: "infrastructure_investigation",
        senderAgent: "database_investigation",
        recipientAgent: "infrastructure_investigation",
        payload: { instructions: "lateral jump" },
      }),
    ).toThrow(A2AAuthorizationError);
  });

  it("signs A2A envelopes with HMAC-SHA256 and detects payload tampering", () => {
    const bus = new A2ABus({
      tenantId: TENANT_ID,
      runId: RUN_ID,
      correlationId: "corr-sign-1",
      secret: SECRET,
    });

    const { requestMessage } = bus.dispatchTask({
      idempotencyKey: "k-sign-1",
      taskType: "database_investigation",
      senderAgent: "planning",
      recipientAgent: "database_investigation",
      payload: { taskKey: "t1" },
    });

    expect(requestMessage).not.toBeNull();
    expect(verifyA2AMessage(requestMessage!, SECRET)).toBe(true);
    expect(
      verifyA2AMessage(
        { ...requestMessage!, payload: { taskKey: "tampered" } },
        SECRET,
      ),
    ).toBe(false);
    expect(verifyA2AMessage(requestMessage!, "wrong-secret")).toBe(false);
  });

  it("deduplicates duplicate task delivery via idempotencyKey", () => {
    const bus = new A2ABus({
      tenantId: TENANT_ID,
      runId: RUN_ID,
      correlationId: "corr-idem-1",
      secret: SECRET,
    });

    const first = bus.dispatchTask({
      idempotencyKey: "k-dup-1",
      taskType: "database_investigation",
      senderAgent: "planning",
      recipientAgent: "database_investigation",
      payload: { taskKey: "t1" },
    });
    const second = bus.dispatchTask({
      idempotencyKey: "k-dup-1",
      taskType: "database_investigation",
      senderAgent: "planning",
      recipientAgent: "database_investigation",
      payload: { taskKey: "t1" },
    });

    expect(first.duplicate).toBe(false);
    expect(second.duplicate).toBe(true);
    expect(second.task.id).toBe(first.task.id);
    expect(bus.snapshot().tasks).toHaveLength(1);
    expect(bus.snapshot().messages).toHaveLength(1);
  });
});

describe("Memory layers and A2A integration in investigation graph", () => {
  it("recalls episodic/semantic memories, records signed A2A traffic, and builds working + episodic memory", async () => {
    const provider = scriptedProvider([
      // 1. Triage
      JSON.stringify({
        categoryKey: "software",
        severity: "critical",
        prioritySuggestion: "p1",
        confidence: 0.92,
        summary: "Checkout API 504 timeouts with 12s latency.",
        affectedComponents: ["checkout-api", "postgres"],
        symptoms: ["12s latency", "504 timeout"],
        missingInformation: [],
        recommendedNextAgents: ["database_investigation"],
        reasoning: "Matches pool exhaustion pattern.",
      }),
      // 2. Planner
      JSON.stringify({
        objective: "Confirm PgBouncer pool exhaustion",
        strategy: "Inspect database connection saturation using semantic and episodic memory.",
        revisionReason: null,
        tasks: [
          {
            taskKey: "t1",
            assignedAgent: "database_investigation",
            title: "Verify PgBouncer saturation",
            instructions: "Check connection pool limits and idle-in-transaction patterns.",
            dependsOn: [],
          },
        ],
      }),
      // 3. Database specialist
      JSON.stringify({
        hypothesis: "PgBouncer pool of 25 connections exhausted by idle-in-transaction sessions.",
        findings: ["Matches prior transaction leak episodic memory."],
        supportingCitations: [],
        confidence: 0.9,
        recommendedChecks: ["Query pg_stat_activity for idle in transaction"],
      }),
      // 4. Diagnosis
      JSON.stringify({
        rootCause: "PgBouncer connection pool exhaustion caused by leaked idle-in-transaction sessions.",
        confidence: 0.91,
        impactAssessment: "Checkout requests timing out for active shoppers.",
        supportingEvidence: ["Recalled semantic PgBouncer topology", "Database specialist hypothesis"],
        alternativeHypotheses: [],
        recommendedActions: ["Terminate idle-in-transaction sessions older than 5m"],
        reasoning: "Consistent with semantic topology and prior episodic incident.",
      }),
      // 5. Evaluator
      JSON.stringify({
        verdict: "approved",
        confidence: 0.92,
        evidenceSufficiency: 0.89,
        issues: [],
        missingChecks: [],
        feedback: "Well grounded in recalled memory and specialist analysis.",
      }),
    ]);

    const result = await runMultiAgentInvestigation(
      {
        runId: RUN_ID,
        tenantId: TENANT_ID,
        tenantSlug: "acme",
        ticketId: TICKET_ID,
        correlationId: "corr-mem-1",
      },
      {
        provider,
        fetchIncidentSnapshot: async () => sampleSnapshot,
        searchKnowledgeBase: async () => [],
        recallMemories: async () => sampleMemories,
        a2aSecret: SECRET,
      },
    );

    expect(result.status).toBe("completed");
    expect(result.retrievedMemories).toHaveLength(2);
    expect(result.workingMemory).not.toBeNull();
    expect(result.workingMemory?.planVersion).toBe(1);
    expect(result.workingMemory?.completedTasks).toEqual(["t1:database_investigation"]);
    expect(result.episodicWriteback).not.toBeNull();
    expect(result.episodicWriteback?.memoryKey).toBe(`episodic:run:${RUN_ID}`);
    expect(result.episodicWriteback?.content.rootCause).toContain("PgBouncer");

    expect(result.a2aTasks).toHaveLength(1);
    expect(result.a2aTasks[0]?.status).toBe("completed");
    // task_request + task_result + evaluation_feedback = 3 signed messages
    expect(result.a2aMessages).toHaveLength(3);
    for (const msg of result.a2aMessages) {
      expect(verifyA2AMessage(msg, SECRET)).toBe(true);
    }
  });
});

import { describe, expect, it } from "vitest";
import { parseResolutionOutput } from "./agents/resolution.js";
import { runMultiAgentInvestigation } from "./graph/investigationGraph.js";
import type { LLMCompletionRequest, LLMCompletionResponse, LLMProvider } from "./llm/provider.js";
import { createModelRouter } from "./llm/router.js";
import type { IncidentSnapshot, TenantTaxonomy } from "./schemas.js";

const TAXONOMY: TenantTaxonomy = {
  categories: [{ key: "software", name: "Software" }],
  priorities: [
    { key: "p1", name: "Critical", rank: 1 },
    { key: "p2", name: "High", rank: 2 },
  ],
  teams: [
    { key: "it-ops", name: "IT Operations" },
    { key: "network", name: "Network Ops" },
  ],
};

const SNAPSHOT: IncidentSnapshot = {
  incident: {
    ticketId: "00000000-0000-4000-8000-000000000401",
    ticketNumber: "ACM-42",
    subject: "Production checkout API 504 timeouts",
    description: "Requests take 12 seconds and fail with pg pool exhausted.",
    statusKey: "in_progress",
    statusStage: "in_progress",
    categoryKey: "software",
    categoryName: "Software",
    priorityKey: "p2",
    priorityName: "High",
    teamName: "IT Operations",
    customFields: { site: "HQ" },
    comments: [],
    attachments: [],
    createdAt: "2026-11-11T09:00:00Z",
  },
  taxonomy: TAXONOMY,
};

function stubProvider(name: string, model: string, handler: (sys: string) => string): LLMProvider {
  return {
    providerName: name,
    model,
    async complete(req: LLMCompletionRequest): Promise<LLMCompletionResponse> {
      return {
        text: handler(req.messages[0]?.content ?? ""),
        provider: name,
        model,
        inputTokens: 100,
        outputTokens: 70,
        latencyMs: 8,
        estimatedCostUsd: 0.0001,
      };
    },
  };
}

describe("Resolution Agent allowlist & Model Router", () => {
  it("blocks disallowed actions like shell commands and invalid taxonomy targets", () => {
    const raw = JSON.stringify({
      summary: "Escalate ticket and post diagnostic summary.",
      actions: [
        {
          actionType: "execute_shell_command",
          title: "Restart Postgres via SSH",
          rationale: "Unsafe arbitrary command",
          riskLevel: "high",
          payload: { cmd: "sudo systemctl restart postgresql" },
          supportingEvidence: [],
        },
        {
          actionType: "update_ticket_priority",
          title: "Invalid priority",
          rationale: "Should be rejected because p99 does not exist",
          riskLevel: "medium",
          payload: { priorityKey: "p99" },
          supportingEvidence: [],
        },
        {
          actionType: "post_internal_note",
          title: "Add diagnostic summary",
          rationale: "Share verified root cause with on-call DBA",
          riskLevel: "low",
          payload: { body: "Confirmed PgBouncer pool saturation from idle-in-transaction locks." },
          supportingEvidence: ["KB-1"],
        },
        {
          actionType: "update_ticket_priority",
          title: "Escalate to P1 Critical",
          rationale: "Customer-facing checkout timeouts require P1 SLA",
          riskLevel: "medium",
          payload: { priorityKey: "p1" },
          supportingEvidence: ["504 timeouts"],
        },
      ],
    });

    const { proposal, rejectedActions } = parseResolutionOutput(raw, TAXONOMY);
    expect(proposal.actions).toHaveLength(2);
    expect(proposal.actions.map((a) => a.actionType)).toEqual([
      "post_internal_note",
      "update_ticket_priority",
    ]);
    expect(rejectedActions).toHaveLength(2);
    expect(rejectedActions[0]).toContain("execute_shell_command");
  });

  it("routes agents to configured providers (ollama + vllm) and pauses run in awaiting_approval", async () => {
    const fastOllama = stubProvider("ollama", "qwen2.5:7b", (sys) => {
      if (sys.includes("Incident Triage Agent")) {
        return JSON.stringify({
          categoryKey: "software",
          severity: "critical",
          prioritySuggestion: "p1",
          confidence: 0.9,
          summary: "Checkout API 504 timeouts.",
          affectedComponents: ["checkout-api"],
          symptoms: ["504 timeout"],
          missingInformation: [],
          recommendedNextAgents: ["database_investigation"],
          reasoning: "Pool exhaustion.",
        });
      }
      if (sys.includes("Planning Agent")) {
        return JSON.stringify({
          objective: "Verify pool exhaustion",
          strategy: "Inspect database pool limits",
          revisionReason: null,
          tasks: [
            {
              taskKey: "t1",
              assignedAgent: "database_investigation",
              title: "Inspect DB pool",
              instructions: "Check pg_stat_activity",
              dependsOn: [],
            },
          ],
        });
      }
      return JSON.stringify({
        hypothesis: "PgBouncer connection saturation.",
        findings: ["Pool size 25 exhausted."],
        supportingCitations: [],
        confidence: 0.89,
        recommendedChecks: ["Terminate idle transactions"],
      });
    });

    const reasoningVllm = stubProvider("vllm", "meta-llama/Llama-3.3-70B-Instruct", (sys) => {
      if (sys.includes("Root-Cause Diagnosis Agent")) {
        return JSON.stringify({
          rootCause: "PostgreSQL connection pool exhaustion on checkout-api.",
          confidence: 0.92,
          impactAssessment: "Checkout timeouts affecting live customers.",
          supportingEvidence: ["Database specialist finding"],
          alternativeHypotheses: [],
          recommendedActions: ["Escalate to P1", "Post internal note for DBA"],
          reasoning: "Confirmed saturation.",
        });
      }
      if (sys.includes("Evaluation / Critic Agent")) {
        return JSON.stringify({
          verdict: "approved",
          confidence: 0.91,
          evidenceSufficiency: 0.88,
          issues: [],
          missingChecks: [],
          feedback: "Approved.",
        });
      }
      return JSON.stringify({
        summary: "Propose internal DBA handoff note and P1 escalation.",
        actions: [
          {
            actionType: "post_internal_note",
            title: "Post AI diagnosis note",
            rationale: "Give DBA full context before terminating locks.",
            riskLevel: "low",
            payload: { body: "AI Diagnosis: PgBouncer pool exhausted by idle-in-transaction locks." },
            supportingEvidence: ["Database specialist finding"],
          },
        ],
      });
    });

    const router = createModelRouter({
      defaultProvider: fastOllama,
      routes: {
        diagnosis: reasoningVllm,
        evaluator: reasoningVllm,
        resolution: reasoningVllm,
      },
    });

    const result = await runMultiAgentInvestigation(
      {
        runId: "run-res-1",
        tenantId: "tenant-1",
        tenantSlug: "acme",
        ticketId: SNAPSHOT.incident.ticketId,
        correlationId: "corr-res-1",
        enableResolution: true,
      },
      {
        provider: fastOllama,
        providerRouter: router,
        fetchIncidentSnapshot: async () => SNAPSHOT,
      },
    );

    expect(result.status).toBe("awaiting_approval");
    expect(result.resolutionProposal?.actions).toHaveLength(1);
    expect(result.resolutionProposal?.actions[0]?.actionType).toBe("post_internal_note");
    expect(result.modelUsages.some((u) => u.provider === "ollama")).toBe(true);
    expect(result.modelUsages.some((u) => u.provider === "vllm" && u.agentKey === "resolution")).toBe(
      true,
    );
    expect(result.a2aTasks.some((t) => t.recipientAgent === "resolution")).toBe(true);
  });

  it("respects disabledAgents from Agent Registry and emits live onNodeProgress events", async () => {
    const visitedNodes: string[] = [];
    const provider = stubProvider("ollama", "qwen2.5:7b", (sys) => {
      if (sys.includes("Incident Triage Agent")) {
        return JSON.stringify({
          categoryKey: "software",
          severity: "high",
          prioritySuggestion: "p2",
          confidence: 0.85,
          summary: "Checkout timeout.",
          affectedComponents: ["checkout-api"],
          symptoms: ["504"],
          missingInformation: [],
          recommendedNextAgents: ["database_investigation"],
          reasoning: "Timeout.",
        });
      }
      if (sys.includes("Planning Agent")) {
        return JSON.stringify({
          objective: "Check DB",
          strategy: "Inspect pool",
          revisionReason: null,
          tasks: [
            {
              taskKey: "t1",
              assignedAgent: "database_investigation",
              title: "DB check",
              instructions: "Inspect pool",
              dependsOn: [],
            },
          ],
        });
      }
      return JSON.stringify({
        rootCause: "Pool exhaustion.",
        confidence: 0.85,
        impactAssessment: "Checkout stalled.",
        supportingEvidence: ["ticket"],
        alternativeHypotheses: [],
        recommendedActions: ["Check pool"],
        reasoning: "Consistent.",
      });
    });

    const result = await runMultiAgentInvestigation(
      {
        runId: "run-disabled-1",
        tenantId: "tenant-1",
        tenantSlug: "acme",
        ticketId: SNAPSHOT.incident.ticketId,
        correlationId: "corr-disabled-1",
        enableResolution: true,
        disabledAgents: ["database_investigation", "evaluator", "resolution"],
      },
      {
        provider,
        fetchIncidentSnapshot: async () => SNAPSHOT,
        onNodeProgress: (node) => {
          visitedNodes.push(node);
        },
      },
    );

    expect(result.status).toBe("completed");
    expect(result.resolutionProposal).toBeNull();
    expect(result.evaluations).toHaveLength(0);
    expect(result.steps.some((s) => s.agentKey === "database_investigation" && s.status === "skipped")).toBe(
      true,
    );
    expect(result.steps.some((s) => s.agentKey === "evaluator" && s.status === "skipped")).toBe(true);
    expect(result.steps.some((s) => s.agentKey === "resolution" && s.status === "skipped")).toBe(true);
    expect(visitedNodes).toContain("triage_incident");
    expect(visitedNodes).toContain("finalize_investigation");
  });
});

import type { FastifyInstance } from "fastify";
import { z } from "zod";
import type { EmbeddingProvider, LLMProvider } from "@opspilot/ai";
import { requireAuth, requirePermission, requireTenant } from "../auth.js";
import { withTenant } from "../db.js";
import { forbidden } from "../errors.js";
import {
  getAiRunDetail,
  listTicketAiRuns,
  startTicketInvestigation,
  submitAiRunFeedback,
} from "../domain/ai.js";
import {
  getTenantAiSettingsView,
  resolveTenantAiRuntime,
  testTenantAiConnection,
  upsertTenantAiSettings,
} from "../domain/aiSettings.js";
import {
  getAiDashboardMetrics,
  listAgentDefinitions,
  updateAgentDefinition,
} from "../domain/aiObservability.js";
import { decideApproval, listApprovals } from "../domain/approvals.js";
import {
  createCuratedMemory,
  deleteTenantMemory,
  listTenantMemories,
} from "../domain/memory.js";

const ticketParams = z.object({ tenantSlug: z.string().min(1), ticketId: z.string().uuid() });
const runParams = z.object({ tenantSlug: z.string().min(1), runId: z.string().uuid() });
const memoryParams = z.object({ tenantSlug: z.string().min(1), memoryId: z.string().uuid() });
const approvalParams = z.object({ tenantSlug: z.string().min(1), approvalId: z.string().uuid() });
const agentParams = z.object({ tenantSlug: z.string().min(1), agentKey: z.string().min(1).max(80) });
const listApprovalsQuery = z.object({
  status: z.enum(["pending", "approved", "rejected", "executed", "failed"]).optional(),
  ticketId: z.string().uuid().optional(),
  runId: z.string().uuid().optional(),
  limit: z.coerce.number().int().min(1).max(100).optional(),
});
const approvalDecisionBody = z.object({
  decision: z.enum(["approve", "reject"]),
  note: z.string().max(500).optional(),
});
const dashboardQuery = z.object({
  days: z.coerce.number().int().min(1).max(365).optional(),
});
const updateAgentBody = z.object({
  isActive: z.boolean().optional(),
  modelConfig: z.record(z.unknown()).optional(),
  limits: z.record(z.unknown()).optional(),
});
const listMemoriesQuery = z.object({
  layer: z.enum(["working", "episodic", "semantic"]).optional(),
  q: z.string().max(200).optional(),
  limit: z.coerce.number().int().min(1).max(100).optional(),
});
const createMemoryBody = z.object({
  layer: z.enum(["semantic", "episodic"]).default("semantic"),
  title: z.string().trim().min(1).max(240),
  summary: z.string().trim().min(1).max(2000),
  content: z.record(z.unknown()).optional(),
  tags: z.array(z.string().trim().min(1).max(60)).max(12).optional(),
  confidence: z.number().min(0).max(1).optional(),
});
const startBody = z
  .object({
    idempotencyKey: z.string().trim().min(1).max(200).optional(),
    mode: z.enum(["full", "triage"]).optional(),
  })
  .optional();
const runFeedbackBody = z.object({
  feedback: z.enum(["helpful", "inaccurate"]),
  note: z.string().max(500).optional(),
});
const aiProviderEnum = z.enum(["gemini", "ollama", "groq", "vllm", "openai", "openrouter"]);
const updateSettingsBody = z.object({
  aiEnabled: z.boolean(),
  provider: aiProviderEnum,
  model: z.string().trim().min(1).max(120),
  baseUrl: z.string().trim().max(400).nullable().optional(),
  embeddingModel: z.string().trim().max(120).nullable().optional(),
  apiKey: z.string().max(400).optional(),
  clearApiKey: z.boolean().optional(),
  defaultMode: z.enum(["triage", "full"]).default("triage"),
  autoTriageOnCreate: z.boolean().default(false),
  maxRunsPerHour: z.coerce.number().int().min(1).max(500).default(10),
  dailyTokenCap: z.coerce.number().int().min(1000).max(50_000_000).default(250_000),
});
const testSettingsBody = z.object({
  provider: aiProviderEnum,
  model: z.string().trim().min(1).max(120),
  baseUrl: z.string().trim().max(400).nullable().optional(),
  apiKey: z.string().max(400).optional(),
});

function context(req: {
  authUser?: { id: string };
  tenant?: { id: string; slug: string; role: "tenant_admin" | "agent" | "employee" };
}): { userId: string; tenantId: string; tenantSlug: string; role: "tenant_admin" | "agent" | "employee" } {
  if (!req.authUser || !req.tenant) throw new Error("Missing auth context");
  return {
    userId: req.authUser.id,
    tenantId: req.tenant.id,
    tenantSlug: req.tenant.slug,
    role: req.tenant.role,
  };
}

export async function aiRoutes(
  app: FastifyInstance,
  options: { aiProvider?: LLMProvider; embeddingProvider?: EmbeddingProvider } = {},
): Promise<void> {
  app.addHook("preHandler", requireAuth);
  app.addHook("preHandler", requireTenant);

  app.get("/t/:tenantSlug/ai/status", async (req) => {
    const { userId, tenantId, role } = context(req);
    if (role === "employee") forbidden("AI status requires agent or administrator role");
    return withTenant(tenantId, userId, async (client) => {
      const runtime = await resolveTenantAiRuntime(client, tenantId, options);
      return {
        enabled: runtime.enabled,
        source: runtime.source,
        provider: runtime.providerName,
        model: runtime.model,
        default_mode: runtime.defaultMode,
        auto_triage_on_create: runtime.autoTriageOnCreate,
        max_runs_per_hour: runtime.maxRunsPerHour,
        daily_token_cap: runtime.dailyTokenCap,
      };
    });
  });

  app.get(
    "/t/:tenantSlug/ai/settings",
    { preHandler: requirePermission("config.manage") },
    async (req) => {
      const { userId, tenantId } = context(req);
      return withTenant(tenantId, userId, (client) => getTenantAiSettingsView(client, tenantId));
    },
  );

  app.put(
    "/t/:tenantSlug/ai/settings",
    { preHandler: requirePermission("config.manage") },
    async (req) => {
      const { userId, tenantId, role } = context(req);
      const settings = updateSettingsBody.parse(req.body);
      return withTenant(tenantId, userId, (client) =>
        upsertTenantAiSettings(client, {
          tenantId,
          userId,
          role,
          correlationId: req.correlationId,
          settings,
        }),
      );
    },
  );

  app.post(
    "/t/:tenantSlug/ai/settings/test",
    { preHandler: requirePermission("config.manage") },
    async (req) => {
      const { userId, tenantId, role } = context(req);
      const body = testSettingsBody.parse(req.body);
      return withTenant(tenantId, userId, (client) =>
        testTenantAiConnection(client, {
          tenantId,
          role,
          provider: body.provider,
          model: body.model,
          baseUrl: body.baseUrl,
          apiKey: body.apiKey,
          providerOverride: options.aiProvider,
        }),
      );
    },
  );

  app.post("/t/:tenantSlug/tickets/:ticketId/ai/investigations", async (req, reply) => {
    const { userId, tenantId, tenantSlug, role } = context(req);
    const { ticketId } = ticketParams.parse(req.params);
    const body = startBody.parse(req.body);

    const { run, deduped } = await startTicketInvestigation({
      tenantId,
      tenantSlug,
      ticketId,
      userId,
      role,
      correlationId: req.correlationId,
      idempotencyKey: body?.idempotencyKey,
      mode: body?.mode,
      providerOverride: options.aiProvider,
      embeddingProviderOverride: options.embeddingProvider,
      onBackgroundError: (err) => {
        req.log.error({ err, ticketId, tenantId }, "ai investigation background failure");
      },
    });

    return reply.status(deduped ? 200 : 202).send({ run, deduped });
  });

  app.get("/t/:tenantSlug/tickets/:ticketId/ai/runs", async (req) => {
    const { userId, tenantId, role } = context(req);
    if (role === "employee") forbidden("AI investigations require agent or administrator role");
    const { ticketId } = ticketParams.parse(req.params);
    return withTenant(tenantId, userId, async (client) => {
      const items = await listTicketAiRuns(client, tenantId, ticketId);
      return { items };
    });
  });

  app.get("/t/:tenantSlug/ai/runs/:runId", async (req) => {
    const { userId, tenantId, role } = context(req);
    if (role === "employee") forbidden("AI investigations require agent or administrator role");
    const { runId } = runParams.parse(req.params);
    return withTenant(tenantId, userId, (client) => getAiRunDetail(client, tenantId, runId));
  });

  app.post("/t/:tenantSlug/ai/runs/:runId/feedback", async (req) => {
    const { userId, tenantId, role } = context(req);
    if (role === "employee") forbidden("AI feedback requires agent or administrator role");
    const { runId } = runParams.parse(req.params);
    const body = runFeedbackBody.parse(req.body);
    return withTenant(tenantId, userId, async (client) => {
      const runtime = await resolveTenantAiRuntime(client, tenantId, options);
      return submitAiRunFeedback(client, {
        tenantId,
        userId,
        role,
        runId,
        feedback: body.feedback,
        note: body.note,
        correlationId: req.correlationId,
        embeddingProvider: runtime.embeddingProvider,
      });
    });
  });

  app.get("/t/:tenantSlug/ai/memories", async (req) => {
    const { userId, tenantId, role } = context(req);
    if (role === "employee") forbidden("AI operational memory requires agent or administrator role");
    const query = listMemoriesQuery.parse(req.query);
    return withTenant(tenantId, userId, async (client) => {
      const items = await listTenantMemories(client, {
        tenantId,
        layer: query.layer,
        query: query.q,
        limit: query.limit,
      });
      return { items };
    });
  });

  app.post("/t/:tenantSlug/ai/memories", async (req, reply) => {
    const { userId, tenantId, role } = context(req);
    if (role === "employee") forbidden("AI operational memory requires agent or administrator role");
    const body = createMemoryBody.parse(req.body);
    const memory = await withTenant(tenantId, userId, async (client) => {
      const runtime = await resolveTenantAiRuntime(client, tenantId, options);
      return createCuratedMemory(client, {
        tenantId,
        userId,
        role,
        correlationId: req.correlationId,
        layer: body.layer,
        title: body.title,
        summary: body.summary,
        content: body.content,
        tags: body.tags,
        confidence: body.confidence,
        embeddingProvider: runtime.embeddingProvider,
      });
    });
    return reply.status(201).send({ memory });
  });

  app.delete("/t/:tenantSlug/ai/memories/:memoryId", async (req, reply) => {
    const { userId, tenantId, role } = context(req);
    const { memoryId } = memoryParams.parse(req.params);
    await withTenant(tenantId, userId, (client) =>
      deleteTenantMemory(client, {
        tenantId,
        userId,
        role,
        memoryId,
        correlationId: req.correlationId,
      }),
    );
    return reply.status(204).send();
  });

  app.get("/t/:tenantSlug/ai/approvals", async (req) => {
    const { userId, tenantId, role } = context(req);
    if (role === "employee") forbidden("AI approvals require agent or administrator role");
    const query = listApprovalsQuery.parse(req.query);
    return withTenant(tenantId, userId, async (client) => {
      const items = await listApprovals(client, {
        tenantId,
        status: query.status,
        ticketId: query.ticketId,
        runId: query.runId,
        limit: query.limit,
      });
      return { items };
    });
  });

  app.post("/t/:tenantSlug/ai/approvals/:approvalId/decision", async (req) => {
    const { userId, tenantId, role } = context(req);
    const { approvalId } = approvalParams.parse(req.params);
    const body = approvalDecisionBody.parse(req.body);
    const approval = await withTenant(tenantId, userId, (client) =>
      decideApproval(client, {
        tenantId,
        userId,
        role,
        approvalId,
        decision: body.decision,
        decisionNote: body.note,
        correlationId: req.correlationId,
      }),
    );
    return { approval };
  });

  app.get("/t/:tenantSlug/ai/dashboard", async (req) => {
    const { userId, tenantId, role } = context(req);
    if (role === "employee") forbidden("AI dashboard requires agent or administrator role");
    const query = dashboardQuery.parse(req.query);
    return withTenant(tenantId, userId, (client) =>
      getAiDashboardMetrics(client, tenantId, query.days ?? 30),
    );
  });

  app.get("/t/:tenantSlug/ai/agents", async (req) => {
    const { userId, tenantId, role } = context(req);
    if (role === "employee") forbidden("AI agent definitions require agent or administrator role");
    return withTenant(tenantId, userId, async (client) => {
      const items = await listAgentDefinitions(client, tenantId);
      return { items };
    });
  });

  app.patch("/t/:tenantSlug/ai/agents/:agentKey", async (req) => {
    const { userId, tenantId, role } = context(req);
    const { agentKey } = agentParams.parse(req.params);
    const body = updateAgentBody.parse(req.body);
    const agent = await withTenant(tenantId, userId, (client) =>
      updateAgentDefinition(client, {
        tenantId,
        userId,
        role,
        agentKey,
        isActive: body.isActive,
        modelConfig: body.modelConfig,
        limits: body.limits,
        correlationId: req.correlationId,
      }),
    );
    return { agent };
  });
}

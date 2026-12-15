import type { FastifyInstance } from "fastify";
import { z } from "zod";
import type { EmbeddingProvider, LLMProvider } from "@opspilot/ai";
import { requireAuth, requirePermission, requireTenant } from "../auth.js";
import { withTenant } from "../db.js";
import { forbidden } from "../errors.js";
import {
  executeTicketAssist,
  listTicketAssists,
  submitAssistFeedback,
} from "../domain/aiAssist.js";
import {
  getTenantAiSettingsView,
  resolveTenantAiRuntime,
  testTenantAiConnection,
  upsertTenantAiSettings,
} from "../domain/aiSettings.js";

const ticketParams = z.object({ tenantSlug: z.string().min(1), ticketId: z.string().uuid() });
const assistParams = z.object({ tenantSlug: z.string().min(1), assistId: z.string().uuid() });

const assistBody = z
  .object({
    idempotencyKey: z.string().trim().min(1).max(200).optional(),
  })
  .optional();

const assistFeedbackBody = z.object({
  feedback: z.enum(["helpful", "inaccurate"]),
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
  autoTriageOnCreate: z.boolean().default(false),
  maxRunsPerHour: z.coerce.number().int().min(1).max(500).default(20),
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

  app.post("/t/:tenantSlug/tickets/:ticketId/ai/assist", async (req) => {
    const { userId, tenantId, role } = context(req);
    const { ticketId } = ticketParams.parse(req.params);
    const body = assistBody.parse(req.body);

    return executeTicketAssist({
      tenantId,
      ticketId,
      userId,
      role,
      correlationId: req.correlationId,
      idempotencyKey: body?.idempotencyKey,
      triggerSource: "manual",
      providerOverride: options.aiProvider,
      embeddingProviderOverride: options.embeddingProvider,
    });
  });

  app.get("/t/:tenantSlug/tickets/:ticketId/ai/assists", async (req) => {
    const { userId, tenantId, role } = context(req);
    if (role === "employee") forbidden("AI Assist requires agent or administrator role");
    const { ticketId } = ticketParams.parse(req.params);
    return withTenant(tenantId, userId, async (client) => {
      const items = await listTicketAssists(client, tenantId, ticketId);
      return { items };
    });
  });

  app.post("/t/:tenantSlug/ai/assists/:assistId/feedback", async (req) => {
    const { userId, tenantId, role } = context(req);
    const { assistId } = assistParams.parse(req.params);
    const body = assistFeedbackBody.parse(req.body);
    const assist = await withTenant(tenantId, userId, (client) =>
      submitAssistFeedback(client, {
        tenantId,
        userId,
        role,
        assistId,
        feedback: body.feedback,
        correlationId: req.correlationId,
      }),
    );
    return { assist };
  });
}

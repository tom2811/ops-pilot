import type { FastifyInstance } from "fastify";
import { z } from "zod";
import type { EmbeddingProvider, LLMProvider } from "@opspilot/ai";
import { requireAuth, requireTenant } from "../auth.js";
import { withTenant } from "../db.js";
import { env } from "../env.js";
import { forbidden } from "../errors.js";
import {
  getAiRunDetail,
  listTicketAiRuns,
  resolveAiProvider,
  startTicketInvestigation,
} from "../domain/ai.js";

const ticketParams = z.object({ tenantSlug: z.string().min(1), ticketId: z.string().uuid() });
const runParams = z.object({ tenantSlug: z.string().min(1), runId: z.string().uuid() });
const startBody = z
  .object({
    idempotencyKey: z.string().trim().min(1).max(200).optional(),
    mode: z.enum(["full", "triage"]).optional(),
  })
  .optional();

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
    const { role } = context(req);
    if (role === "employee") forbidden("AI status requires agent or administrator role");
    const provider = resolveAiProvider(options.aiProvider);
    return {
      enabled: Boolean(provider),
      provider: provider?.providerName ?? env.LLM_PROVIDER,
      model: provider?.model ?? env.LLM_MODEL,
      max_runs_per_hour: env.AI_MAX_RUNS_PER_HOUR,
      daily_token_cap: env.AI_DAILY_TOKEN_CAP,
    };
  });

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
}

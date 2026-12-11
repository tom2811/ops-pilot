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
import { resolveEmbeddingProvider } from "../domain/knowledge.js";
import {
  createCuratedMemory,
  deleteTenantMemory,
  listTenantMemories,
} from "../domain/memory.js";

const ticketParams = z.object({ tenantSlug: z.string().min(1), ticketId: z.string().uuid() });
const runParams = z.object({ tenantSlug: z.string().min(1), runId: z.string().uuid() });
const memoryParams = z.object({ tenantSlug: z.string().min(1), memoryId: z.string().uuid() });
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
    const embeddingProvider = resolveEmbeddingProvider(options.embeddingProvider);
    const memory = await withTenant(tenantId, userId, (client) =>
      createCuratedMemory(client, {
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
        embeddingProvider,
      }),
    );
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
}

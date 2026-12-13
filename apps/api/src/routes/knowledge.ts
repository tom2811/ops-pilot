import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { documentSourceTypeSchema, type EmbeddingProvider } from "@opspilot/ai";
import { requireAuth, requirePermission, requireTenant } from "../auth.js";
import { withTenant } from "../db.js";
import { badRequest, forbidden } from "../errors.js";
import {
  deleteDocument,
  hybridSearchKnowledge,
  ingestDocument,
  listDocumentChunks,
  listDocuments,
  reindexMissingDocumentEmbeddings,
} from "../domain/knowledge.js";
import { resolveTenantAiRuntime } from "../domain/aiSettings.js";

const docParams = z.object({ tenantSlug: z.string().min(1), docId: z.string().uuid() });

const createDocSchema = z.object({
  title: z.string().trim().min(1).max(240),
  sourceType: documentSourceTypeSchema.default("runbook"),
  sourceRef: z.string().trim().min(1).max(200).optional(),
  content: z.string().trim().min(1).max(200_000),
  metadata: z.record(z.unknown()).default({}),
});

const searchSchema = z.object({
  query: z.string().trim().min(1).max(500),
  topK: z.coerce.number().int().min(1).max(12).default(5),
  sourceTypes: z.array(documentSourceTypeSchema).optional(),
});

function context(req: {
  authUser?: { id: string };
  tenant?: { id: string; role: "tenant_admin" | "agent" | "employee" };
}): { userId: string; tenantId: string; role: "tenant_admin" | "agent" | "employee" } {
  if (!req.authUser || !req.tenant) throw new Error("Missing auth context");
  return { userId: req.authUser.id, tenantId: req.tenant.id, role: req.tenant.role };
}

export async function knowledgeRoutes(
  app: FastifyInstance,
  options: { embeddingProvider?: EmbeddingProvider } = {},
): Promise<void> {
  app.addHook("preHandler", requireAuth);
  app.addHook("preHandler", requireTenant);

  app.get("/t/:tenantSlug/ai/documents", async (req) => {
    const { userId, tenantId, role } = context(req);
    if (role === "employee") forbidden("Knowledge base access requires agent or administrator role");
    return withTenant(tenantId, userId, async (client) => {
      const items = await listDocuments(client, tenantId);
      return { items };
    });
  });

  app.post(
    "/t/:tenantSlug/ai/documents",
    { preHandler: requirePermission("config.manage") },
    async (req, reply) => {
      const { userId, tenantId, role } = context(req);

      let parsed: z.infer<typeof createDocSchema>;
      if (req.isMultipart()) {
        const file = await req.file();
        if (!file) badRequest("Choose a Markdown or text file to upload");
        const buf = await file.toBuffer();
        const text = buf.toString("utf8").replace(/\u0000/g, "").trim();
        if (!text) badRequest("Uploaded file contains no readable UTF-8 text");
        const fields = file.fields as Record<string, { value?: string } | undefined>;
        parsed = createDocSchema.parse({
          title: fields.title?.value || file.filename.replace(/\.[^.]+$/, ""),
          sourceType: fields.sourceType?.value || "runbook",
          sourceRef: fields.sourceRef?.value || `file:${file.filename}`,
          content: text,
          metadata: { filename: file.filename, contentType: file.mimetype },
        });
      } else {
        parsed = createDocSchema.parse(req.body);
      }

      const result = await withTenant(tenantId, userId, async (client) => {
        const runtime = await resolveTenantAiRuntime(client, tenantId, {
          embeddingProvider: options.embeddingProvider,
        });
        return ingestDocument(client, {
          tenantId,
          userId,
          role,
          title: parsed.title,
          sourceType: parsed.sourceType,
          sourceRef: parsed.sourceRef,
          content: parsed.content,
          metadata: parsed.metadata,
          correlationId: req.correlationId,
          embeddingProvider: runtime.embeddingProvider,
        });
      });

      return reply.status(201).send(result);
    },
  );

  app.get("/t/:tenantSlug/ai/documents/:docId/chunks", async (req) => {
    const { userId, tenantId, role } = context(req);
    if (role === "employee") forbidden("Knowledge base access requires agent or administrator role");
    const { docId } = docParams.parse(req.params);
    return withTenant(tenantId, userId, async (client) => {
      const items = await listDocumentChunks(client, tenantId, docId);
      return { items };
    });
  });

  app.delete(
    "/t/:tenantSlug/ai/documents/:docId",
    { preHandler: requirePermission("config.manage") },
    async (req, reply) => {
      const { userId, tenantId, role } = context(req);
      const { docId } = docParams.parse(req.params);
      await withTenant(tenantId, userId, (client) =>
        deleteDocument(client, tenantId, userId, role, docId, req.correlationId),
      );
      return reply.status(204).send();
    },
  );

  app.post(
    "/t/:tenantSlug/ai/documents/reindex",
    { preHandler: requirePermission("config.manage") },
    async (req) => {
      const { userId, tenantId, role } = context(req);
      return withTenant(tenantId, userId, async (client) => {
        const runtime = await resolveTenantAiRuntime(client, tenantId, {
          embeddingProvider: options.embeddingProvider,
        });
        return reindexMissingDocumentEmbeddings(client, {
          tenantId,
          userId,
          role,
          correlationId: req.correlationId,
          embeddingProvider: runtime.embeddingProvider,
        });
      });
    },
  );

  app.post("/t/:tenantSlug/ai/search", async (req) => {
    const { userId, tenantId, role } = context(req);
    if (role === "employee") forbidden("Knowledge base search requires agent or administrator role");
    const input = searchSchema.parse(req.body);
    return withTenant(tenantId, userId, async (client) => {
      const runtime = await resolveTenantAiRuntime(client, tenantId, {
        embeddingProvider: options.embeddingProvider,
      });
      const items = await hybridSearchKnowledge(client, {
        tenantId,
        query: input.query,
        topK: input.topK,
        sourceTypes: input.sourceTypes,
        embeddingProvider: runtime.embeddingProvider,
      });
      return { items };
    });
  });
}

import { createHash } from "node:crypto";
import type pg from "pg";
import {
  chunkDocument,
  createEmbeddingProvider,
  defaultEmbeddingModel,
  formatPgVectorLiteral,
  fuseAndRerankCandidates,
  type DocumentSourceType,
  type EmbeddingProvider,
  type RawRetrievalCandidate,
  type RetrievedChunk,
} from "@opspilot/ai";
import type { Role } from "@opspilot/core";
import { writeAudit } from "../audit.js";
import { env } from "../env.js";
import { badRequest, notFound } from "../errors.js";

export type AiDocumentRow = {
  id: string;
  tenant_id: string;
  title: string;
  source_type: DocumentSourceType;
  source_ref: string | null;
  content_hash: string;
  version: number;
  status: "pending" | "indexed" | "failed";
  metadata: Record<string, unknown>;
  uploaded_by: string | null;
  error: string | null;
  created_at: Date;
  updated_at: Date;
  chunk_count?: number;
  embedded_chunk_count?: number;
};

export type AiDocumentChunkRow = {
  id: string;
  document_id: string;
  chunk_index: number;
  section_title: string | null;
  content: string;
  token_count: number;
  metadata: Record<string, unknown>;
  has_embedding: boolean;
  created_at: Date;
};

export function resolveEmbeddingProvider(override?: EmbeddingProvider): EmbeddingProvider | null {
  if (override) return override;
  if (!env.AI_ENABLED) return null;
  if (env.LLM_PROVIDER === "groq") return null;
  if (env.LLM_PROVIDER !== "ollama" && env.LLM_PROVIDER !== "vllm" && !env.LLM_API_KEY) {
    return null;
  }
  return createEmbeddingProvider({
    provider: env.LLM_PROVIDER,
    baseUrl: env.LLM_BASE_URL,
    apiKey: env.LLM_API_KEY,
    model: env.EMBEDDING_MODEL ?? defaultEmbeddingModel(env.LLM_PROVIDER),
    dimensions: 768,
  });
}

export async function ingestDocument(
  client: pg.PoolClient,
  input: {
    tenantId: string;
    userId: string | null;
    role: Role | "ai_agent";
    title: string;
    sourceType: DocumentSourceType;
    sourceRef?: string | null;
    content: string;
    metadata?: Record<string, unknown>;
    correlationId: string;
    embeddingProvider?: EmbeddingProvider | null;
  },
): Promise<{ document: AiDocumentRow; chunkCount: number; vectorIndexed: boolean }> {
  const trimmedTitle = input.title.trim();
  const trimmedContent = input.content.trim();
  if (!trimmedTitle) badRequest("Document title is required");
  if (!trimmedContent) badRequest("Document content is required");

  const chunks = chunkDocument(trimmedContent);
  if (chunks.length === 0) badRequest("Document produced no indexable text chunks");
  if (chunks.length > 200) badRequest("Document is too large (maximum 200 chunks per document)");

  const contentHash = createHash("sha256").update(trimmedContent).digest("hex");
  const sourceRef = input.sourceRef?.trim() || null;

  let docRow: AiDocumentRow;
  if (sourceRef) {
    const existing = await client.query<AiDocumentRow>(
      `select id, tenant_id, title, source_type, source_ref, content_hash, version, status,
              metadata, uploaded_by, error, created_at, updated_at
       from ai.ai_documents
       where tenant_id = $1 and source_ref = $2
       limit 1`,
      [input.tenantId, sourceRef],
    );
    const prev = existing.rows[0];
    if (prev && prev.content_hash === contentHash && prev.status === "indexed") {
      const countRes = await client.query<{ total: number; embedded: number }>(
        `select count(*)::int as total, count(embedding)::int as embedded
         from ai.ai_document_chunks where tenant_id = $1 and document_id = $2`,
        [input.tenantId, prev.id],
      );
      return {
        document: {
          ...prev,
          chunk_count: countRes.rows[0]?.total ?? 0,
          embedded_chunk_count: countRes.rows[0]?.embedded ?? 0,
        },
        chunkCount: countRes.rows[0]?.total ?? 0,
        vectorIndexed: (countRes.rows[0]?.embedded ?? 0) > 0,
      };
    }

    if (prev) {
      await client.query(
        `delete from ai.ai_document_chunks where tenant_id = $1 and document_id = $2`,
        [input.tenantId, prev.id],
      );
      const updated = await client.query<AiDocumentRow>(
        `update ai.ai_documents
         set title = $3,
             source_type = $4,
             content = $5,
             content_hash = $6,
             version = version + 1,
             status = 'pending',
             metadata = $7,
             uploaded_by = coalesce($8, uploaded_by),
             error = null,
             updated_at = now()
         where tenant_id = $1 and id = $2
         returning id, tenant_id, title, source_type, source_ref, content_hash, version, status,
                   metadata, uploaded_by, error, created_at, updated_at`,
        [
          input.tenantId,
          prev.id,
          trimmedTitle,
          input.sourceType,
          trimmedContent,
          contentHash,
          JSON.stringify(input.metadata ?? {}),
          input.userId,
        ],
      );
      docRow = updated.rows[0]!;
    } else {
      const inserted = await client.query<AiDocumentRow>(
        `insert into ai.ai_documents
          (tenant_id, title, source_type, source_ref, content, content_hash, version, status, metadata, uploaded_by)
         values ($1, $2, $3, $4, $5, $6, 1, 'pending', $7, $8)
         returning id, tenant_id, title, source_type, source_ref, content_hash, version, status,
                   metadata, uploaded_by, error, created_at, updated_at`,
        [
          input.tenantId,
          trimmedTitle,
          input.sourceType,
          sourceRef,
          trimmedContent,
          contentHash,
          JSON.stringify(input.metadata ?? {}),
          input.userId,
        ],
      );
      docRow = inserted.rows[0]!;
    }
  } else {
    const inserted = await client.query<AiDocumentRow>(
      `insert into ai.ai_documents
        (tenant_id, title, source_type, source_ref, content, content_hash, version, status, metadata, uploaded_by)
       values ($1, $2, $3, null, $4, $5, 1, 'pending', $6, $7)
       returning id, tenant_id, title, source_type, source_ref, content_hash, version, status,
                 metadata, uploaded_by, error, created_at, updated_at`,
      [
        input.tenantId,
        trimmedTitle,
        input.sourceType,
        trimmedContent,
        contentHash,
        JSON.stringify(input.metadata ?? {}),
        input.userId,
      ],
    );
    docRow = inserted.rows[0]!;
  }

  let vectors: number[][] | null = null;
  let vectorError: string | null = null;
  if (input.embeddingProvider) {
    try {
      const collected: number[][] = [];
      const batchSize = 16;
      for (let i = 0; i < chunks.length; i += batchSize) {
        const batch = chunks.slice(i, i + batchSize).map((c) =>
          c.sectionTitle ? `${c.sectionTitle}\n${c.content}` : c.content,
        );
        const batchVectors = await input.embeddingProvider.embed({ texts: batch });
        collected.push(...batchVectors);
      }
      vectors = collected;
    } catch (caught) {
      vectorError = caught instanceof Error ? caught.message : String(caught);
      vectors = null;
    }
  }

  let embeddedCount = 0;
  for (let i = 0; i < chunks.length; i += 1) {
    const chunk = chunks[i]!;
    const vec = vectors?.[i];
    const vecLiteral = vec ? formatPgVectorLiteral(vec, 768) : null;
    if (vecLiteral) embeddedCount += 1;

    await client.query(
      `insert into ai.ai_document_chunks
        (tenant_id, document_id, chunk_index, section_title, content, token_count, metadata, embedding)
       values ($1, $2, $3, $4, $5, $6, $7, $8::vector)`,
      [
        input.tenantId,
        docRow.id,
        chunk.chunkIndex,
        chunk.sectionTitle,
        chunk.content,
        chunk.tokenCount,
        JSON.stringify(input.metadata ?? {}),
        vecLiteral,
      ],
    );
  }

  const finalMetadata = {
    ...(input.metadata ?? {}),
    vectorIndexed: embeddedCount > 0,
    ...(vectorError ? { embeddingWarning: vectorError.slice(0, 300) } : {}),
  };

  const finalized = await client.query<AiDocumentRow>(
    `update ai.ai_documents
     set status = 'indexed', metadata = $3, updated_at = now()
     where tenant_id = $1 and id = $2
     returning id, tenant_id, title, source_type, source_ref, content_hash, version, status,
               metadata, uploaded_by, error, created_at, updated_at`,
    [input.tenantId, docRow.id, JSON.stringify(finalMetadata)],
  );

  await writeAudit(
    client,
    input.tenantId,
    { id: input.userId, role: input.role },
    "ai.document_ingested",
    "ai_document",
    docRow.id,
    null,
    {
      title: trimmedTitle,
      sourceType: input.sourceType,
      version: finalized.rows[0]!.version,
      chunkCount: chunks.length,
      embeddedCount,
    },
    input.correlationId,
  );

  return {
    document: {
      ...finalized.rows[0]!,
      chunk_count: chunks.length,
      embedded_chunk_count: embeddedCount,
    },
    chunkCount: chunks.length,
    vectorIndexed: embeddedCount > 0,
  };
}

export async function listDocuments(
  client: pg.PoolClient,
  tenantId: string,
): Promise<AiDocumentRow[]> {
  const result = await client.query<AiDocumentRow>(
    `select d.id, d.tenant_id, d.title, d.source_type, d.source_ref, d.content_hash,
            d.version, d.status, d.metadata, d.uploaded_by, d.error, d.created_at, d.updated_at,
            count(c.id)::int as chunk_count,
            count(c.embedding)::int as embedded_chunk_count
     from ai.ai_documents d
     left join ai.ai_document_chunks c
       on c.tenant_id = d.tenant_id and c.document_id = d.id
     where d.tenant_id = $1
     group by d.tenant_id, d.id
     order by d.updated_at desc`,
    [tenantId],
  );
  return result.rows;
}

export async function listDocumentChunks(
  client: pg.PoolClient,
  tenantId: string,
  documentId: string,
): Promise<AiDocumentChunkRow[]> {
  const exists = await client.query(
    "select 1 from ai.ai_documents where tenant_id = $1 and id = $2",
    [tenantId, documentId],
  );
  if (exists.rowCount === 0) notFound("Knowledge document not found");

  const result = await client.query<AiDocumentChunkRow>(
    `select id, document_id, chunk_index, section_title, content, token_count, metadata,
            (embedding is not null) as has_embedding, created_at
     from ai.ai_document_chunks
     where tenant_id = $1 and document_id = $2
     order by chunk_index asc`,
    [tenantId, documentId],
  );
  return result.rows;
}

export async function deleteDocument(
  client: pg.PoolClient,
  tenantId: string,
  userId: string,
  role: Role,
  documentId: string,
  correlationId: string,
): Promise<void> {
  const deleted = await client.query<{ id: string; title: string; source_type: string }>(
    `delete from ai.ai_documents
     where tenant_id = $1 and id = $2
     returning id, title, source_type`,
    [tenantId, documentId],
  );
  const row = deleted.rows[0];
  if (!row) notFound("Knowledge document not found");

  await writeAudit(
    client,
    tenantId,
    { id: userId, role },
    "ai.document_deleted",
    "ai_document",
    row.id,
    { title: row.title, sourceType: row.source_type },
    null,
    correlationId,
  );
}

type SearchSqlRow = {
  chunk_id: string;
  document_id: string;
  document_title: string;
  document_version: number;
  source_type: DocumentSourceType;
  section_title: string | null;
  content: string;
  metadata: Record<string, unknown>;
  score: number;
};

function mapRow(row: SearchSqlRow): RawRetrievalCandidate {
  return {
    chunkId: row.chunk_id,
    documentId: row.document_id,
    documentTitle: row.document_title,
    documentVersion: row.document_version,
    sourceType: row.source_type,
    sectionTitle: row.section_title,
    content: row.content,
    metadata: row.metadata ?? {},
    score: Number(row.score ?? 0),
  };
}

export async function hybridSearchKnowledge(
  client: pg.PoolClient,
  input: {
    tenantId: string;
    query: string;
    topK?: number;
    sourceTypes?: DocumentSourceType[];
    embeddingProvider?: EmbeddingProvider | null;
  },
): Promise<RetrievedChunk[]> {
  const trimmedQuery = input.query.trim();
  if (!trimmedQuery) return [];
  const topK = Math.min(12, Math.max(1, input.topK ?? 5));
  const candidateLimit = Math.max(12, topK * 3);
  const sourceTypes = input.sourceTypes && input.sourceTypes.length > 0 ? input.sourceTypes : null;

  const keywordPromise = client.query<SearchSqlRow>(
    `select c.id as chunk_id,
            d.id as document_id,
            d.title as document_title,
            d.version as document_version,
            d.source_type,
            c.section_title,
            c.content,
            c.metadata,
            (
              coalesce(ts_rank_cd(c.search_vector, websearch_to_tsquery('english', $2)), 0) * 1.5
              + coalesce(similarity(c.content, $2), 0)
              + coalesce(similarity(d.title, $2), 0) * 0.5
            )::float as score
     from ai.ai_document_chunks c
     join ai.ai_documents d on d.tenant_id = c.tenant_id and d.id = c.document_id
     where c.tenant_id = $1
       and d.status = 'indexed'
       and ($3::ai.document_source_type[] is null or d.source_type = any($3::ai.document_source_type[]))
       and (
         c.search_vector @@ websearch_to_tsquery('english', $2)
         or c.content ilike '%' || $2 || '%'
         or similarity(c.content, $2) > 0.08
         or similarity(d.title, $2) > 0.12
       )
     order by score desc
     limit $4`,
    [input.tenantId, trimmedQuery, sourceTypes, candidateLimit],
  );

  let semanticCandidates: RawRetrievalCandidate[] = [];
  if (input.embeddingProvider) {
    try {
      const [queryVector] = await input.embeddingProvider.embed({ texts: [trimmedQuery] });
      if (queryVector) {
        const vectorLiteral = formatPgVectorLiteral(queryVector, 768);
        const semanticRes = await client.query<SearchSqlRow>(
          `select c.id as chunk_id,
                  d.id as document_id,
                  d.title as document_title,
                  d.version as document_version,
                  d.source_type,
                  c.section_title,
                  c.content,
                  c.metadata,
                  (1 - (c.embedding <=> $2::vector))::float as score
           from ai.ai_document_chunks c
           join ai.ai_documents d on d.tenant_id = c.tenant_id and d.id = c.document_id
           where c.tenant_id = $1
             and d.status = 'indexed'
             and c.embedding is not null
             and ($3::ai.document_source_type[] is null or d.source_type = any($3::ai.document_source_type[]))
           order by c.embedding <=> $2::vector asc
           limit $4`,
          [input.tenantId, vectorLiteral, sourceTypes, candidateLimit],
        );
        semanticCandidates = semanticRes.rows.map(mapRow);
      }
    } catch {
      semanticCandidates = [];
    }
  }

  const keywordRes = await keywordPromise;
  const keywordCandidates = keywordRes.rows.map(mapRow);

  return fuseAndRerankCandidates({
    semantic: semanticCandidates,
    keyword: keywordCandidates,
    query: trimmedQuery,
    topK,
  });
}

export async function indexResolvedTicket(
  client: pg.PoolClient,
  input: {
    tenantId: string;
    ticketId: string;
    userId: string;
    role: Role;
    correlationId: string;
    embeddingProvider?: EmbeddingProvider | null;
  },
): Promise<void> {
  const [ticketRes, commentsRes, settingsRes] = await Promise.all([
    client.query<{
      id: string;
      number: string;
      subject: string;
      description: string;
      resolution_summary: string | null;
      category_name: string;
      priority_label: string;
    }>(
      `select t.id, t.number, t.subject, t.description, t.resolution_summary,
              c.name as category_name, p.label as priority_label
       from tickets t
       join categories c on c.tenant_id = t.tenant_id and c.id = t.category_id
       join priorities p on p.tenant_id = t.tenant_id and p.id = t.priority_id
       where t.tenant_id = $1 and t.id = $2`,
      [input.tenantId, input.ticketId],
    ),
    client.query<{ body: string }>(
      `select body from ticket_comments
       where tenant_id = $1 and ticket_id = $2 and visibility = 'public'
       order by created_at asc
       limit 8`,
      [input.tenantId, input.ticketId],
    ),
    client.query<{ ticket_prefix: string }>(
      `select ticket_prefix from tenant_settings where tenant_id = $1`,
      [input.tenantId],
    ),
  ]);

  const ticket = ticketRes.rows[0];
  if (!ticket) return;
  const prefix = settingsRes.rows[0]?.ticket_prefix ?? "OPS";
  const numberLabel = `${prefix}-${String(ticket.number).padStart(6, "0")}`;

  const sections = [
    `# Incident ${numberLabel}: ${ticket.subject}`,
    `Category: ${ticket.category_name} | Priority: ${ticket.priority_label}`,
    `## Reported Symptoms\n\n${ticket.description}`,
  ];
  if (ticket.resolution_summary?.trim()) {
    sections.push(`## Verified Resolution\n\n${ticket.resolution_summary.trim()}`);
  }
  if (commentsRes.rows.length > 0) {
    sections.push(
      `## Public Troubleshooting Notes\n\n${commentsRes.rows.map((c) => `- ${c.body}`).join("\n")}`,
    );
  }

  await ingestDocument(client, {
    tenantId: input.tenantId,
    userId: input.userId,
    role: input.role,
    title: `${numberLabel}: ${ticket.subject}`,
    sourceType: "incident_report",
    sourceRef: `ticket:${ticket.id}`,
    content: sections.join("\n\n"),
    metadata: {
      ticketId: ticket.id,
      ticketNumber: numberLabel,
      category: ticket.category_name,
      priority: ticket.priority_label,
    },
    correlationId: input.correlationId,
    embeddingProvider: input.embeddingProvider,
  });
}

export async function reindexMissingDocumentEmbeddings(
  client: pg.PoolClient,
  input: {
    tenantId: string;
    userId: string;
    role: Role;
    correlationId: string;
    embeddingProvider: EmbeddingProvider | null;
  },
): Promise<{ updatedChunks: number; pendingChunks: number; vectorIndexed: boolean }> {
  const missingRes = await client.query<{
    id: string;
    section_title: string | null;
    content: string;
  }>(
    `select id, section_title, content
     from ai.ai_document_chunks
     where tenant_id = $1 and embedding is null
     order by created_at asc
     limit 100`,
    [input.tenantId],
  );

  if (missingRes.rows.length === 0) {
    return { updatedChunks: 0, pendingChunks: 0, vectorIndexed: true };
  }
  if (!input.embeddingProvider) {
    return {
      updatedChunks: 0,
      pendingChunks: missingRes.rows.length,
      vectorIndexed: false,
    };
  }

  const texts = missingRes.rows.map((row) =>
    [row.section_title ?? "", row.content].filter(Boolean).join("\n").slice(0, 4000),
  );
  const vectors = await input.embeddingProvider.embed({ texts });

  let updatedChunks = 0;
  for (let i = 0; i < missingRes.rows.length; i += 1) {
    const row = missingRes.rows[i]!;
    const vec = vectors[i];
    if (!vec || vec.length !== 768) continue;
    await client.query(
      `update ai.ai_document_chunks
       set embedding = $3::vector
       where tenant_id = $1 and id = $2`,
      [input.tenantId, row.id, formatPgVectorLiteral(vec)],
    );
    updatedChunks += 1;
  }

  await writeAudit(
    client,
    input.tenantId,
    { id: input.userId, role: input.role },
    "ai.documents_reindexed",
    "ai_document",
    input.tenantId,
    null,
    { updatedChunks },
    input.correlationId,
  );

  return {
    updatedChunks,
    pendingChunks: Math.max(0, missingRes.rows.length - updatedChunks),
    vectorIndexed: updatedChunks > 0,
  };
}

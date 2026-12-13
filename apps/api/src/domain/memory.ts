import type pg from "pg";
import {
  formatPgVectorLiteral,
  type EmbeddingProvider,
  type EpisodicWriteback,
  type MemoryLayer,
  type MemoryRecord,
  type WorkingMemorySnapshot,
} from "@opspilot/ai";
import type { Role } from "@opspilot/core";
import { writeAudit } from "../audit.js";
import { forbidden, notFound } from "../errors.js";

export type AiMemoryRow = {
  id: string;
  tenant_id: string;
  memory_layer: MemoryLayer;
  scope_run_id: string | null;
  scope_ticket_id: string | null;
  memory_key: string | null;
  title: string;
  summary: string;
  content: Record<string, unknown>;
  tags: string[];
  confidence: string;
  source_agent: string | null;
  created_by: string | null;
  expires_at: Date | null;
  created_at: Date;
  updated_at: Date;
};

async function maybeEmbed(
  text: string,
  provider: EmbeddingProvider | null | undefined,
): Promise<string | null> {
  if (!provider) return null;
  try {
    const vectors = await provider.embed({ texts: [text.slice(0, 4000)] });
    const first = vectors[0];
    if (!first || first.length !== 768) return null;
    return formatPgVectorLiteral(first);
  } catch {
    return null;
  }
}

export async function recallTenantMemories(
  client: pg.PoolClient,
  input: {
    tenantId: string;
    query: string;
    layers: ("episodic" | "semantic")[];
    topK?: number;
    embeddingProvider?: EmbeddingProvider | null;
  },
): Promise<MemoryRecord[]> {
  const topK = Math.min(Math.max(input.topK ?? 5, 1), 12);
  const trimmed = input.query.trim();
  if (!trimmed || input.layers.length === 0) return [];

  const vectorLiteral = await maybeEmbed(trimmed, input.embeddingProvider);
  const tokens = Array.from(
    new Set(
      trimmed
        .toLowerCase()
        .split(/[^a-z0-9_-]+/)
        .filter((t) => t.length >= 3),
    ),
  ).slice(0, 12);

  type CandidateRow = AiMemoryRow & { score: number };
  let rows: CandidateRow[] = [];

  if (vectorLiteral) {
    const res = await client.query<CandidateRow>(
      `select id, tenant_id, memory_layer, scope_run_id, scope_ticket_id, memory_key,
              title, summary, content, tags, confidence, source_agent, created_by,
              expires_at, created_at, updated_at,
              (
                coalesce(1 - (embedding <=> $3::vector), 0) * 0.65 +
                coalesce(ts_rank_cd(search_vector, websearch_to_tsquery('english', $4)), 0) * 0.35 +
                case when tags && $5::text[] then 0.15 else 0 end
              )::float8 as score
       from ai.ai_memories
       where tenant_id = $1
         and memory_layer = any($2::ai.memory_layer[])
         and (expires_at is null or expires_at > now())
         and (
           embedding is not null
           or search_vector @@ websearch_to_tsquery('english', $4)
           or tags && $5::text[]
         )
       order by score desc, confidence desc, updated_at desc
       limit $6`,
      [input.tenantId, input.layers, vectorLiteral, trimmed, tokens, topK],
    );
    rows = res.rows;
  } else {
    const res = await client.query<CandidateRow>(
      `select id, tenant_id, memory_layer, scope_run_id, scope_ticket_id, memory_key,
              title, summary, content, tags, confidence, source_agent, created_by,
              expires_at, created_at, updated_at,
              (
                coalesce(ts_rank_cd(search_vector, websearch_to_tsquery('english', $3)), 0) +
                case when tags && $4::text[] then 0.2 else 0 end
              )::float8 as score
       from ai.ai_memories
       where tenant_id = $1
         and memory_layer = any($2::ai.memory_layer[])
         and (expires_at is null or expires_at > now())
         and (
           search_vector @@ websearch_to_tsquery('english', $3)
           or tags && $4::text[]
         )
       order by score desc, confidence desc, updated_at desc
       limit $5`,
      [input.tenantId, input.layers, trimmed, tokens, topK],
    );
    rows = res.rows;
  }

  // Fallback token match if websearch_to_tsquery AND semantics were too strict
  if (rows.length === 0 && tokens.length > 0) {
    const orQuery = tokens.slice(0, 6).join(" | ");
    const fallback = await client.query<CandidateRow>(
      `select id, tenant_id, memory_layer, scope_run_id, scope_ticket_id, memory_key,
              title, summary, content, tags, confidence, source_agent, created_by,
              expires_at, created_at, updated_at,
              (
                coalesce(ts_rank_cd(search_vector, to_tsquery('english', $3)), 0) +
                case when tags && $4::text[] then 0.2 else 0 end
              )::float8 as score
       from ai.ai_memories
       where tenant_id = $1
         and memory_layer = any($2::ai.memory_layer[])
         and (expires_at is null or expires_at > now())
         and (
           search_vector @@ to_tsquery('english', $3)
           or tags && $4::text[]
         )
       order by score desc, confidence desc, updated_at desc
       limit $5`,
      [input.tenantId, input.layers, orQuery, tokens, topK],
    );
    rows = fallback.rows;
  }

  return rows.map((row) => ({
    id: row.id,
    layer: row.memory_layer,
    memoryKey: row.memory_key,
    title: row.title,
    summary: row.summary,
    content: row.content ?? {},
    tags: row.tags ?? [],
    confidence: Number(row.confidence),
    sourceAgent: row.source_agent,
    relevanceScore: Math.max(0, Number(row.score ?? 0)),
  }));
}

export async function upsertWorkingMemory(
  client: pg.PoolClient,
  input: {
    tenantId: string;
    runId: string;
    ticketId: string;
    snapshot: WorkingMemorySnapshot;
  },
): Promise<void> {
  const memoryKey = `working:${input.runId}`;
  const title = `Working state: ${input.snapshot.incidentSubject}`.slice(0, 220);
  const summary = [
    input.snapshot.currentObjective ? `Objective: ${input.snapshot.currentObjective}.` : "",
    `Plan v${input.snapshot.planVersion}, ${input.snapshot.completedTasks.length} completed tasks, ${input.snapshot.keyEvidenceCount} evidence items.`,
  ]
    .filter(Boolean)
    .join(" ");

  await client.query(
    `insert into ai.ai_memories
      (tenant_id, memory_layer, scope_run_id, scope_ticket_id, memory_key, title, summary,
       content, tags, confidence, source_agent, expires_at)
     values ($1, 'working', $2, $3, $4, $5, $6, $7, $8, 1.0, 'working_memory', now() + interval '7 days')
     on conflict (tenant_id, memory_key) where memory_key is not null
     do update set
       title = excluded.title,
       summary = excluded.summary,
       content = excluded.content,
       expires_at = excluded.expires_at,
       updated_at = now()`,
    [
      input.tenantId,
      input.runId,
      input.ticketId,
      memoryKey,
      title,
      summary,
      JSON.stringify(input.snapshot),
      ["working"],
    ],
  );
}

export async function upsertEpisodicMemory(
  client: pg.PoolClient,
  input: {
    tenantId: string;
    runId: string | null;
    ticketId: string;
    episodic: EpisodicWriteback;
    embeddingProvider?: EmbeddingProvider | null;
  },
): Promise<void> {
  const vectorLiteral = await maybeEmbed(
    `${input.episodic.title}\n${input.episodic.summary}`,
    input.embeddingProvider,
  );

  await client.query(
    `insert into ai.ai_memories
      (tenant_id, memory_layer, scope_run_id, scope_ticket_id, memory_key, title, summary,
       content, tags, confidence, source_agent, embedding)
     values ($1, 'episodic', $2, $3, $4, $5, $6, $7, $8, $9, $10, $11::vector)
     on conflict (tenant_id, memory_key) where memory_key is not null
     do update set
       title = excluded.title,
       summary = excluded.summary,
       content = excluded.content,
       tags = excluded.tags,
       confidence = excluded.confidence,
       embedding = coalesce(excluded.embedding, ai.ai_memories.embedding),
       updated_at = now()`,
    [
      input.tenantId,
      input.runId,
      input.ticketId,
      input.episodic.memoryKey,
      input.episodic.title,
      input.episodic.summary,
      JSON.stringify(input.episodic.content),
      input.episodic.tags,
      input.episodic.confidence,
      input.episodic.sourceAgent,
      vectorLiteral,
    ],
  );
}

export async function listTenantMemories(
  client: pg.PoolClient,
  input: {
    tenantId: string;
    layer?: MemoryLayer;
    query?: string;
    limit?: number;
  },
): Promise<AiMemoryRow[]> {
  const limit = Math.min(Math.max(input.limit ?? 50, 1), 100);
  const conditions = [
    "tenant_id = $1",
    "(expires_at is null or expires_at > now())",
  ];
  const params: unknown[] = [input.tenantId];

  if (input.layer) {
    params.push(input.layer);
    conditions.push(`memory_layer = $${params.length}::ai.memory_layer`);
  }
  if (input.query?.trim()) {
    params.push(input.query.trim());
    conditions.push(
      `(search_vector @@ websearch_to_tsquery('english', $${params.length}) or title ilike '%' || $${params.length} || '%' or summary ilike '%' || $${params.length} || '%')`,
    );
  }
  params.push(limit);

  const res = await client.query<AiMemoryRow>(
    `select id, tenant_id, memory_layer, scope_run_id, scope_ticket_id, memory_key,
            title, summary, content, tags, confidence, source_agent, created_by,
            expires_at, created_at, updated_at
     from ai.ai_memories
     where ${conditions.join(" and ")}
     order by updated_at desc
     limit $${params.length}`,
    params,
  );
  return res.rows;
}

export async function createCuratedMemory(
  client: pg.PoolClient,
  input: {
    tenantId: string;
    userId: string;
    role: Role;
    correlationId: string;
    layer: "semantic" | "episodic";
    title: string;
    summary: string;
    content?: Record<string, unknown>;
    tags?: string[];
    confidence?: number;
    embeddingProvider?: EmbeddingProvider | null;
  },
): Promise<AiMemoryRow> {
  if (input.role === "employee") {
    forbidden("Only agents and administrators can add operational memory");
  }

  const vectorLiteral = await maybeEmbed(`${input.title}\n${input.summary}`, input.embeddingProvider);
  const res = await client.query<AiMemoryRow>(
    `insert into ai.ai_memories
      (tenant_id, memory_layer, title, summary, content, tags, confidence, source_agent, created_by, embedding)
     values ($1, $2::ai.memory_layer, $3, $4, $5, $6, $7, 'human_curated', $8, $9::vector)
     returning id, tenant_id, memory_layer, scope_run_id, scope_ticket_id, memory_key,
               title, summary, content, tags, confidence, source_agent, created_by,
               expires_at, created_at, updated_at`,
    [
      input.tenantId,
      input.layer,
      input.title,
      input.summary,
      JSON.stringify(input.content ?? {}),
      input.tags ?? [],
      input.confidence ?? 0.9,
      input.userId,
      vectorLiteral,
    ],
  );
  const row = res.rows[0]!;

  await writeAudit(
    client,
    input.tenantId,
    { id: input.userId, role: input.role },
    "ai.memory_created",
    "ai_memory",
    row.id,
    null,
    { layer: row.memory_layer, title: row.title },
    input.correlationId,
  );

  return row;
}

export async function deleteTenantMemory(
  client: pg.PoolClient,
  input: {
    tenantId: string;
    userId: string;
    role: Role;
    memoryId: string;
    correlationId: string;
  },
): Promise<void> {
  if (input.role !== "tenant_admin") {
    forbidden("Only tenant administrators can delete operational memory");
  }
  const deleted = await client.query<{ id: string; title: string; memory_layer: string }>(
    `delete from ai.ai_memories where tenant_id = $1 and id = $2 returning id, title, memory_layer`,
    [input.tenantId, input.memoryId],
  );
  if (deleted.rowCount === 0) notFound("Memory record not found");

  await writeAudit(
    client,
    input.tenantId,
    { id: input.userId, role: input.role },
    "ai.memory_deleted",
    "ai_memory",
    input.memoryId,
    deleted.rows[0],
    null,
    input.correlationId,
  );
}

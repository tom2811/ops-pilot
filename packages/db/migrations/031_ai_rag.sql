-- Phase 2: Tenant-isolated RAG knowledge base using pgvector, full-text search, and pg_trgm.

create extension if not exists vector;

create type ai.document_source_type as enum (
  'runbook',
  'architecture',
  'troubleshooting',
  'incident_report',
  'canned_response'
);

create type ai.document_status as enum (
  'pending',
  'indexed',
  'failed'
);

create table ai.ai_documents (
  tenant_id uuid not null references public.tenants(id) on delete cascade,
  id uuid not null default gen_random_uuid(),
  title text not null check (length(title) between 1 and 240),
  source_type ai.document_source_type not null default 'runbook',
  source_ref text,
  content text not null check (length(content) >= 1),
  content_hash text not null,
  version integer not null default 1 check (version >= 1),
  status ai.document_status not null default 'pending',
  metadata jsonb not null default '{}'::jsonb,
  uploaded_by uuid,
  error text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  primary key (tenant_id, id),
  unique (tenant_id, id),
  foreign key (tenant_id, uploaded_by) references public.memberships (tenant_id, user_id) on delete set null
);

create index ai_documents_tenant_idx on ai.ai_documents (tenant_id, updated_at desc);
create index ai_documents_source_ref_idx on ai.ai_documents (tenant_id, source_ref) where source_ref is not null;

create table ai.ai_document_chunks (
  tenant_id uuid not null,
  id uuid not null default gen_random_uuid(),
  document_id uuid not null,
  chunk_index integer not null check (chunk_index >= 0),
  section_title text,
  content text not null check (length(content) >= 1),
  token_count integer not null default 0 check (token_count >= 0),
  metadata jsonb not null default '{}'::jsonb,
  embedding vector(768),
  search_vector tsvector generated always as (
    to_tsvector('english', coalesce(section_title, '') || ' ' || content)
  ) stored,
  created_at timestamptz not null default now(),
  primary key (tenant_id, id),
  unique (tenant_id, id),
  unique (tenant_id, document_id, chunk_index),
  foreign key (tenant_id, document_id) references ai.ai_documents (tenant_id, id) on delete cascade
);

create index ai_document_chunks_doc_idx on ai.ai_document_chunks (tenant_id, document_id, chunk_index);
create index ai_document_chunks_fts_idx on ai.ai_document_chunks using gin (search_vector);
create index ai_document_chunks_trgm_idx on ai.ai_document_chunks using gin (content gin_trgm_ops);
create index ai_document_chunks_embedding_hnsw_idx
  on ai.ai_document_chunks using hnsw (embedding vector_cosine_ops);

do $$
declare
  table_name text;
begin
  foreach table_name in array array[
    'ai_documents',
    'ai_document_chunks'
  ] loop
    execute format('alter table ai.%I enable row level security', table_name);
    execute format('alter table ai.%I force row level security', table_name);
    execute format(
      'create policy tenant_isolation on ai.%I for all using (tenant_id = nullif(current_setting(''app.tenant_id'', true), '''')::uuid) with check (tenant_id = nullif(current_setting(''app.tenant_id'', true), '''')::uuid)',
      table_name
    );
  end loop;
end $$;

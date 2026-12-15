-- Lean ITSM AI Assist & Hybrid RAG Knowledge Base (tenant-isolated with FORCE RLS).

create schema if not exists ai;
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

create type ai.assist_status as enum (
  'completed',
  'failed'
);

create type ai.trigger_source as enum (
  'manual',
  'auto'
);

-- 1. Per-tenant BYOK AI provider configuration (AES-256-GCM encrypted API keys)
create table ai.ai_tenant_settings (
  tenant_id uuid primary key references public.tenants(id) on delete cascade,
  ai_enabled boolean not null default false,
  provider text not null default 'gemini'
    check (provider in ('gemini', 'ollama', 'groq', 'vllm', 'openai', 'openrouter')),
  model text not null default 'gemini-3.5-flash-lite' check (length(model) between 1 and 120),
  base_url text check (base_url is null or length(base_url) between 1 and 400),
  embedding_model text check (embedding_model is null or length(embedding_model) between 1 and 120),
  encrypted_api_key text,
  key_last4 text check (key_last4 is null or length(key_last4) between 1 and 8),
  auto_triage_on_create boolean not null default false,
  max_runs_per_hour integer not null default 20 check (max_runs_per_hour between 1 and 500),
  daily_token_cap integer not null default 250000 check (daily_token_cap between 1000 and 50000000),
  updated_by uuid,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  foreign key (tenant_id, updated_by)
    references public.memberships (tenant_id, user_id)
    on delete set null (updated_by)
);

-- 2. Tenant-isolated Knowledge Base documents (runbooks, guides, auto-indexed resolved tickets)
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
  foreign key (tenant_id, uploaded_by)
    references public.memberships (tenant_id, user_id)
    on delete set null (uploaded_by)
);

create index ai_documents_tenant_idx on ai.ai_documents (tenant_id, updated_at desc);
create index ai_documents_source_ref_idx on ai.ai_documents (tenant_id, source_ref) where source_ref is not null;

-- 3. Chunked Knowledge Base embeddings + full-text + trigram hybrid search indexes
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
  foreign key (tenant_id, document_id)
    references ai.ai_documents (tenant_id, id)
    on delete cascade
);

create index ai_document_chunks_doc_idx on ai.ai_document_chunks (tenant_id, document_id, chunk_index);
create index ai_document_chunks_fts_idx on ai.ai_document_chunks using gin (search_vector);
create index ai_document_chunks_trgm_idx on ai.ai_document_chunks using gin (content gin_trgm_ops);
create index ai_document_chunks_embedding_hnsw_idx
  on ai.ai_document_chunks using hnsw (embedding vector_cosine_ops);

-- 4. Fast 1-call Ticket AI Assist records (triage, KB citations, draft reply, feedback)
create table ai.ai_ticket_assists (
  tenant_id uuid not null references public.tenants(id) on delete cascade,
  id uuid not null default gen_random_uuid(),
  ticket_id uuid not null,
  requested_by_user_id uuid,
  trigger_source ai.trigger_source not null default 'manual',
  idempotency_key text not null check (length(idempotency_key) between 1 and 200),
  correlation_id text not null,
  status ai.assist_status not null default 'completed',
  provider text not null check (length(provider) between 1 and 60),
  model text not null check (length(model) between 1 and 120),
  result jsonb,
  citations jsonb not null default '[]'::jsonb,
  input_tokens integer not null default 0 check (input_tokens >= 0),
  output_tokens integer not null default 0 check (output_tokens >= 0),
  latency_ms integer not null default 0 check (latency_ms >= 0),
  estimated_cost_usd numeric(12, 6) not null default 0 check (estimated_cost_usd >= 0),
  human_feedback text check (human_feedback is null or human_feedback in ('helpful', 'inaccurate')),
  human_feedback_by uuid,
  human_feedback_at timestamptz,
  error text,
  created_at timestamptz not null default now(),
  primary key (tenant_id, id),
  unique (tenant_id, id),
  unique (tenant_id, idempotency_key),
  foreign key (tenant_id, ticket_id)
    references public.tickets (tenant_id, id)
    on delete cascade,
  foreign key (tenant_id, requested_by_user_id)
    references public.memberships (tenant_id, user_id)
    on delete set null (requested_by_user_id),
  foreign key (tenant_id, human_feedback_by)
    references public.memberships (tenant_id, user_id)
    on delete set null (human_feedback_by)
);

create index ai_ticket_assists_ticket_idx
  on ai.ai_ticket_assists (tenant_id, ticket_id, created_at desc);
create index ai_ticket_assists_tenant_created_idx
  on ai.ai_ticket_assists (tenant_id, created_at desc);

-- Enforce tenant isolation at the PostgreSQL kernel level on every AI table
do $$
declare
  table_name text;
begin
  foreach table_name in array array[
    'ai_tenant_settings',
    'ai_documents',
    'ai_document_chunks',
    'ai_ticket_assists'
  ] loop
    execute format('alter table ai.%I enable row level security', table_name);
    execute format('alter table ai.%I force row level security', table_name);
    execute format(
      'create policy tenant_isolation on ai.%I for all using (tenant_id = nullif(current_setting(''app.tenant_id'', true), '''')::uuid) with check (tenant_id = nullif(current_setting(''app.tenant_id'', true), '''')::uuid)',
      table_name
    );
  end loop;
end $$;

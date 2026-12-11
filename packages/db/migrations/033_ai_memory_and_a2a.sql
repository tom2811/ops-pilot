-- Phase 4: Memory layers (working, episodic, semantic) and structured A2A task/message persistence.

create type ai.memory_layer as enum (
  'working',
  'episodic',
  'semantic'
);

create type ai.a2a_task_status as enum (
  'queued',
  'running',
  'completed',
  'failed',
  'timed_out',
  'cancelled'
);

create type ai.a2a_message_type as enum (
  'task_request',
  'task_result',
  'task_error',
  'plan_revision',
  'evaluation_feedback'
);

create table ai.ai_memories (
  tenant_id uuid not null references public.tenants(id) on delete cascade,
  id uuid not null default gen_random_uuid(),
  memory_layer ai.memory_layer not null,
  scope_run_id uuid,
  scope_ticket_id uuid,
  memory_key text check (memory_key is null or length(memory_key) between 1 and 180),
  title text not null check (length(title) between 1 and 240),
  summary text not null check (length(summary) >= 1),
  content jsonb not null default '{}'::jsonb,
  tags text[] not null default '{}',
  confidence numeric(4, 3) not null default 0.8 check (confidence >= 0 and confidence <= 1),
  source_agent text check (source_agent is null or length(source_agent) between 1 and 80),
  created_by uuid,
  embedding vector(768),
  search_vector tsvector generated always as (
    to_tsvector('english', title || ' ' || summary)
  ) stored,
  expires_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  primary key (tenant_id, id),
  unique (tenant_id, id),
  foreign key (tenant_id, scope_run_id) references ai.ai_runs (tenant_id, id) on delete set null,
  foreign key (tenant_id, scope_ticket_id) references public.tickets (tenant_id, id) on delete set null,
  foreign key (tenant_id, created_by) references public.memberships (tenant_id, user_id) on delete set null
);

create unique index ai_memories_tenant_key_uidx
  on ai.ai_memories (tenant_id, memory_key)
  where memory_key is not null;

create index ai_memories_layer_idx
  on ai.ai_memories (tenant_id, memory_layer, updated_at desc);

create index ai_memories_run_idx
  on ai.ai_memories (tenant_id, scope_run_id)
  where scope_run_id is not null;

create index ai_memories_fts_idx
  on ai.ai_memories using gin (search_vector);

create index ai_memories_embedding_hnsw_idx
  on ai.ai_memories using hnsw (embedding vector_cosine_ops);

create table ai.ai_tasks (
  tenant_id uuid not null references public.tenants(id) on delete cascade,
  id uuid not null default gen_random_uuid(),
  run_id uuid not null,
  correlation_id text not null check (length(correlation_id) between 1 and 120),
  idempotency_key text not null check (length(idempotency_key) between 1 and 180),
  task_type text not null check (length(task_type) between 1 and 80),
  sender_agent text not null check (length(sender_agent) between 1 and 80),
  recipient_agent text not null check (length(recipient_agent) between 1 and 80),
  status ai.a2a_task_status not null default 'queued',
  payload jsonb not null default '{}'::jsonb,
  constraints jsonb not null default '{}'::jsonb,
  result jsonb,
  error text,
  attempt_count integer not null default 1 check (attempt_count >= 1),
  deadline_at timestamptz,
  started_at timestamptz,
  completed_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  primary key (tenant_id, id),
  unique (tenant_id, id),
  unique (tenant_id, idempotency_key),
  foreign key (tenant_id, run_id) references ai.ai_runs (tenant_id, id) on delete cascade
);

create index ai_tasks_run_idx on ai.ai_tasks (tenant_id, run_id, created_at);
create index ai_tasks_correlation_idx on ai.ai_tasks (tenant_id, correlation_id);

create table ai.ai_messages (
  tenant_id uuid not null references public.tenants(id) on delete cascade,
  id uuid not null default gen_random_uuid(),
  run_id uuid not null,
  task_id uuid,
  correlation_id text not null check (length(correlation_id) between 1 and 120),
  idempotency_key text not null check (length(idempotency_key) between 1 and 180),
  message_type ai.a2a_message_type not null,
  sender_agent text not null check (length(sender_agent) between 1 and 80),
  recipient_agent text not null check (length(recipient_agent) between 1 and 80),
  payload jsonb not null default '{}'::jsonb,
  constraints jsonb not null default '{}'::jsonb,
  result_status text,
  auth_signature text not null check (length(auth_signature) >= 16),
  deadline_at timestamptz,
  created_at timestamptz not null default now(),
  primary key (tenant_id, id),
  unique (tenant_id, id),
  unique (tenant_id, idempotency_key),
  foreign key (tenant_id, run_id) references ai.ai_runs (tenant_id, id) on delete cascade,
  foreign key (tenant_id, task_id) references ai.ai_tasks (tenant_id, id) on delete set null
);

create index ai_messages_run_idx on ai.ai_messages (tenant_id, run_id, created_at);
create index ai_messages_task_idx on ai.ai_messages (tenant_id, task_id) where task_id is not null;

do $$
declare
  table_name text;
begin
  foreach table_name in array array[
    'ai_memories',
    'ai_tasks',
    'ai_messages'
  ] loop
    execute format('alter table ai.%I enable row level security', table_name);
    execute format('alter table ai.%I force row level security', table_name);
    execute format(
      'create policy tenant_isolation on ai.%I for all using (tenant_id = nullif(current_setting(''app.tenant_id'', true), '''')::uuid) with check (tenant_id = nullif(current_setting(''app.tenant_id'', true), '''')::uuid)',
      table_name
    );
  end loop;
end $$;

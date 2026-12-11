-- AI orchestration foundation: dedicated ai schema with tenant-scoped RLS tables.

create schema if not exists ai;

create type ai.run_status as enum (
  'queued',
  'running',
  'awaiting_approval',
  'completed',
  'failed',
  'budget_exceeded'
);

create type ai.step_status as enum (
  'running',
  'completed',
  'failed',
  'skipped'
);

create type ai.trigger_source as enum (
  'manual',
  'outbox'
);

create table ai.ai_agent_definitions (
  tenant_id uuid not null references public.tenants(id) on delete cascade,
  id uuid not null default gen_random_uuid(),
  agent_key text not null check (length(agent_key) between 1 and 80),
  display_name text not null check (length(display_name) between 1 and 120),
  role_description text not null,
  allowed_tools jsonb not null default '[]'::jsonb,
  model_config jsonb not null default '{}'::jsonb,
  limits jsonb not null default '{}'::jsonb,
  is_active boolean not null default true,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  primary key (tenant_id, id),
  unique (tenant_id, id),
  unique (tenant_id, agent_key)
);

create table ai.ai_runs (
  tenant_id uuid not null references public.tenants(id) on delete cascade,
  id uuid not null default gen_random_uuid(),
  ticket_id uuid not null,
  requested_by_user_id uuid,
  trigger_source ai.trigger_source not null default 'manual',
  idempotency_key text not null check (length(idempotency_key) between 1 and 200),
  correlation_id text not null,
  status ai.run_status not null default 'queued',
  current_node text,
  triage_output jsonb,
  final_output jsonb,
  budget jsonb not null default '{}'::jsonb,
  error text,
  started_at timestamptz,
  completed_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  primary key (tenant_id, id),
  unique (tenant_id, id),
  unique (tenant_id, idempotency_key),
  foreign key (tenant_id, ticket_id) references public.tickets (tenant_id, id) on delete cascade,
  foreign key (tenant_id, requested_by_user_id) references public.memberships (tenant_id, user_id) on delete set null
);

create index ai_runs_ticket_idx on ai.ai_runs (tenant_id, ticket_id, created_at desc);
create index ai_runs_requester_idx on ai.ai_runs (tenant_id, requested_by_user_id, created_at desc);
create index ai_runs_status_idx on ai.ai_runs (tenant_id, status, created_at desc);

create table ai.ai_run_steps (
  tenant_id uuid not null,
  id uuid not null default gen_random_uuid(),
  run_id uuid not null,
  step_index integer not null check (step_index >= 0),
  agent_key text not null check (length(agent_key) between 1 and 80),
  node_name text not null check (length(node_name) between 1 and 80),
  status ai.step_status not null,
  input_summary jsonb not null default '{}'::jsonb,
  output_payload jsonb,
  duration_ms integer not null default 0 check (duration_ms >= 0),
  input_tokens integer not null default 0 check (input_tokens >= 0),
  output_tokens integer not null default 0 check (output_tokens >= 0),
  error text,
  created_at timestamptz not null default now(),
  primary key (tenant_id, id),
  unique (tenant_id, id),
  unique (tenant_id, run_id, step_index),
  foreign key (tenant_id, run_id) references ai.ai_runs (tenant_id, id) on delete cascade
);

create index ai_run_steps_run_idx on ai.ai_run_steps (tenant_id, run_id, step_index);

create table ai.ai_tool_executions (
  tenant_id uuid not null,
  id uuid not null default gen_random_uuid(),
  run_id uuid not null,
  step_id uuid,
  tool_name text not null check (length(tool_name) between 1 and 120),
  request_hash text not null,
  status ai.step_status not null,
  latency_ms integer not null default 0 check (latency_ms >= 0),
  output_summary jsonb,
  error text,
  created_at timestamptz not null default now(),
  primary key (tenant_id, id),
  unique (tenant_id, id),
  foreign key (tenant_id, run_id) references ai.ai_runs (tenant_id, id) on delete cascade,
  foreign key (tenant_id, step_id) references ai.ai_run_steps (tenant_id, id) on delete set null
);

create index ai_tool_executions_run_idx on ai.ai_tool_executions (tenant_id, run_id, created_at);

create table ai.ai_model_usage (
  tenant_id uuid not null,
  id uuid not null default gen_random_uuid(),
  run_id uuid not null,
  agent_key text not null check (length(agent_key) between 1 and 80),
  provider text not null check (length(provider) between 1 and 60),
  model text not null check (length(model) between 1 and 120),
  prompt_version text not null check (length(prompt_version) between 1 and 60),
  input_tokens integer not null default 0 check (input_tokens >= 0),
  output_tokens integer not null default 0 check (output_tokens >= 0),
  latency_ms integer not null default 0 check (latency_ms >= 0),
  estimated_cost_usd numeric(12, 6) not null default 0 check (estimated_cost_usd >= 0),
  created_at timestamptz not null default now(),
  primary key (tenant_id, id),
  unique (tenant_id, id),
  foreign key (tenant_id, run_id) references ai.ai_runs (tenant_id, id) on delete cascade
);

create index ai_model_usage_tenant_created_idx on ai.ai_model_usage (tenant_id, created_at desc);
create index ai_model_usage_run_idx on ai.ai_model_usage (tenant_id, run_id, created_at);

do $$
declare
  table_name text;
begin
  foreach table_name in array array[
    'ai_agent_definitions',
    'ai_runs',
    'ai_run_steps',
    'ai_tool_executions',
    'ai_model_usage'
  ] loop
    execute format('alter table ai.%I enable row level security', table_name);
    execute format('alter table ai.%I force row level security', table_name);
    execute format(
      'create policy tenant_isolation on ai.%I for all using (tenant_id = nullif(current_setting(''app.tenant_id'', true), '''')::uuid) with check (tenant_id = nullif(current_setting(''app.tenant_id'', true), '''')::uuid)',
      table_name
    );
  end loop;
end $$;

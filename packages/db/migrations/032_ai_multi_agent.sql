-- Phase 3: Multi-agent orchestration persistence (investigation plans, delegated tasks, and critic evaluations).

create type ai.plan_status as enum (
  'active',
  'revised',
  'completed',
  'failed'
);

create type ai.task_status as enum (
  'pending',
  'running',
  'completed',
  'failed',
  'skipped'
);

create type ai.evaluation_verdict as enum (
  'approved',
  'revise',
  'insufficient_evidence'
);

create table ai.ai_plans (
  tenant_id uuid not null references public.tenants(id) on delete cascade,
  id uuid not null default gen_random_uuid(),
  run_id uuid not null,
  version integer not null default 1 check (version >= 1),
  objective text not null check (length(objective) >= 1),
  strategy text not null check (length(strategy) >= 1),
  revision_reason text,
  status ai.plan_status not null default 'active',
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  primary key (tenant_id, id),
  unique (tenant_id, id),
  unique (tenant_id, run_id, version),
  foreign key (tenant_id, run_id) references ai.ai_runs (tenant_id, id) on delete cascade
);

create index ai_plans_run_idx on ai.ai_plans (tenant_id, run_id, version);

create table ai.ai_plan_tasks (
  tenant_id uuid not null,
  id uuid not null default gen_random_uuid(),
  plan_id uuid not null,
  run_id uuid not null,
  task_key text not null check (length(task_key) between 1 and 80),
  assigned_agent text not null check (length(assigned_agent) between 1 and 80),
  title text not null check (length(title) between 1 and 200),
  instructions text not null,
  depends_on jsonb not null default '[]'::jsonb,
  status ai.task_status not null default 'pending',
  output jsonb,
  error text,
  started_at timestamptz,
  completed_at timestamptz,
  created_at timestamptz not null default now(),
  primary key (tenant_id, id),
  unique (tenant_id, id),
  unique (tenant_id, plan_id, task_key),
  foreign key (tenant_id, plan_id) references ai.ai_plans (tenant_id, id) on delete cascade,
  foreign key (tenant_id, run_id) references ai.ai_runs (tenant_id, id) on delete cascade
);

create index ai_plan_tasks_plan_idx on ai.ai_plan_tasks (tenant_id, plan_id, created_at);
create index ai_plan_tasks_run_idx on ai.ai_plan_tasks (tenant_id, run_id, created_at);

create table ai.ai_evaluations (
  tenant_id uuid not null,
  id uuid not null default gen_random_uuid(),
  run_id uuid not null,
  iteration integer not null default 1 check (iteration >= 1),
  verdict ai.evaluation_verdict not null,
  confidence numeric(4, 3) not null check (confidence >= 0 and confidence <= 1),
  evidence_sufficiency numeric(4, 3) not null check (evidence_sufficiency >= 0 and evidence_sufficiency <= 1),
  issues jsonb not null default '[]'::jsonb,
  missing_checks jsonb not null default '[]'::jsonb,
  feedback text not null,
  created_at timestamptz not null default now(),
  primary key (tenant_id, id),
  unique (tenant_id, id),
  unique (tenant_id, run_id, iteration),
  foreign key (tenant_id, run_id) references ai.ai_runs (tenant_id, id) on delete cascade
);

create index ai_evaluations_run_idx on ai.ai_evaluations (tenant_id, run_id, iteration);

do $$
declare
  table_name text;
begin
  foreach table_name in array array[
    'ai_plans',
    'ai_plan_tasks',
    'ai_evaluations'
  ] loop
    execute format('alter table ai.%I enable row level security', table_name);
    execute format('alter table ai.%I force row level security', table_name);
    execute format(
      'create policy tenant_isolation on ai.%I for all using (tenant_id = nullif(current_setting(''app.tenant_id'', true), '''')::uuid) with check (tenant_id = nullif(current_setting(''app.tenant_id'', true), '''')::uuid)',
      table_name
    );
  end loop;
end $$;

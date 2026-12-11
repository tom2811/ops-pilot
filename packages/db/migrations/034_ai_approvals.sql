-- Phase 5: Human-in-the-loop approvals for allowlisted AI resolution actions.

create type ai.approval_status as enum (
  'pending',
  'approved',
  'rejected',
  'executed',
  'failed'
);

create type ai.action_risk_level as enum (
  'low',
  'medium',
  'high'
);

create table ai.ai_approvals (
  tenant_id uuid not null references public.tenants(id) on delete cascade,
  id uuid not null default gen_random_uuid(),
  run_id uuid not null,
  ticket_id uuid not null,
  agent_key text not null default 'resolution' check (length(agent_key) between 1 and 80),
  action_type text not null check (
    action_type in (
      'update_ticket_priority',
      'reassign_ticket_team',
      'post_internal_note',
      'post_public_reply'
    )
  ),
  title text not null check (length(title) between 1 and 200),
  rationale text not null check (length(rationale) >= 1),
  risk_level ai.action_risk_level not null default 'medium',
  payload jsonb not null default '{}'::jsonb,
  supporting_evidence jsonb not null default '[]'::jsonb,
  status ai.approval_status not null default 'pending',
  idempotency_key text not null check (length(idempotency_key) between 1 and 180),
  decided_by_user_id uuid,
  decision_note text,
  decided_at timestamptz,
  executed_at timestamptz,
  execution_result jsonb,
  error text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  primary key (tenant_id, id),
  unique (tenant_id, id),
  unique (tenant_id, idempotency_key),
  foreign key (tenant_id, run_id) references ai.ai_runs (tenant_id, id) on delete cascade,
  foreign key (tenant_id, ticket_id) references public.tickets (tenant_id, id) on delete cascade,
  foreign key (tenant_id, decided_by_user_id) references public.memberships (tenant_id, user_id) on delete set null
);

create index ai_approvals_status_idx on ai.ai_approvals (tenant_id, status, created_at desc);
create index ai_approvals_run_idx on ai.ai_approvals (tenant_id, run_id, created_at);
create index ai_approvals_ticket_idx on ai.ai_approvals (tenant_id, ticket_id, created_at desc);

alter table ai.ai_approvals enable row level security;
alter table ai.ai_approvals force row level security;
create policy tenant_isolation on ai.ai_approvals
  for all
  using (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid)
  with check (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid);

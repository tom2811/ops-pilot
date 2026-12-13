-- Per-tenant BYOK AI provider settings and human verification feedback on AI runs.

create table ai.ai_tenant_settings (
  tenant_id uuid primary key references public.tenants(id) on delete cascade,
  ai_enabled boolean not null default false,
  provider text not null default 'gemini' check (
    provider in ('gemini', 'ollama', 'groq', 'vllm', 'openai', 'openrouter')
  ),
  model text not null default 'gemini-2.5-flash' check (length(model) between 1 and 120),
  base_url text check (base_url is null or length(base_url) between 1 and 400),
  embedding_model text check (embedding_model is null or length(embedding_model) between 1 and 120),
  encrypted_api_key text,
  key_last4 text check (key_last4 is null or length(key_last4) <= 8),
  default_mode text not null default 'triage' check (default_mode in ('triage', 'full')),
  auto_triage_on_create boolean not null default false,
  max_runs_per_hour integer not null default 10 check (max_runs_per_hour between 1 and 500),
  daily_token_cap integer not null default 250000 check (daily_token_cap between 1000 and 50000000),
  updated_by uuid,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  foreign key (tenant_id, updated_by) references public.memberships (tenant_id, user_id) on delete set null
);

alter table ai.ai_tenant_settings enable row level security;
alter table ai.ai_tenant_settings force row level security;
create policy tenant_isolation on ai.ai_tenant_settings
  for all
  using (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid)
  with check (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid);

alter table ai.ai_runs
  add column if not exists human_feedback text check (
    human_feedback is null or human_feedback in ('helpful', 'inaccurate')
  ),
  add column if not exists human_feedback_note text,
  add column if not exists human_feedback_by uuid,
  add column if not exists human_feedback_at timestamptz;

alter table ai.ai_runs
  add constraint ai_runs_feedback_by_fkey
  foreign key (tenant_id, human_feedback_by)
  references public.memberships (tenant_id, user_id)
  on delete set null;

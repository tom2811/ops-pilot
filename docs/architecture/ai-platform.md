# OpsPilot AI Platform Architecture

OpsPilot AI extends the multi-tenant OpsPilot service desk with an additive, production-safe autonomous multi-agent incident investigation engine. All existing `public.*` ITSM tables, Fastify routes, RBAC checks, and React 19 views remain intact; AI state lives strictly inside a dedicated PostgreSQL `ai` schema protected by `FORCE ROW LEVEL SECURITY`.

## 1. Orchestration Flow (LangGraph)

Each full investigation runs as a bounded, stateful `@langchain/langgraph` graph inside `@opspilot/ai`:

```mermaid
flowchart TD
    START([Start]) --> Fetch[fetch_incident_context]
    Fetch --> Triage[triage_incident]
    Triage --> Retrieve[retrieve_knowledge + recall_memories]
    Retrieve --> Plan[plan_investigation]
    Plan --> Specialists[execute_specialists - parallel DB / Infra / App]
    Specialists --> Diagnosis[synthesize_diagnosis]
    Diagnosis --> Critic[evaluate_diagnosis]
    Critic -->|verdict=revise & budget ok| Plan
    Critic -->|approved or maxRevisions| Resolution[propose_resolution]
    Resolution --> Finalize[finalize_investigation]
    Finalize --> END([awaiting_approval or completed])
```

- **Bounded execution**: Every run enforces `maxSteps`, `maxTokens`, `timeoutMs`, and `maxRevisions` (default 1) to prevent uncontrolled autonomous loops.
- **Parallel specialist delegation**: The Planning Agent breaks incidents into 1 to 3 targeted tasks executed concurrently via `Promise.allSettled`, recovering cleanly if one specialist fails while others succeed.
- **Human-in-the-loop gate**: The Resolution Agent proposes strictly allowlisted ticket mutations (`post_internal_note`, `post_public_reply`, `update_ticket_priority`, `reassign_ticket_team`). When actions are proposed, the run transitions to `awaiting_approval` until a human agent or admin approves or rejects each action.

## 2. Database Schema & Tenant Isolation

Migrations `030` through `035` add 14 tables in the `ai` schema:

- **Foundation (`030_ai_foundation.sql`)**: `ai_agent_definitions`, `ai_runs`, `ai_run_steps`, `ai_tool_executions`, `ai_model_usage`
- **RAG (`031_ai_rag.sql`)**: `ai_documents`, `ai_document_chunks` (`vector(768)` HNSW cosine index, `tsvector` GIN index, `pg_trgm` GIN index)
- **Orchestration (`032_ai_multi_agent.sql`)**: `ai_plans`, `ai_plan_tasks`, `ai_evaluations`
- **Memory & A2A (`033_ai_memory_and_a2a.sql`)**: `ai_memories` (`working`, `episodic`, `semantic` with `vector(768)` + FTS + TTL), `ai_tasks`, `ai_messages`
- **Approvals (`034_ai_approvals.sql`)**: `ai_approvals` (DB-level allowlist `CHECK` constraint on `action_type`)
- **Tenant BYOK & Feedback (`035_ai_tenant_byok_and_feedback.sql`)**: `ai_tenant_settings` (AES-256-GCM encrypted provider keys, default Fast/Deep depth, opt-in auto-triage, hourly/daily caps) and `human_feedback*` columns on `ai_runs`

Every table enforces:
- Composite primary and foreign keys prefixed with `tenant_id`.
- `ENABLE ROW LEVEL SECURITY` and `FORCE ROW LEVEL SECURITY` scoped to `current_setting('app.tenant_id', true)::uuid`.
- Append-only guarantees for `opspilot_app`: `DELETE` revoked on `ai_run_steps`, `ai_tool_executions`, `ai_model_usage`, `ai_evaluations`; `UPDATE` and `DELETE` revoked on `ai_messages`.

## 3. Hybrid RAG & Memory Layers (MRP)

- **Hybrid Retrieval**: Combines `pgvector` cosine similarity with PostgreSQL `ts_rank_cd` full-text search using Reciprocal Rank Fusion (RRF) and lexical title/content reranking, emitting `[KB-N]` source citations.
- **Working Memory**: Ephemeral per-run state snapshot carried inside `ai_runs.final_output` (plan version, active hypotheses, pending/completed tasks, evidence counts).
- **Episodic Memory**: Promoted into `ai.ai_memories` only after human verification (clicking **Helpful** on an AI run or resolving a ticket with a `resolution_summary`), preventing unverified LLM hallucinations from polluting future recall. Marking a run **Inaccurate** removes any promoted episodic entry for that run.
- **Semantic Memory**: Curated tenant-isolated operational topology and configuration facts managed via `/api/t/:tenantSlug/ai/memories`.

## 4. Agent-to-Agent (A2A) Protocol & Security

- **Explicit Delegation Policy**: `AGENT_DELEGATION_POLICY` restricts which agent roles may dispatch tasks or send feedback to other roles (preventing lateral unauthorized agent calls).
- **HMAC-SHA256 Signing**: Every A2A envelope is signed with `AI_A2A_SECRET` and verified in constant time (`crypto.timingSafeEqual`).
- **Idempotency**: Duplicate task deliveries with the same `idempotencyKey` return the existing task without re-executing.
- **Prompt Injection Defense**: Untrusted ticket bodies, attachments, runbooks, and recalled memories are wrapped in escaped `<untrusted_*>` delimiters, and `parseResolutionOutput` plus PostgreSQL check constraints block any action outside the 4 allowlisted ticket tools.

## 5. Model Provider Abstraction & Routing

`LLMProvider` and `ModelRouter` speak OpenAI-compatible HTTP APIs, decoupling agent logic from inference infrastructure. Runtime provider resolution follows **Tenant BYOK (`ai.ai_tenant_settings`, encrypted with AES-256-GCM via `AI_CREDENTIALS_KEY` and SSRF-guarded outbound URLs) -> Server default -> Disabled**:

- **Production (Render Free / Hosted / BYOK)**: Gemini, Groq, OpenAI, or OpenRouter.
- **Local Development**: Ollama (`docker compose --profile ai up` with `LLM_PROVIDER=ollama`).
- **High-Throughput Self-Hosted**: vLLM (`LLM_PROVIDER=vllm` or `AI_REASONING_PROVIDER=vllm` to route Diagnosis, Critic, and Resolution to a dedicated reasoning model when using server defaults).
- **Cost & Compute Guardrails**: Zero background DB polling when idle (UI polls only while a run is `queued` or `running`), opt-in Fast Triage on ticket creation (`auto_triage_on_create`), per-user hourly run caps (`AI_MAX_RUNS_PER_HOUR`), and per-tenant daily token caps (`AI_DAILY_TOKEN_CAP`).

# OpsPilot AI Assist & Knowledge Base Architecture

OpsPilot includes an optional, tenant-isolated AI Assist layer designed specifically for day-to-day IT service desk triage without adding multi-agent latency or separate admin silos.

## Design Principles

1. **Single-Call, Low-Latency Assist**: Clicking **AI Assist** on a ticket executes one hybrid Knowledge Base search (`pgvector` + PostgreSQL FTS + `pg_trgm`) followed by one structured LLM call (~2-3s). No polling loops, background agent swarms, or separate approval queues.
2. **Inline Human Control**: Suggestions stay directly inside the ticket workspace. Agents choose whether to insert the draft reply into the real comment composer, insert an internal handoff note, or apply a suggested priority with one click.
3. **Useful Even Without AI**: The Knowledge Base (`ai.ai_documents`, `ai.ai_document_chunks`) stores runbooks, troubleshooting guides, and auto-indexed resolved tickets. Full-text and trigram search works out of the box even when no LLM provider is configured.
4. **Bring Your Own Key (BYOK)**: Each tenant administrator can configure their own provider (Google Gemini, Groq, OpenAI, OpenRouter, Ollama, or vLLM) under **Configuration -> AI Assistant**. API keys are encrypted at rest with AES-256-GCM and never returned in plaintext.

## Database Schema (`030_ai_assist.sql`)

All AI and knowledge records live in the `ai` schema with PostgreSQL `ENABLE` + `FORCE ROW LEVEL SECURITY` scoped to `app.tenant_id`:

| Table | Purpose |
|---|---|
| `ai.ai_tenant_settings` | Per-tenant BYOK provider, model, encrypted API key, auto-triage flag, and hourly/daily caps |
| `ai.ai_documents` | Versioned Markdown/text runbooks, guides, and auto-indexed resolved tickets |
| `ai.ai_document_chunks` | Section-aware text chunks with `vector(768)` HNSW, `tsvector` GIN, and `pg_trgm` GIN indexes |
| `ai.ai_ticket_assists` | Persisted triage summaries, `[KB-N]` citations, draft replies, latency/token telemetry, and agent feedback |

## Security Boundaries

- **Tenant Isolation**: Every table enforces `FORCE ROW LEVEL SECURITY` using the non-owner `opspilot_app` role and composite `(tenant_id, ...)` foreign keys.
- **Role-Based Access**: Employees are blocked from AI Assist and Knowledge Base endpoints (`403`). Only `tenant_admin` (`config.manage`) can edit BYOK credentials or upload/delete Knowledge Base documents.
- **Prompt Injection Defense**: Ticket bodies, comments, text attachments, and retrieved KB snippets are wrapped in escaped `<untrusted_ticket>` and `<untrusted_knowledge>` delimiters, and category/priority suggestions are clamped to the workspace's active taxonomy.
- **SSRF Protection**: Custom provider base URLs block cloud metadata endpoints (`169.254.169.254`, `fe80::`, `metadata.google.internal`) in all environments and require public HTTPS endpoints in production.
- **No Unattended Mutations**: AI Assist never sends replies or mutates tickets automatically. Opt-in **Auto-triage on creation** runs asynchronously in the background only to pre-populate the assist card for the assigned agent.

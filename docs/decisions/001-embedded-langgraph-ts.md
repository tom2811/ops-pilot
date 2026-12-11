# ADR-001: Embedded TypeScript LangGraph Runtime in OpsPilot API

## Status

Accepted

## Context

OpsPilot runs in live production on a constrained cloud topology:
- Frontend: Cloudflare Workers (static React 19 SPA)
- Backend API: Render Free tier (512 MB RAM, single Node.js 24 container, cold starts on inactivity)
- Database: Neon Free PostgreSQL 17 with native `pgvector` (100 CU-hrs/month compute limit, 1 GB storage)

Adding a separate Python FastAPI microservice plus managed Redis would introduce a second cold-starting container, inter-service authentication overhead, higher memory consumption, and paid infrastructure dependencies not needed at current scale.

## Decision

Implement the multi-agent runtime as a dedicated TypeScript workspace package (`packages/ai`) using `@langchain/langgraph`, imported directly by `apps/api`:

1. **Zero extra runtime container**: Runs within the existing Fastify Node.js 24 process with full TypeScript strict mode and Zod schema validation.
2. **Strict module boundary**: `packages/ai` depends only on `@langchain/langgraph` and `zod` (zero Fastify or `pg` imports). All DB access, RLS transactions, and allowlisted core mutations are injected via clean dependency callbacks, allowing extraction into a standalone service later without rewriting agent or graph logic.
3. **Provider-agnostic inference**: All LLM and embedding calls flow through OpenAI-compatible `LLMProvider`, `EmbeddingProvider`, and `ModelRouter` abstractions supporting Gemini, Ollama, vLLM, Groq, OpenAI, and OpenRouter.
4. **Database-native vectors and state**: Use PostgreSQL `pgvector` (`vector(768)` HNSW) and `ai.*` RLS tables instead of adding a separate vector DB or Redis cluster.

## Consequences

- **Positive**: Deploys cleanly on existing Render + Neon + Cloudflare infrastructure at zero extra monthly cost, shares exact Zod contracts with Fastify, and tests end-to-end inside a single `pgvector/pgvector:pg17` Testcontainers harness.
- **Trade-off**: Heavy local ML libraries (e.g., local PyTorch cross-encoders) are not bundled inside the API container; embeddings and inference are delegated over HTTP to hosted APIs, local Ollama, or vLLM.

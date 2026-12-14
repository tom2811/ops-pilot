import { createCipheriv, createDecipheriv, createHash, randomBytes } from "node:crypto";
import { lookup } from "node:dns/promises";
import { isIP } from "node:net";
import type pg from "pg";
import {
  createEmbeddingProvider,
  createLLMProvider,
  defaultEmbeddingModel,
  type EmbeddingProvider,
  type LLMProvider,
  type LLMProviderType,
} from "@opspilot/ai";
import type { Role } from "@opspilot/core";
import { writeAudit } from "../audit.js";
import { env } from "../env.js";
import { badRequest, forbidden } from "../errors.js";

export type AiTenantSettingsRow = {
  tenant_id: string;
  ai_enabled: boolean;
  provider: LLMProviderType;
  model: string;
  base_url: string | null;
  embedding_model: string | null;
  encrypted_api_key: string | null;
  key_last4: string | null;
  default_mode: "triage" | "full";
  auto_triage_on_create: boolean;
  max_runs_per_hour: number;
  daily_token_cap: number;
  updated_by: string | null;
  created_at: Date;
  updated_at: Date;
};

export type AiTenantSettingsView = {
  ai_enabled: boolean;
  provider: LLMProviderType;
  model: string;
  base_url: string | null;
  embedding_model: string | null;
  has_api_key: boolean;
  key_last4: string | null;
  default_mode: "triage" | "full";
  auto_triage_on_create: boolean;
  max_runs_per_hour: number;
  daily_token_cap: number;
  server_default_available: boolean;
  server_default_provider: LLMProviderType;
  server_default_model: string;
  updated_at: string | null;
};

function deriveKey(masterSecret?: string): Buffer {
  const secret =
    masterSecret ??
    env.AI_CREDENTIALS_KEY ??
    env.AI_A2A_SECRET ??
    env.INBOUND_WEBHOOK_SECRET;
  return createHash("sha256").update(secret, "utf8").digest();
}

export function encryptApiKey(plaintext: string, masterSecret?: string): string {
  const key = deriveKey(masterSecret);
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  const encrypted = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()]);
  const tag = cipher.getAuthTag();
  return `v1:${iv.toString("hex")}:${tag.toString("hex")}:${encrypted.toString("hex")}`;
}

export function decryptApiKey(encoded: string, masterSecret?: string): string {
  const parts = encoded.split(":");
  if (parts.length !== 4 || parts[0] !== "v1") {
    throw new Error("Invalid encrypted credential format");
  }
  const key = deriveKey(masterSecret);
  const iv = Buffer.from(parts[1]!, "hex");
  const tag = Buffer.from(parts[2]!, "hex");
  const ciphertext = Buffer.from(parts[3]!, "hex");
  const decipher = createDecipheriv("aes-256-gcm", key, iv);
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString("utf8");
}

export function isPrivateOrReservedIp(ip: string): boolean {
  const normalized = ip.toLowerCase().trim();
  const mappedV4 = normalized.startsWith("::ffff:") ? normalized.slice(7) : normalized;
  const version = isIP(mappedV4);
  if (version === 4) {
    const octets = mappedV4.split(".").map(Number);
    const [a = 0, b = 0] = octets;
    if (a === 0 || a === 10 || a === 127) return true;
    if (a === 169 && b === 254) return true; // Cloud metadata / link-local
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 192 && b === 168) return true;
    if (a === 100 && b >= 64 && b <= 127) return true; // CGNAT
    if (a >= 224) return true; // Multicast / reserved
    return false;
  }
  if (version === 6) {
    if (normalized === "::" || normalized === "::1") return true;
    if (normalized.startsWith("fe80:") || normalized.startsWith("fc") || normalized.startsWith("fd")) {
      return true;
    }
    return false;
  }
  return false;
}

export function validateProviderBaseUrl(
  rawUrl: string | null | undefined,
  isProduction = env.NODE_ENV === "production",
): string | null {
  if (!rawUrl || !rawUrl.trim()) return null;
  let parsed: URL;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    badRequest("Invalid provider base URL");
  }

  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
    badRequest("Provider base URL must use http or https");
  }
  if (parsed.username || parsed.password) {
    badRequest("Provider base URL must not contain embedded credentials");
  }

  const host = parsed.hostname.toLowerCase();
  const bareHost = host.replace(/^\[|\]$/g, "");
  // Always block cloud metadata / link-local endpoints regardless of NODE_ENV
  if (
    bareHost.startsWith("169.254.") ||
    bareHost.startsWith("fe80:") ||
    host === "metadata.google.internal" ||
    host === "metadata"
  ) {
    badRequest("Provider base URL cannot target cloud metadata or link-local addresses");
  }
  if (isProduction) {
    if (parsed.protocol !== "https:") {
      badRequest("Custom provider base URL must use https:// in production");
    }
    if (
      host === "localhost" ||
      host.endsWith(".localhost") ||
      host.endsWith(".local") ||
      host.endsWith(".internal") ||
      isPrivateOrReservedIp(bareHost)
    ) {
      badRequest("Provider base URL cannot target loopback or private network addresses");
    }
  }

  return parsed.toString().replace(/\/+$/, "");
}

async function assertSafeOutboundUrl(
  url: string | null,
  isProduction = env.NODE_ENV === "production",
): Promise<void> {
  if (!url || !isProduction) return;
  const parsed = new URL(url);
  const host = parsed.hostname.replace(/^\[|\]$/g, "");
  if (isIP(host)) {
    if (isPrivateOrReservedIp(host)) {
      badRequest("Provider base URL cannot target private IP addresses");
    }
    return;
  }
  const records = await lookup(host, { all: true }).catch(() => []);
  for (const record of records) {
    if (isPrivateOrReservedIp(record.address)) {
      badRequest("Provider base URL resolved to a restricted private IP address");
    }
  }
}

export function serverDefaultAvailable(): boolean {
  if (!env.AI_ENABLED) return false;
  if (env.LLM_PROVIDER !== "ollama" && env.LLM_PROVIDER !== "vllm" && !env.LLM_API_KEY) {
    return false;
  }
  return true;
}

export async function loadTenantAiSettingsRow(
  client: pg.PoolClient,
  tenantId: string,
): Promise<AiTenantSettingsRow | null> {
  const res = await client.query<AiTenantSettingsRow>(
    `select * from ai.ai_tenant_settings where tenant_id = $1`,
    [tenantId],
  );
  return res.rows[0] ?? null;
}

export async function getTenantAiSettingsView(
  client: pg.PoolClient,
  tenantId: string,
): Promise<AiTenantSettingsView> {
  const row = await loadTenantAiSettingsRow(client, tenantId);
  return {
    ai_enabled: row?.ai_enabled ?? false,
    provider: row?.provider ?? "gemini",
    model: row?.model ?? "gemini-3.5-flash-lite",
    base_url: row?.base_url ?? null,
    embedding_model: row?.embedding_model ?? null,
    has_api_key: Boolean(row?.encrypted_api_key),
    key_last4: row?.key_last4 ?? null,
    default_mode: row?.default_mode ?? "triage",
    auto_triage_on_create: row?.auto_triage_on_create ?? false,
    max_runs_per_hour: row?.max_runs_per_hour ?? env.AI_MAX_RUNS_PER_HOUR,
    daily_token_cap: row?.daily_token_cap ?? env.AI_DAILY_TOKEN_CAP,
    server_default_available: serverDefaultAvailable(),
    server_default_provider: env.LLM_PROVIDER,
    server_default_model: env.LLM_MODEL,
    updated_at: row ? row.updated_at.toISOString() : null,
  };
}

export type UpsertTenantAiSettingsInput = {
  aiEnabled: boolean;
  provider: LLMProviderType;
  model: string;
  baseUrl?: string | null;
  embeddingModel?: string | null;
  apiKey?: string;
  clearApiKey?: boolean;
  defaultMode: "triage" | "full";
  autoTriageOnCreate: boolean;
  maxRunsPerHour: number;
  dailyTokenCap: number;
};

export async function upsertTenantAiSettings(
  client: pg.PoolClient,
  input: {
    tenantId: string;
    userId: string;
    role: Role;
    correlationId: string;
    settings: UpsertTenantAiSettingsInput;
  },
): Promise<AiTenantSettingsView> {
  if (input.role !== "tenant_admin") {
    forbidden("Only tenant administrators can update workspace AI settings");
  }

  const existing = await loadTenantAiSettingsRow(client, input.tenantId);
  const safeBaseUrl = validateProviderBaseUrl(input.settings.baseUrl);
  const embeddingModel = input.settings.embeddingModel?.trim() || null;

  let encryptedKey = existing?.encrypted_api_key ?? null;
  let keyLast4 = existing?.key_last4 ?? null;
  let keyRotated = false;

  if (input.settings.clearApiKey) {
    encryptedKey = null;
    keyLast4 = null;
    keyRotated = true;
  } else if (input.settings.apiKey?.trim()) {
    const cleanKey = input.settings.apiKey.trim();
    if (cleanKey.length < 8) {
      badRequest("API key must be at least 8 characters");
    }
    encryptedKey = encryptApiKey(cleanKey);
    keyLast4 = cleanKey.slice(-4);
    keyRotated = true;
  }

  const needsKey = input.settings.provider !== "ollama" && input.settings.provider !== "vllm";
  if (input.settings.aiEnabled && needsKey && !encryptedKey) {
    badRequest(`An API key is required to enable ${input.settings.provider}`);
  }

  await client.query(
    `insert into ai.ai_tenant_settings
      (tenant_id, ai_enabled, provider, model, base_url, embedding_model, encrypted_api_key,
       key_last4, default_mode, auto_triage_on_create, max_runs_per_hour, daily_token_cap, updated_by)
     values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13)
     on conflict (tenant_id) do update set
       ai_enabled = excluded.ai_enabled,
       provider = excluded.provider,
       model = excluded.model,
       base_url = excluded.base_url,
       embedding_model = excluded.embedding_model,
       encrypted_api_key = excluded.encrypted_api_key,
       key_last4 = excluded.key_last4,
       default_mode = excluded.default_mode,
       auto_triage_on_create = excluded.auto_triage_on_create,
       max_runs_per_hour = excluded.max_runs_per_hour,
       daily_token_cap = excluded.daily_token_cap,
       updated_by = excluded.updated_by,
       updated_at = now()`,
    [
      input.tenantId,
      input.settings.aiEnabled,
      input.settings.provider,
      input.settings.model.trim(),
      safeBaseUrl,
      embeddingModel,
      encryptedKey,
      keyLast4,
      input.settings.defaultMode,
      input.settings.autoTriageOnCreate,
      input.settings.maxRunsPerHour,
      input.settings.dailyTokenCap,
      input.userId,
    ],
  );

  await writeAudit(
    client,
    input.tenantId,
    { id: input.userId, role: input.role },
    "ai.settings_updated",
    "ai_tenant_settings",
    input.tenantId,
    existing
      ? {
          ai_enabled: existing.ai_enabled,
          provider: existing.provider,
          model: existing.model,
          default_mode: existing.default_mode,
          auto_triage_on_create: existing.auto_triage_on_create,
        }
      : null,
    {
      ai_enabled: input.settings.aiEnabled,
      provider: input.settings.provider,
      model: input.settings.model.trim(),
      default_mode: input.settings.defaultMode,
      auto_triage_on_create: input.settings.autoTriageOnCreate,
      key_updated: keyRotated,
    },
    input.correlationId,
  );

  return getTenantAiSettingsView(client, input.tenantId);
}

export type ResolvedTenantAiRuntime = {
  enabled: boolean;
  source: "override" | "tenant_byok" | "server_default" | "disabled";
  provider: LLMProvider | null;
  embeddingProvider: EmbeddingProvider | null;
  providerName: string;
  model: string;
  defaultMode: "triage" | "full";
  autoTriageOnCreate: boolean;
  maxRunsPerHour: number;
  dailyTokenCap: number;
};

export async function resolveTenantAiRuntime(
  client: pg.PoolClient,
  tenantId: string,
  overrides: { aiProvider?: LLMProvider; embeddingProvider?: EmbeddingProvider } = {},
): Promise<ResolvedTenantAiRuntime> {
  const row = await loadTenantAiSettingsRow(client, tenantId);
  const defaultMode = row?.default_mode ?? "triage";
  const autoTriageOnCreate = row?.auto_triage_on_create ?? false;
  const maxRunsPerHour = row?.max_runs_per_hour ?? env.AI_MAX_RUNS_PER_HOUR;
  const dailyTokenCap = row?.daily_token_cap ?? env.AI_DAILY_TOKEN_CAP;

  if (overrides.aiProvider) {
    return {
      enabled: true,
      source: "override",
      provider: overrides.aiProvider,
      embeddingProvider: overrides.embeddingProvider ?? null,
      providerName: overrides.aiProvider.providerName,
      model: overrides.aiProvider.model,
      defaultMode,
      autoTriageOnCreate,
      maxRunsPerHour,
      dailyTokenCap,
    };
  }

  // 1. Prefer tenant BYOK configuration when enabled
  if (row?.ai_enabled) {
    const needsKey = row.provider !== "ollama" && row.provider !== "vllm";
    const apiKey = row.encrypted_api_key ? decryptApiKey(row.encrypted_api_key) : undefined;
    if (!needsKey || apiKey) {
      await assertSafeOutboundUrl(row.base_url);
      const provider = createLLMProvider({
        provider: row.provider,
        baseUrl: row.base_url ?? undefined,
        apiKey,
        model: row.model,
      });
      const embModel = row.embedding_model ?? defaultEmbeddingModel(row.provider);
      const embeddingProvider =
        overrides.embeddingProvider ??
        (embModel
          ? createEmbeddingProvider({
              provider: row.provider,
              baseUrl: row.base_url ?? undefined,
              apiKey,
              model: embModel,
            })
          : null);
      return {
        enabled: true,
        source: "tenant_byok",
        provider,
        embeddingProvider,
        providerName: provider.providerName,
        model: provider.model,
        defaultMode,
        autoTriageOnCreate,
        maxRunsPerHour,
        dailyTokenCap,
      };
    }
  }

  // 2. Fallback to server-level default provider if configured
  if (serverDefaultAvailable()) {
    const provider = createLLMProvider({
      provider: env.LLM_PROVIDER,
      baseUrl: env.LLM_BASE_URL,
      apiKey: env.LLM_API_KEY,
      model: env.LLM_MODEL,
    });
    const embModel = env.EMBEDDING_MODEL ?? defaultEmbeddingModel(env.LLM_PROVIDER);
    const embeddingProvider =
      overrides.embeddingProvider ??
      (embModel
        ? createEmbeddingProvider({
            provider: env.LLM_PROVIDER,
            baseUrl: env.LLM_BASE_URL,
            apiKey: env.LLM_API_KEY,
            model: embModel,
          })
        : null);
    return {
      enabled: true,
      source: "server_default",
      provider,
      embeddingProvider,
      providerName: provider.providerName,
      model: provider.model,
      defaultMode,
      autoTriageOnCreate,
      maxRunsPerHour,
      dailyTokenCap,
    };
  }

  return {
    enabled: false,
    source: "disabled",
    provider: null,
    embeddingProvider: overrides.embeddingProvider ?? null,
    providerName: row?.provider ?? env.LLM_PROVIDER,
    model: row?.model ?? env.LLM_MODEL,
    defaultMode,
    autoTriageOnCreate,
    maxRunsPerHour,
    dailyTokenCap,
  };
}

export async function testTenantAiConnection(
  client: pg.PoolClient,
  input: {
    tenantId: string;
    role: Role;
    provider: LLMProviderType;
    model: string;
    baseUrl?: string | null;
    apiKey?: string;
    providerOverride?: LLMProvider;
  },
): Promise<{ ok: boolean; provider: string; model: string; latencyMs: number; error?: string }> {
  if (input.role !== "tenant_admin") {
    forbidden("Only tenant administrators can test workspace AI provider credentials");
  }

  if (input.providerOverride) {
    const started = Date.now();
    await input.providerOverride.complete({
      messages: [{ role: "user", content: 'Reply with JSON {"ok":true}' }],
      maxTokens: 16,
      timeoutMs: 15_000,
      jsonMode: true,
    });
    return {
      ok: true,
      provider: input.providerOverride.providerName,
      model: input.providerOverride.model,
      latencyMs: Date.now() - started,
    };
  }

  const safeBaseUrl = validateProviderBaseUrl(input.baseUrl);
  await assertSafeOutboundUrl(safeBaseUrl);

  let apiKey = input.apiKey?.trim() || undefined;
  if (!apiKey) {
    const existing = await loadTenantAiSettingsRow(client, input.tenantId);
    if (existing?.encrypted_api_key && existing.provider === input.provider) {
      apiKey = decryptApiKey(existing.encrypted_api_key);
    }
  }
  const needsKey = input.provider !== "ollama" && input.provider !== "vllm";
  if (needsKey && !apiKey) {
    badRequest(`Provide an API key to test ${input.provider}`);
  }

  const provider = createLLMProvider({
    provider: input.provider,
    baseUrl: safeBaseUrl ?? undefined,
    apiKey,
    model: input.model.trim(),
  });

  const started = Date.now();
  try {
    await provider.complete({
      messages: [{ role: "user", content: 'Respond with JSON {"ok":true}' }],
      temperature: 0,
      maxTokens: 24,
      timeoutMs: 20_000,
      jsonMode: true,
    });
    return {
      ok: true,
      provider: provider.providerName,
      model: provider.model,
      latencyMs: Date.now() - started,
    };
  } catch (caught) {
    return {
      ok: false,
      provider: provider.providerName,
      model: provider.model,
      latencyMs: Date.now() - started,
      error: caught instanceof Error ? caught.message : String(caught),
    };
  }
}

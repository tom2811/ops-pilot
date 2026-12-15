import { useEffect, useState, type FormEvent } from "react";
import { api, errorMessage, post, put } from "../api.js";
import { ErrorAlert } from "../components.js";
import { Icon, useToast } from "../ui.js";
import type { AiProviderType, AiTenantSettings } from "../types.js";

const PROVIDER_PRESETS: Record<
  AiProviderType,
  {
    label: string;
    defaultModel: string;
    needsKey: boolean;
    keyPlaceholder: string;
    baseUrlPlaceholder: string;
  }
> = {
  gemini: {
    label: "Google Gemini (AI Studio)",
    defaultModel: "gemini-3.5-flash-lite",
    needsKey: true,
    keyPlaceholder: "AIza...",
    baseUrlPlaceholder: "https://generativelanguage.googleapis.com/v1beta/openai",
  },
  groq: {
    label: "Groq Cloud",
    defaultModel: "llama-3.3-70b-versatile",
    needsKey: true,
    keyPlaceholder: "gsk_...",
    baseUrlPlaceholder: "https://api.groq.com/openai/v1",
  },
  openai: {
    label: "OpenAI",
    defaultModel: "gpt-4o-mini",
    needsKey: true,
    keyPlaceholder: "sk-...",
    baseUrlPlaceholder: "https://api.openai.com/v1",
  },
  openrouter: {
    label: "OpenRouter",
    defaultModel: "google/gemini-2.5-flash",
    needsKey: true,
    keyPlaceholder: "sk-or-...",
    baseUrlPlaceholder: "https://openrouter.ai/api/v1",
  },
  ollama: {
    label: "Ollama (self-hosted)",
    defaultModel: "qwen2.5:7b",
    needsKey: false,
    keyPlaceholder: "Not required for local Ollama",
    baseUrlPlaceholder: "http://localhost:11434/v1",
  },
  vllm: {
    label: "vLLM (self-hosted)",
    defaultModel: "meta-llama/Llama-3.1-8B-Instruct",
    needsKey: false,
    keyPlaceholder: "Optional bearer token",
    baseUrlPlaceholder: "https://vllm.example.com/v1",
  },
};

export function AiSettingsSection({
  tenantSlug,
  canManage,
}: {
  tenantSlug: string;
  canManage: boolean;
}) {
  const toast = useToast();
  const [settings, setSettings] = useState<AiTenantSettings | null>(null);
  const [loading, setLoading] = useState(canManage);
  const [error, setError] = useState<string | null>(null);

  const [aiEnabled, setAiEnabled] = useState(false);
  const [provider, setProvider] = useState<AiProviderType>("gemini");
  const [model, setModel] = useState("gemini-3.5-flash-lite");
  const [baseUrl, setBaseUrl] = useState("");
  const [embeddingModel, setEmbeddingModel] = useState("");
  const [apiKey, setApiKey] = useState("");
  const [showKey, setShowKey] = useState(false);
  const [clearApiKey, setClearApiKey] = useState(false);
  const [autoTriage, setAutoTriage] = useState(false);
  const [maxRunsPerHour, setMaxRunsPerHour] = useState("20");
  const [dailyTokenCap, setDailyTokenCap] = useState("250000");

  const [saving, setSaving] = useState(false);
  const [testing, setTesting] = useState(false);
  const [testResult, setTestResult] = useState<{
    ok: boolean;
    message: string;
  } | null>(null);

  useEffect(() => {
    if (!canManage) {
      setLoading(false);
      return;
    }
    let cancelled = false;
    setLoading(true);
    setError(null);
    api<AiTenantSettings>(`/t/${tenantSlug}/ai/settings`)
      .then((next) => {
        if (cancelled) return;
        setSettings(next);
        setAiEnabled(next.ai_enabled);
        setProvider(next.provider);
        setModel(next.model);
        setBaseUrl(next.base_url ?? "");
        setEmbeddingModel(next.embedding_model ?? "");
        setAutoTriage(next.auto_triage_on_create);
        setMaxRunsPerHour(String(next.max_runs_per_hour));
        setDailyTokenCap(String(next.daily_token_cap));
      })
      .catch((caught) => {
        if (!cancelled) setError(errorMessage(caught));
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [tenantSlug, canManage]);

  if (!canManage) {
    return (
      <section className="card" id="ai-assistant">
        <div className="section-heading">
          <div>
            <h2>AI Assistant (BYOK)</h2>
            <p className="muted">
              Bring-your-own-key provider settings for inline ticket triage and draft replies.
            </p>
          </div>
          <span className="badge subtle">Admin only</span>
        </div>
        <p className="muted small">
          AI provider credentials are encrypted per workspace and can only be viewed or configured by Tenant Administrators.
        </p>
      </section>
    );
  }

  const preset = PROVIDER_PRESETS[provider];

  function handleProviderChange(nextProvider: AiProviderType): void {
    const prevDefault = PROVIDER_PRESETS[provider].defaultModel;
    setProvider(nextProvider);
    if (!model.trim() || model === prevDefault) {
      setModel(PROVIDER_PRESETS[nextProvider].defaultModel);
    }
    setTestResult(null);
  }

  async function saveSettings(event: FormEvent): Promise<void> {
    event.preventDefault();
    setSaving(true);
    setError(null);
    setTestResult(null);
    try {
      const updated = await put<AiTenantSettings>(`/t/${tenantSlug}/ai/settings`, {
        aiEnabled,
        provider,
        model: model.trim(),
        baseUrl: baseUrl.trim() || null,
        embeddingModel: embeddingModel.trim() || null,
        ...(apiKey.trim() ? { apiKey: apiKey.trim() } : {}),
        ...(clearApiKey ? { clearApiKey: true } : {}),
        autoTriageOnCreate: autoTriage,
        maxRunsPerHour: Number(maxRunsPerHour) || 20,
        dailyTokenCap: Number(dailyTokenCap) || 250000,
      });
      setSettings(updated);
      setApiKey("");
      setClearApiKey(false);
      setShowKey(false);
      toast.success("AI Assistant settings saved.");
    } catch (caught) {
      setError(errorMessage(caught));
    } finally {
      setSaving(false);
    }
  }

  async function testConnection(): Promise<void> {
    setTesting(true);
    setError(null);
    setTestResult(null);
    try {
      const res = await post<{
        ok: boolean;
        provider: string;
        model: string;
        latencyMs: number;
        error?: string;
      }>(`/t/${tenantSlug}/ai/settings/test`, {
        provider,
        model: model.trim(),
        baseUrl: baseUrl.trim() || null,
        ...(apiKey.trim() ? { apiKey: apiKey.trim() } : {}),
      });
      if (res.ok) {
        setTestResult({
          ok: true,
          message: `Connected to ${res.provider} (${res.model}) in ${res.latencyMs}ms.`,
        });
      } else {
        setTestResult({
          ok: false,
          message: res.error ?? "Connection test failed.",
        });
      }
    } catch (caught) {
      setTestResult({ ok: false, message: errorMessage(caught) });
    } finally {
      setTesting(false);
    }
  }

  return (
    <section className="card" id="ai-assistant">
      <div className="section-heading">
        <div>
          <h2>AI Assistant (BYOK)</h2>
          <p className="muted">
            Connect your own LLM API key for 1-click ticket triage, knowledge base citations, and draft replies. Keys are encrypted at rest with AES-256-GCM.
          </p>
        </div>
        <span className={`badge ${settings?.ai_enabled ? "status-open" : "subtle"}`}>
          {settings?.ai_enabled
            ? "Enabled"
            : settings?.server_default_available
              ? "Server default"
              : "Disabled"}
        </span>
      </div>

      <ErrorAlert message={error} />

      {loading ? (
        <p className="muted small">Loading AI settings...</p>
      ) : (
        <form className="form-grid" onSubmit={(event) => void saveSettings(event)}>
          <label className="check-row span-2">
            <input
              type="checkbox"
              checked={aiEnabled}
              onChange={(event) => setAiEnabled(event.target.checked)}
            />
            Enable workspace AI Assist (BYOK)
          </label>

          <label>
            Provider
            <select
              value={provider}
              onChange={(event) => handleProviderChange(event.target.value as AiProviderType)}
            >
              {(Object.keys(PROVIDER_PRESETS) as AiProviderType[]).map((key) => (
                <option key={key} value={key}>
                  {PROVIDER_PRESETS[key].label}
                </option>
              ))}
            </select>
          </label>

          <label>
            Model
            <input
              value={model}
              onChange={(event) => setModel(event.target.value)}
              placeholder={preset.defaultModel}
              maxLength={120}
              required
            />
          </label>

          <label className="span-2">
            API Key{" "}
            {settings?.has_api_key && !clearApiKey && (
              <span className="muted small mono">
                (saved ending in ····{settings.key_last4})
              </span>
            )}
            <div className="password-field">
              <input
                type={showKey ? "text" : "password"}
                value={apiKey}
                onChange={(event) => {
                  setApiKey(event.target.value);
                  if (clearApiKey) setClearApiKey(false);
                }}
                placeholder={
                  settings?.has_api_key && !clearApiKey
                    ? "Leave blank to keep saved key"
                    : preset.keyPlaceholder
                }
                autoComplete="off"
              />
              <button
                type="button"
                className="password-toggle-btn"
                aria-label={showKey ? "Hide API key" : "Show API key"}
                onClick={() => setShowKey((current) => !current)}
              >
                <Icon name={showKey ? "eyeOff" : "eye"} className="icon-sm" />
              </button>
            </div>
          </label>

          {settings?.has_api_key && !clearApiKey && (
            <div className="span-2">
              <button
                type="button"
                className="button ghost small danger"
                onClick={() => {
                  setClearApiKey(true);
                  setApiKey("");
                }}
              >
                Remove saved key on save
              </button>
            </div>
          )}

          <label>
            Custom base URL (optional)
            <input
              value={baseUrl}
              onChange={(event) => setBaseUrl(event.target.value)}
              placeholder={preset.baseUrlPlaceholder}
              maxLength={400}
            />
          </label>

          <label>
            Embedding model override (optional)
            <input
              value={embeddingModel}
              onChange={(event) => setEmbeddingModel(event.target.value)}
              placeholder="Default for provider"
              maxLength={120}
            />
          </label>

          <label>
            Max assists per hour
            <input
              type="number"
              min={1}
              max={500}
              value={maxRunsPerHour}
              onChange={(event) => setMaxRunsPerHour(event.target.value)}
              required
            />
          </label>

          <label>
            Daily token cap
            <input
              type="number"
              min={1000}
              max={50000000}
              value={dailyTokenCap}
              onChange={(event) => setDailyTokenCap(event.target.value)}
              required
            />
          </label>

          <label className="check-row span-2">
            <input
              type="checkbox"
              checked={autoTriage}
              onChange={(event) => setAutoTriage(event.target.checked)}
            />
            Auto-triage new tickets on creation (runs asynchronously in the background)
          </label>

          {testResult && (
            <div
              className={`callout span-2 ${testResult.ok ? "success" : "danger"}`}
              role={testResult.ok ? "status" : "alert"}
            >
              <strong>{testResult.ok ? "Connection verified" : "Connection failed"}</strong>
              <p>{testResult.message}</p>
            </div>
          )}

          <div className="form-actions span-2">
            <button type="submit" className="button" disabled={saving}>
              {saving ? "Saving..." : "Save AI settings"}
            </button>
            <button
              type="button"
              className="button secondary"
              disabled={testing || !model.trim()}
              onClick={() => void testConnection()}
            >
              {testing ? "Testing..." : "Test connection"}
            </button>
            {settings?.server_default_available && !aiEnabled && (
              <span className="muted small">
                Server fallback active ({settings.server_default_provider} / {settings.server_default_model})
              </span>
            )}
          </div>
        </form>
      )}
    </section>
  );
}

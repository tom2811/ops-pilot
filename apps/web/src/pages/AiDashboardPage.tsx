import { type FormEvent, useEffect, useState } from "react";
import { Link, useParams } from "react-router-dom";
import { api, errorMessage, formatDate, humanize, post, put } from "../api.js";
import { useAuth } from "../auth.js";
import { EmptyState, ErrorAlert, PageHeader, PageSkeleton } from "../components.js";
import { Icon } from "../ui.js";
import type { AiDashboardMetrics, AiProviderType, AiTenantSettings } from "../types.js";

const PROVIDER_DEFAULTS: Record<AiProviderType, { label: string; model: string; needsKey: boolean; baseUrlHint: string }> = {
  gemini: {
    label: "Google Gemini",
    model: "gemini-2.5-flash",
    needsKey: true,
    baseUrlHint: "Optional custom OpenAI-compatible endpoint",
  },
  groq: {
    label: "Groq",
    model: "llama-3.3-70b-versatile",
    needsKey: true,
    baseUrlHint: "Optional custom endpoint",
  },
  openai: {
    label: "OpenAI",
    model: "gpt-4o-mini",
    needsKey: true,
    baseUrlHint: "Optional custom endpoint",
  },
  openrouter: {
    label: "OpenRouter",
    model: "anthropic/claude-3.5-sonnet",
    needsKey: true,
    baseUrlHint: "Optional custom endpoint",
  },
  ollama: {
    label: "Ollama (Self-hosted)",
    model: "llama3.2:latest",
    needsKey: false,
    baseUrlHint: "https://ollama.your-domain.com",
  },
  vllm: {
    label: "vLLM (Self-hosted)",
    model: "meta-llama/Llama-3.1-8B-Instruct",
    needsKey: false,
    baseUrlHint: "https://vllm.your-domain.com/v1",
  },
};

const KNOWN_DEFAULT_MODELS = new Set(Object.values(PROVIDER_DEFAULTS).map((p) => p.model));

export function AiDashboardPage() {
  const { tenantSlug = "" } = useParams();
  const { memberships } = useAuth();
  const membership = memberships.find((m) => m.slug === tenantSlug);
  const isAdmin = membership?.role === "tenant_admin";

  const [days, setDays] = useState(30);
  const [metrics, setMetrics] = useState<AiDashboardMetrics | null>(null);
  const [settings, setSettings] = useState<AiTenantSettings | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  // BYOK form state
  const [aiEnabled, setAiEnabled] = useState(false);
  const [provider, setProvider] = useState<AiProviderType>("gemini");
  const [model, setModel] = useState("gemini-2.5-flash");
  const [baseUrl, setBaseUrl] = useState("");
  const [apiKeyInput, setApiKeyInput] = useState("");
  const [showApiKey, setShowApiKey] = useState(false);
  const [defaultMode, setDefaultMode] = useState<"triage" | "full">("triage");
  const [autoTriageOnCreate, setAutoTriageOnCreate] = useState(false);
  const [maxRunsPerHour, setMaxRunsPerHour] = useState(10);
  const [dailyTokenCap, setDailyTokenCap] = useState(250000);
  const [savingSettings, setSavingSettings] = useState(false);
  const [testingConnection, setTestingConnection] = useState(false);
  const [settingsNotice, setSettingsNotice] = useState<{ tone: "success" | "error"; text: string } | null>(null);

  function hydrateForm(next: AiTenantSettings): void {
    setSettings(next);
    setAiEnabled(next.ai_enabled);
    setProvider(next.provider);
    setModel(next.model);
    setBaseUrl(next.base_url ?? "");
    setApiKeyInput("");
    setDefaultMode(next.default_mode);
    setAutoTriageOnCreate(next.auto_triage_on_create);
    setMaxRunsPerHour(next.max_runs_per_hour);
    setDailyTokenCap(next.daily_token_cap);
  }

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    setError(null);
    const requests: [Promise<AiDashboardMetrics>, Promise<AiTenantSettings | null>] = [
      api<AiDashboardMetrics>(`/t/${tenantSlug}/ai/dashboard?days=${days}`),
      isAdmin ? api<AiTenantSettings>(`/t/${tenantSlug}/ai/settings`) : Promise.resolve(null),
    ];
    Promise.all(requests)
      .then(([dashRes, settingsRes]) => {
        if (cancelled) return;
        setMetrics(dashRes);
        if (settingsRes) hydrateForm(settingsRes);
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
  }, [tenantSlug, days, isAdmin]);

  function handleProviderChange(nextProvider: AiProviderType): void {
    setProvider(nextProvider);
    if (!model.trim() || KNOWN_DEFAULT_MODELS.has(model.trim())) {
      setModel(PROVIDER_DEFAULTS[nextProvider].model);
    }
    setSettingsNotice(null);
  }

  async function saveSettings(event: FormEvent): Promise<void> {
    event.preventDefault();
    setSavingSettings(true);
    setSettingsNotice(null);
    try {
      const updated = await put<AiTenantSettings>(`/t/${tenantSlug}/ai/settings`, {
        aiEnabled,
        provider,
        model: model.trim(),
        baseUrl: baseUrl.trim() || null,
        ...(apiKeyInput.trim() ? { apiKey: apiKeyInput.trim() } : {}),
        defaultMode,
        autoTriageOnCreate,
        maxRunsPerHour,
        dailyTokenCap,
      });
      hydrateForm(updated);
      setSettingsNotice({ tone: "success", text: "Workspace AI settings saved." });
    } catch (caught) {
      setSettingsNotice({ tone: "error", text: errorMessage(caught) });
    } finally {
      setSavingSettings(false);
    }
  }

  async function clearStoredKey(): Promise<void> {
    if (!settings) return;
    setSavingSettings(true);
    setSettingsNotice(null);
    try {
      const updated = await put<AiTenantSettings>(`/t/${tenantSlug}/ai/settings`, {
        aiEnabled: PROVIDER_DEFAULTS[provider].needsKey ? false : aiEnabled,
        provider,
        model: model.trim(),
        baseUrl: baseUrl.trim() || null,
        clearApiKey: true,
        defaultMode,
        autoTriageOnCreate,
        maxRunsPerHour,
        dailyTokenCap,
      });
      hydrateForm(updated);
      setSettingsNotice({ tone: "success", text: "Stored API key removed." });
    } catch (caught) {
      setSettingsNotice({ tone: "error", text: errorMessage(caught) });
    } finally {
      setSavingSettings(false);
    }
  }

  async function testConnection(): Promise<void> {
    setTestingConnection(true);
    setSettingsNotice(null);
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
        ...(apiKeyInput.trim() ? { apiKey: apiKeyInput.trim() } : {}),
      });
      if (res.ok) {
        setSettingsNotice({
          tone: "success",
          text: `Connected to ${res.provider} / ${res.model} in ${res.latencyMs} ms.`,
        });
      } else {
        setSettingsNotice({
          tone: "error",
          text: res.error || "Connection test failed.",
        });
      }
    } catch (caught) {
      setSettingsNotice({ tone: "error", text: errorMessage(caught) });
    } finally {
      setTestingConnection(false);
    }
  }

  const providerMeta = PROVIDER_DEFAULTS[provider];

  return (
    <div className="stack-lg">
      <PageHeader
        eyebrow="Insights"
        title="AI Operations"
        actions={
          <div className="ai-panel-actions" role="group" aria-label="Telemetry period">
            {[7, 30, 90].map((d) => (
              <button
                key={d}
                type="button"
                className={`button small ${days === d ? "" : "secondary"}`}
                aria-pressed={days === d}
                onClick={() => setDays(d)}
              >
                {d}d
              </button>
            ))}
          </div>
        }
      >
        <p className="muted">
          Track AI investigation accuracy, token usage, approvals, and workspace BYOK provider settings.
        </p>
      </PageHeader>

      <ErrorAlert message={error} />

      {loading || !metrics ? (
        <PageSkeleton rows={5} cols={4} label="Loading AI telemetry" />
      ) : (
        <>
          <section className="stat-grid">
            <div className="stat-card">
              <span>Investigations ({metrics.periodDays}d)</span>
              <strong>{metrics.summary.total_runs}</strong>
              <small>
                {metrics.summary.completed_runs} completed / {metrics.summary.awaiting_approval_runs}{" "}
                awaiting approval
              </small>
            </div>
            <div className="stat-card">
              <span>Human accuracy</span>
              <strong>
                {metrics.summary.human_accuracy_percent !== null
                  ? `${metrics.summary.human_accuracy_percent}%`
                  : "-"}
              </strong>
              <small>
                {metrics.summary.helpful_runs} helpful / {metrics.summary.inaccurate_runs}{" "}
                inaccurate
              </small>
            </div>
            <div className="stat-card">
              <span>Avg duration</span>
              <strong>{metrics.summary.avg_duration_ms.toLocaleString()} ms</strong>
              <small>Avg LLM latency: {metrics.summary.avg_llm_latency_ms} ms</small>
            </div>
            <div className="stat-card">
              <span>Token usage</span>
              <strong>{metrics.summary.total_tokens.toLocaleString()}</strong>
              <small className="mono">Est. ${metrics.summary.estimated_cost_usd.toFixed(4)}</small>
            </div>
            <div className="stat-card">
              <span>Human approvals</span>
              <strong>{metrics.summary.pending_approvals} pending</strong>
              <small>
                {metrics.summary.executed_approvals} executed / {metrics.summary.rejected_approvals}{" "}
                rejected
              </small>
            </div>
            <div className="stat-card">
              <span>RAG knowledge</span>
              <strong>{metrics.summary.indexed_documents} docs</strong>
              <small>
                {metrics.summary.knowledge_chunks} chunks ({metrics.summary.embedded_chunks}{" "}
                vectors)
              </small>
            </div>
          </section>

          {isAdmin && settings && (
            <section className="card stack">
              <div className="section-heading">
                <div>
                  <h2>Workspace AI provider (BYOK)</h2>
                  <p className="muted small">
                    API keys are encrypted with AES-256-GCM at rest and scoped to this tenant via PostgreSQL RLS.
                  </p>
                </div>
                <span
                  className={`badge ${
                    settings.ai_enabled
                      ? "sla-met"
                      : settings.server_default_available
                        ? "subtle"
                        : "sla-at_risk"
                  }`}
                >
                  {settings.ai_enabled
                    ? "BYOK active"
                    : settings.server_default_available
                      ? "Using server default"
                      : "Not configured"}
                </span>
              </div>

              <form className="stack" onSubmit={(event) => void saveSettings(event)}>
                <label className="ai-step-main" style={{ cursor: "pointer" }}>
                  <input
                    type="checkbox"
                    checked={aiEnabled}
                    onChange={(event) => setAiEnabled(event.target.checked)}
                    style={{ width: "auto" }}
                  />
                  <span>Enable custom workspace AI provider (BYOK)</span>
                </label>

                <div className="ai-meta-grid">
                  <label>
                    Provider
                    <select
                      value={provider}
                      onChange={(event) => handleProviderChange(event.target.value as AiProviderType)}
                    >
                      {(Object.keys(PROVIDER_DEFAULTS) as AiProviderType[]).map((key) => (
                        <option key={key} value={key}>
                          {PROVIDER_DEFAULTS[key].label}
                        </option>
                      ))}
                    </select>
                  </label>

                  <label>
                    Model
                    <input
                      type="text"
                      value={model}
                      onChange={(event) => setModel(event.target.value)}
                      placeholder={providerMeta.model}
                      required
                    />
                  </label>

                  <label>
                    {providerMeta.needsKey ? "API key" : "API key (optional)"}
                    <div className="password-field">
                      <input
                        type={showApiKey ? "text" : "password"}
                        autoComplete="off"
                        value={apiKeyInput}
                        onChange={(event) => setApiKeyInput(event.target.value)}
                        placeholder={
                          settings.has_api_key
                            ? `Stored key ending in ....${settings.key_last4 ?? ""} (leave blank to keep)`
                            : providerMeta.needsKey
                              ? "Paste provider API key"
                              : "Not required for local Ollama/vLLM"
                        }
                      />
                      <button
                        type="button"
                        className="password-toggle-btn"
                        aria-label={showApiKey ? "Hide API key" : "Show API key"}
                        aria-pressed={showApiKey}
                        onClick={() => setShowApiKey((prev) => !prev)}
                      >
                        <Icon name={showApiKey ? "eyeOff" : "eye"} className="icon-sm" />
                      </button>
                    </div>
                  </label>

                  <label>
                    Base URL {providerMeta.needsKey ? "(optional)" : ""}
                    <input
                      type="url"
                      value={baseUrl}
                      onChange={(event) => setBaseUrl(event.target.value)}
                      placeholder={providerMeta.baseUrlHint}
                    />
                  </label>

                  <label>
                    Default analysis depth
                    <select
                      value={defaultMode}
                      onChange={(event) => setDefaultMode(event.target.value as "triage" | "full")}
                    >
                      <option value="triage">Fast (Triage + RAG)</option>
                      <option value="full">Deep (Multi-Agent)</option>
                    </select>
                  </label>

                  <label>
                    Max AI runs / hour
                    <input
                      type="number"
                      min={1}
                      max={500}
                      value={maxRunsPerHour}
                      onChange={(event) => setMaxRunsPerHour(Number(event.target.value) || 10)}
                    />
                  </label>

                  <label>
                    Daily token cap
                    <input
                      type="number"
                      min={1000}
                      max={50000000}
                      step={10000}
                      value={dailyTokenCap}
                      onChange={(event) => setDailyTokenCap(Number(event.target.value) || 250000)}
                    />
                  </label>
                </div>

                <label className="ai-step-main" style={{ cursor: "pointer" }}>
                  <input
                    type="checkbox"
                    checked={autoTriageOnCreate}
                    onChange={(event) => setAutoTriageOnCreate(event.target.checked)}
                    style={{ width: "auto" }}
                  />
                  <span>
                    Auto-triage new tickets on creation (runs Fast Triage + RAG in the background)
                  </span>
                </label>

                {settingsNotice && (
                  <div
                    role={settingsNotice.tone === "error" ? "alert" : "status"}
                    className={settingsNotice.tone === "success" ? "callout success" : "alert error"}
                  >
                    {settingsNotice.text}
                  </div>
                )}

                <div className="ai-panel-actions">
                  <button type="submit" className="button small" disabled={savingSettings}>
                    {savingSettings ? "Saving..." : "Save settings"}
                  </button>
                  <button
                    type="button"
                    className="button secondary small"
                    disabled={testingConnection || !model.trim()}
                    onClick={() => void testConnection()}
                  >
                    {testingConnection ? "Testing..." : "Test connection"}
                  </button>
                  {settings.has_api_key && (
                    <button
                      type="button"
                      className="button ghost small"
                      disabled={savingSettings}
                      onClick={() => void clearStoredKey()}
                    >
                      Remove stored key
                    </button>
                  )}
                </div>

                {!aiEnabled && settings.server_default_available && (
                  <p className="muted small">
                    Fallback active: server default ({settings.server_default_provider} /{" "}
                    {settings.server_default_model}) will handle runs until BYOK is enabled.
                  </p>
                )}
              </form>
            </section>
          )}

          <section className="card stack">
            <h2>Critic evaluation quality</h2>
            <div className="ai-chip-row">
              <span className="badge sla-met">Approved: {metrics.evaluations.approved}</span>
              <span className="badge sla-at_risk">Revised: {metrics.evaluations.revise}</span>
              <span className="badge sla-breached">
                Insufficient evidence: {metrics.evaluations.insufficient_evidence}
              </span>
              <span className="badge subtle">
                Avg confidence: {Math.round(metrics.evaluations.avg_confidence * 100)}%
              </span>
              <span className="badge subtle">
                Avg evidence sufficiency:{" "}
                {Math.round(metrics.evaluations.avg_evidence_sufficiency * 100)}%
              </span>
            </div>
          </section>

          <section className="card">
            <h2>Model usage by provider</h2>
            {metrics.by_model.length === 0 ? (
              <EmptyState title="No model calls recorded">
                Model token and latency telemetry appears here after your first AI investigation.
              </EmptyState>
            ) : (
              <div className="table-wrap">
                <table>
                  <thead>
                    <tr>
                      <th>Provider</th>
                      <th>Model</th>
                      <th>Calls</th>
                      <th>Input tokens</th>
                      <th>Output tokens</th>
                      <th>Avg latency</th>
                      <th>Est. cost</th>
                    </tr>
                  </thead>
                  <tbody>
                    {metrics.by_model.map((row) => (
                      <tr key={`${row.provider}-${row.model}`}>
                        <td className="mono">{row.provider}</td>
                        <td className="mono">{row.model}</td>
                        <td>{row.calls}</td>
                        <td className="mono">{row.input_tokens.toLocaleString()}</td>
                        <td className="mono">{row.output_tokens.toLocaleString()}</td>
                        <td className="mono">{row.avg_latency_ms} ms</td>
                        <td className="mono">${row.estimated_cost_usd.toFixed(4)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </section>

          {metrics.recent_runs.length > 0 && (
            <section className="card">
              <h2>Recent investigations</h2>
              <div className="table-wrap">
                <table>
                  <thead>
                    <tr>
                      <th>Ticket</th>
                      <th>Status</th>
                      <th>Severity</th>
                      <th>Tokens</th>
                      <th>Started</th>
                    </tr>
                  </thead>
                  <tbody>
                    {metrics.recent_runs.map((run) => (
                      <tr key={run.id}>
                        <td>
                          <Link to={`/t/${tenantSlug}/tickets/${run.ticket_id}`}>
                            {run.ticket_number} - {run.ticket_subject}
                          </Link>
                        </td>
                        <td>
                          <span className="badge subtle">{humanize(run.status)}</span>
                        </td>
                        <td>{run.severity ? humanize(run.severity) : "-"}</td>
                        <td className="mono">{run.tokens_used.toLocaleString()}</td>
                        <td className="small muted">{formatDate(run.created_at)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </section>
          )}
        </>
      )}
    </div>
  );
}

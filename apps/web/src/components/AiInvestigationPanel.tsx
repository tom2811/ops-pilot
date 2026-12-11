import { useEffect, useState } from "react";
import { api, errorMessage, formatDate, humanize, post } from "../api.js";
import { EmptyState, ErrorAlert } from "../components.js";
import type { AiRun, AiRunDetail, AiStatus } from "../types.js";

function severityTone(severity: string): string {
  switch (severity) {
    case "critical":
      return "priority-red";
    case "high":
      return "priority-orange";
    case "medium":
      return "priority-amber";
    default:
      return "priority-gray";
  }
}

function runStatusTone(status: AiRun["status"]): string {
  switch (status) {
    case "completed":
      return "sla-met";
    case "failed":
    case "budget_exceeded":
      return "sla-breached";
    case "awaiting_approval":
      return "sla-at_risk";
    default:
      return "subtle";
  }
}

export function AiInvestigationPanel({
  tenantSlug,
  ticketId,
}: {
  tenantSlug: string;
  ticketId: string;
}) {
  const [aiStatus, setAiStatus] = useState<AiStatus | null>(null);
  const [runs, setRuns] = useState<AiRun[]>([]);
  const [selectedRunId, setSelectedRunId] = useState<string | null>(null);
  const [detail, setDetail] = useState<AiRunDetail | null>(null);
  const [loading, setLoading] = useState(true);
  const [starting, setStarting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [showTimeline, setShowTimeline] = useState(true);

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    setError(null);
    Promise.all([
      api<AiStatus>(`/t/${tenantSlug}/ai/status`),
      api<{ items: AiRun[] }>(`/t/${tenantSlug}/tickets/${ticketId}/ai/runs`),
    ])
      .then(([statusData, runsData]) => {
        if (cancelled) return;
        setAiStatus(statusData);
        setRuns(runsData.items);
        const latest = runsData.items[0]?.id ?? null;
        setSelectedRunId(latest);
        if (!latest) setDetail(null);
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
  }, [tenantSlug, ticketId]);

  useEffect(() => {
    if (!selectedRunId) return;
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | null = null;

    async function fetchDetail(): Promise<void> {
      try {
        const res = await api<AiRunDetail>(`/t/${tenantSlug}/ai/runs/${selectedRunId}`);
        if (cancelled) return;
        setDetail(res);
        setRuns((prev) =>
          prev.map((item) => (item.id === res.run.id ? res.run : item)),
        );
        if (res.run.status === "queued" || res.run.status === "running") {
          timer = setTimeout(() => void fetchDetail(), 2000);
        }
      } catch (caught) {
        if (!cancelled) setError(errorMessage(caught));
      }
    }

    void fetchDetail();
    return () => {
      cancelled = true;
      if (timer) clearTimeout(timer);
    };
  }, [tenantSlug, selectedRunId]);

  async function triggerRun(): Promise<void> {
    setStarting(true);
    setError(null);
    try {
      const res = await post<{ run: AiRun }>(`/t/${tenantSlug}/tickets/${ticketId}/ai/investigations`, {});
      setRuns((prev) => [res.run, ...prev.filter((r) => r.id !== res.run.id)]);
      setSelectedRunId(res.run.id);
      setDetail({ run: res.run, steps: [], tool_executions: [], model_usage: [] });
    } catch (caught) {
      setError(errorMessage(caught));
    } finally {
      setStarting(false);
    }
  }

  const activeRun = detail?.run ?? runs[0] ?? null;
  const isRunning = activeRun?.status === "queued" || activeRun?.status === "running";
  const triage = activeRun?.triage_output ?? null;
  const citations = activeRun?.final_output?.retrieved_knowledge ?? [];
  const totalTokens =
    detail?.model_usage.reduce((acc, u) => acc + u.input_tokens + u.output_tokens, 0) ??
    activeRun?.budget?.tokensUsed ??
    0;
  const totalLatencyMs = detail?.steps.reduce((acc, s) => acc + s.duration_ms, 0) ?? 0;

  return (
    <section className="card ai-panel">
      <div className="section-heading">
        <div>
          <h2>AI investigation</h2>
          {aiStatus && (
            <span className="muted small">
              {aiStatus.enabled
                ? `${aiStatus.provider} / ${aiStatus.model}`
                : "Not configured on API server"}
            </span>
          )}
        </div>
        <div className="ai-panel-actions">
          {runs.length > 1 && (
            <select
              className="ai-run-select"
              aria-label="Select AI run"
              value={selectedRunId ?? ""}
              onChange={(event) => setSelectedRunId(event.target.value)}
            >
              {runs.map((run, idx) => (
                <option key={run.id} value={run.id}>
                  Run #{runs.length - idx} ({humanize(run.status)})
                </option>
              ))}
            </select>
          )}
          <button
            type="button"
            className="button secondary small"
            disabled={starting || isRunning || !aiStatus?.enabled}
            onClick={() => void triggerRun()}
          >
            {starting || isRunning ? "Investigating..." : "Run AI triage"}
          </button>
        </div>
      </div>

      <ErrorAlert message={error} />

      {loading ? (
        <p className="muted small">Loading AI runs...</p>
      ) : !aiStatus?.enabled && !activeRun ? (
        <p className="muted small">
          Set <span className="mono">AI_ENABLED=true</span> and an OpenAI-compatible provider
          (Gemini, Groq, Ollama, or vLLM) on the API service to enable autonomous incident triage.
        </p>
      ) : !activeRun ? (
        <EmptyState title="No AI investigation yet">
          Run triage to classify severity, extract symptoms from ticket logs, and plan specialist steps.
        </EmptyState>
      ) : (
        <div className="stack">
          <div className="ai-status-bar">
            <span className={`badge ${runStatusTone(activeRun.status)}`}>
              {humanize(activeRun.status)}
            </span>
            {activeRun.current_node && isRunning && (
              <span className="muted small mono">node: {activeRun.current_node}</span>
            )}
            {totalTokens > 0 && (
              <span className="muted small mono">{totalTokens.toLocaleString()} tokens</span>
            )}
            {totalLatencyMs > 0 && (
              <span className="muted small mono">{totalLatencyMs} ms</span>
            )}
            <span className="muted small">{formatDate(activeRun.created_at)}</span>
          </div>

          {activeRun.error && <ErrorAlert message={activeRun.error} />}

          {triage && (
            <div className="ai-triage-body">
              <div className="ai-chip-row">
                <span className={`badge ${severityTone(triage.severity)}`}>
                  Severity: {humanize(triage.severity)}
                </span>
                <span className="badge subtle">Category: {triage.categoryKey}</span>
                <span className="badge subtle">Priority: {triage.prioritySuggestion}</span>
                <span className="badge subtle">
                  Confidence: {Math.round(triage.confidence * 100)}%
                </span>
              </div>

              <div className="ai-summary-block">
                <p>{triage.summary}</p>
                <p className="muted small">{triage.reasoning}</p>
              </div>

              <div className="ai-meta-grid">
                {triage.affectedComponents.length > 0 && (
                  <div>
                    <p className="ai-subhead">Affected components</p>
                    <div className="ai-chip-row">
                      {triage.affectedComponents.map((item) => (
                        <span key={item} className="ai-chip">
                          {item}
                        </span>
                      ))}
                    </div>
                  </div>
                )}

                {triage.symptoms.length > 0 && (
                  <div>
                    <p className="ai-subhead">Symptoms</p>
                    <ul className="ai-bullet-list">
                      {triage.symptoms.map((item) => (
                        <li key={item}>{item}</li>
                      ))}
                    </ul>
                  </div>
                )}

                {triage.missingInformation.length > 0 && (
                  <div>
                    <p className="ai-subhead">Missing information</p>
                    <ul className="ai-bullet-list">
                      {triage.missingInformation.map((item) => (
                        <li key={item}>{item}</li>
                      ))}
                    </ul>
                  </div>
                )}

                {triage.recommendedNextAgents.length > 0 && (
                  <div>
                    <p className="ai-subhead">Recommended next agents</p>
                    <div className="ai-chip-row">
                      {triage.recommendedNextAgents.map((agent) => (
                        <span key={agent} className="ai-chip mono">
                          {agent}
                        </span>
                      ))}
                    </div>
                  </div>
                )}
              </div>

              {citations.length > 0 && (
                <div>
                  <p className="ai-subhead">Supporting knowledge & citations</p>
                  <div className="kb-citation-list">
                    {citations.map((item) => (
                      <div key={item.chunkId} className="kb-citation-card">
                        <div className="ai-step-main">
                          <span className="badge subtle mono">{item.citationKey}</span>
                          <strong>{item.documentTitle}</strong>
                          {item.sectionTitle && <span className="muted small">/ {item.sectionTitle}</span>}
                          <span className="badge subtle">{humanize(item.sourceType)}</span>
                          <span className="muted small mono">v{item.documentVersion}</span>
                        </div>
                        <p className="small muted">{item.content.slice(0, 320)}</p>
                      </div>
                    ))}
                  </div>
                </div>
              )}
            </div>
          )}

          {detail && (detail.steps.length > 0 || detail.tool_executions.length > 0) && (
            <div className="ai-timeline-section">
              <button
                type="button"
                className="button ghost small"
                onClick={() => setShowTimeline((prev) => !prev)}
              >
                {showTimeline ? "Hide execution timeline" : "Show execution timeline"} (
                {detail.steps.length} steps)
              </button>

              {showTimeline && (
                <div className="ai-step-list">
                  {detail.steps.map((step) => (
                    <div key={step.id} className="ai-step-row">
                      <div className="ai-step-main">
                        <span className="mono small">#{step.step_index + 1}</span>
                        <strong>{step.node_name}</strong>
                        <span className={`badge ${step.status === "completed" ? "sla-met" : "sla-breached"}`}>
                          {step.status}
                        </span>
                      </div>
                      <div className="ai-step-meta muted small mono">
                        <span>{step.duration_ms} ms</span>
                        {step.input_tokens + step.output_tokens > 0 && (
                          <span>
                            {step.input_tokens} in / {step.output_tokens} out
                          </span>
                        )}
                      </div>
                      {step.error && <p className="danger small">{step.error}</p>}
                    </div>
                  ))}
                </div>
              )}
            </div>
          )}
        </div>
      )}
    </section>
  );
}

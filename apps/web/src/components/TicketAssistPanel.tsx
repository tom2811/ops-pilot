import { useEffect, useState } from "react";
import { Link } from "react-router-dom";
import { api, errorMessage, formatDate, humanize, post } from "../api.js";
import { ErrorAlert } from "../components.js";
import { Icon, useToast } from "../ui.js";
import type { AiStatus, AiTicketAssist, Priority } from "../types.js";

function severityClass(severity: string): string {
  if (severity === "critical" || severity === "high") return "sla-breached";
  if (severity === "medium") return "sla-warning";
  return "subtle";
}

function buildInternalNote(assist: AiTicketAssist): string {
  const res = assist.result;
  if (!res) return "";
  const lines = [
    `AI Triage Summary (${res.severity.toUpperCase()}, ${Math.round(res.confidence * 100)}% confidence):`,
    res.summary,
  ];
  if (res.nextSteps.length > 0) {
    lines.push("", "Suggested next steps:", ...res.nextSteps.map((step) => `- ${step}`));
  }
  if (res.missingInformation.length > 0) {
    lines.push("", "Missing information to verify:", ...res.missingInformation.map((item) => `- ${item}`));
  }
  return lines.join("\n");
}

export function TicketAssistPanel({
  tenantSlug,
  ticketId,
  canManageAi,
  currentPriorityKey,
  availablePriorities,
  onInsertReply,
  onApplyPriority,
}: {
  tenantSlug: string;
  ticketId: string;
  canManageAi: boolean;
  currentPriorityKey: string;
  availablePriorities: Priority[];
  onInsertReply: (body: string, internal: boolean) => void;
  onApplyPriority: (priorityId: string, priorityLabel: string) => Promise<void>;
}) {
  const toast = useToast();
  const [status, setStatus] = useState<AiStatus | null>(null);
  const [assists, setAssists] = useState<AiTicketAssist[]>([]);
  const [selectedId, setSelectedId] = useState<string>("");
  const [loading, setLoading] = useState(true);
  const [running, setRunning] = useState(false);
  const [applyingPriority, setApplyingPriority] = useState(false);
  const [ratingBusy, setRatingBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    setError(null);
    Promise.all([
      api<AiStatus>(`/t/${tenantSlug}/ai/status`),
      api<{ items: AiTicketAssist[] }>(`/t/${tenantSlug}/tickets/${ticketId}/ai/assists`),
    ])
      .then(([nextStatus, nextAssists]) => {
        if (cancelled) return;
        setStatus(nextStatus);
        setAssists(nextAssists.items);
        setSelectedId(nextAssists.items[0]?.id ?? "");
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

  if (loading) return null;

  if (!status?.enabled && assists.length === 0) {
    if (!canManageAi) return null;
    return (
      <section className="card">
        <div className="section-heading" style={{ marginBottom: 0 }}>
          <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
            <Icon name="ai" className="icon-sm" />
            <h2>AI Assist</h2>
            <span className="badge subtle">Disabled</span>
          </div>
          <Link to={`/t/${tenantSlug}/admin#ai-assistant`} className="button ghost small">
            Configure provider
          </Link>
        </div>
      </section>
    );
  }

  const active = assists.find((item) => item.id === selectedId) ?? assists[0] ?? null;
  const result = active?.result ?? null;
  const suggestedPriority = result
    ? availablePriorities.find((p) => p.key === result.prioritySuggestion)
    : undefined;
  const canApplySuggestedPriority = Boolean(
    suggestedPriority && suggestedPriority.key !== currentPriorityKey,
  );

  async function runAssist(): Promise<void> {
    setRunning(true);
    setError(null);
    try {
      const response = await post<{ assist: AiTicketAssist; deduped: boolean }>(
        `/t/${tenantSlug}/tickets/${ticketId}/ai/assist`,
        {},
      );
      setAssists((prev) => [
        response.assist,
        ...prev.filter((item) => item.id !== response.assist.id),
      ]);
      setSelectedId(response.assist.id);
      toast.success("AI Assist ready.");
    } catch (caught) {
      setError(errorMessage(caught));
    } finally {
      setRunning(false);
    }
  }

  async function rateAssist(feedback: "helpful" | "inaccurate"): Promise<void> {
    if (!active) return;
    setRatingBusy(true);
    setError(null);
    try {
      const res = await post<{ assist: AiTicketAssist }>(
        `/t/${tenantSlug}/ai/assists/${active.id}/feedback`,
        { feedback },
      );
      setAssists((prev) => prev.map((item) => (item.id === res.assist.id ? res.assist : item)));
      toast.success(feedback === "helpful" ? "Marked helpful." : "Marked inaccurate.");
    } catch (caught) {
      setError(errorMessage(caught));
    } finally {
      setRatingBusy(false);
    }
  }

  async function handleApplyPriority(): Promise<void> {
    if (!suggestedPriority) return;
    setApplyingPriority(true);
    setError(null);
    try {
      await onApplyPriority(suggestedPriority.id, suggestedPriority.label);
    } catch (caught) {
      setError(errorMessage(caught));
    } finally {
      setApplyingPriority(false);
    }
  }

  return (
    <section className="card">
      <div className="section-heading">
        <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
          <Icon name="ai" className="icon-sm" />
          <h2>AI Assist</h2>
          {active?.trigger_source === "auto" && <span className="badge subtle">Auto-triage</span>}
          {active && (
            <span className="muted small mono">
              {active.model} · {(active.latency_ms / 1000).toFixed(1)}s
            </span>
          )}
        </div>
        <div className="ai-panel-actions">
          {assists.length > 1 && (
            <select
              aria-label="Select AI assist run"
              className="ai-run-select"
              value={active?.id ?? ""}
              onChange={(event) => setSelectedId(event.target.value)}
            >
              {assists.map((item, idx) => (
                <option key={item.id} value={item.id}>
                  #{assists.length - idx} · {formatDate(item.created_at)}
                </option>
              ))}
            </select>
          )}
          {status?.enabled && (
            <button
              type="button"
              className={active ? "button secondary small" : "button small"}
              disabled={running}
              onClick={() => void runAssist()}
            >
              {running ? "Analyzing..." : active ? "Refresh assist" : "AI Assist"}
            </button>
          )}
        </div>
      </div>

      <ErrorAlert message={error} />

      {!active ? (
        <p className="muted small">
          Summarize this ticket, pull matching knowledge base articles, and draft a reply ready for review.
        </p>
      ) : active.status === "failed" ? (
        <ErrorAlert message={active.error ?? "AI Assist failed to complete."} />
      ) : result ? (
        <div className="ai-triage-body">
          <div className="ai-status-bar">
            <span className={`badge ${severityClass(result.severity)}`}>
              Severity: {result.severity}
            </span>
            <span className="badge subtle">
              Priority: {suggestedPriority?.label ?? result.prioritySuggestion}
            </span>
            <span className="badge subtle">Category: {humanize(result.categoryKey)}</span>
            <span className="muted small mono">
              {Math.round(result.confidence * 100)}% confidence
            </span>
          </div>

          <div className="ai-summary-block">
            <p className="prose">{result.summary}</p>
          </div>

          {(result.nextSteps.length > 0 || result.missingInformation.length > 0) && (
            <div className="ai-meta-grid">
              {result.nextSteps.length > 0 && (
                <div>
                  <p className="ai-subhead">Recommended next steps</p>
                  <ul className="ai-bullet-list">
                    {result.nextSteps.map((step, idx) => (
                      <li key={idx}>{step}</li>
                    ))}
                  </ul>
                </div>
              )}
              {result.missingInformation.length > 0 && (
                <div>
                  <p className="ai-subhead">Missing details</p>
                  <ul className="ai-bullet-list">
                    {result.missingInformation.map((item, idx) => (
                      <li key={idx}>{item}</li>
                    ))}
                  </ul>
                </div>
              )}
            </div>
          )}

          <div className="ai-draft-box">
            <p className="ai-subhead">Draft reply</p>
            <p className="prose">{result.draftReply}</p>
            <div className="ai-panel-actions" style={{ marginTop: 8 }}>
              <button
                type="button"
                className="button small"
                onClick={() => onInsertReply(result.draftReply, false)}
              >
                Insert draft reply
              </button>
              <button
                type="button"
                className="button secondary small"
                onClick={() => onInsertReply(buildInternalNote(active), true)}
              >
                Insert internal note
              </button>
              {canApplySuggestedPriority && suggestedPriority && (
                <button
                  type="button"
                  className="button secondary small"
                  disabled={applyingPriority}
                  onClick={() => void handleApplyPriority()}
                >
                  {applyingPriority
                    ? "Updating..."
                    : `Apply priority (${suggestedPriority.label})`}
                </button>
              )}
            </div>
          </div>

          {active.citations.length > 0 && (
            <details>
              <summary className="small muted" style={{ cursor: "pointer" }}>
                Related knowledge ({active.citations.length})
              </summary>
              <div className="kb-citation-list" style={{ marginTop: 8 }}>
                {active.citations.map((hit) => (
                  <div key={hit.chunkId} className="kb-citation-card">
                    <div className="ai-step-main">
                      <span className="badge subtle mono">{hit.citationKey}</span>
                      <strong>{hit.documentTitle}</strong>
                      {hit.sectionTitle && <span className="muted small">/ {hit.sectionTitle}</span>}
                      <span className="badge subtle">{humanize(hit.sourceType)}</span>
                    </div>
                    <p className="small muted">
                      {hit.content.length > 260 ? `${hit.content.slice(0, 260)}...` : hit.content}
                    </p>
                  </div>
                ))}
              </div>
            </details>
          )}

          <div className="ai-feedback-bar">
            <span className="muted small">Was this assist helpful?</span>
            <div className="ai-panel-actions">
              <button
                type="button"
                className={`button small ${active.human_feedback === "helpful" ? "" : "ghost"}`}
                aria-pressed={active.human_feedback === "helpful"}
                disabled={ratingBusy}
                onClick={() => void rateAssist("helpful")}
              >
                Helpful
              </button>
              <button
                type="button"
                className={`button small ${active.human_feedback === "inaccurate" ? "danger" : "ghost"}`}
                aria-pressed={active.human_feedback === "inaccurate"}
                disabled={ratingBusy}
                onClick={() => void rateAssist("inaccurate")}
              >
                Inaccurate
              </button>
            </div>
          </div>
        </div>
      ) : null}
    </section>
  );
}

import { useEffect, useState } from "react";
import { api, errorMessage, formatDate, humanize, post } from "../api.js";
import { EmptyState, ErrorAlert } from "../components.js";
import type { AiApproval, AiEvaluation, AiRun, AiRunDetail, AiStatus } from "../types.js";

function severityTone(severity: string): string {
  switch (severity) {
    case "critical":
      return "priority-red";
    case "high":
      return "priority-orange";
    case "medium":
      return "priority-orange";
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

function verdictTone(verdict: AiEvaluation["verdict"]): string {
  if (verdict === "approved") return "sla-met";
  if (verdict === "revise") return "sla-at_risk";
  return "sla-breached";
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
  const [showDetails, setShowDetails] = useState(false);
  const [decidingId, setDecidingId] = useState<string | null>(null);
  const [submittingFeedback, setSubmittingFeedback] = useState(false);
  const [runMode, setRunMode] = useState<"full" | "triage">("triage");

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
        setRunMode(statusData.default_mode ?? "triage");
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
        setRuns((prev) => prev.map((item) => (item.id === res.run.id ? res.run : item)));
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
      const res = await post<{ run: AiRun }>(
        `/t/${tenantSlug}/tickets/${ticketId}/ai/investigations`,
        { mode: runMode },
      );
      setRuns((prev) => [res.run, ...prev.filter((r) => r.id !== res.run.id)]);
      setSelectedRunId(res.run.id);
      setDetail({
        run: res.run,
        steps: [],
        tool_executions: [],
        model_usage: [],
        plans: [],
        plan_tasks: [],
        evaluations: [],
        a2a_tasks: [],
        a2a_messages: [],
        run_memories: [],
        approvals: [],
      });
    } catch (caught) {
      setError(errorMessage(caught));
    } finally {
      setStarting(false);
    }
  }

  async function handleApprovalDecision(
    approval: AiApproval,
    decision: "approve" | "reject",
  ): Promise<void> {
    setDecidingId(approval.id);
    setError(null);
    try {
      await post<{ approval: AiApproval }>(
        `/t/${tenantSlug}/ai/approvals/${approval.id}/decision`,
        { decision },
      );
      if (selectedRunId) {
        const refreshed = await api<AiRunDetail>(`/t/${tenantSlug}/ai/runs/${selectedRunId}`);
        setDetail(refreshed);
        setRuns((prev) => prev.map((item) => (item.id === refreshed.run.id ? refreshed.run : item)));
      }
    } catch (caught) {
      setError(errorMessage(caught));
    } finally {
      setDecidingId(null);
    }
  }

  async function handleFeedback(feedback: "helpful" | "inaccurate"): Promise<void> {
    if (!activeRun) return;
    setSubmittingFeedback(true);
    setError(null);
    try {
      await post<{ run: AiRun; memoryPromoted: boolean }>(
        `/t/${tenantSlug}/ai/runs/${activeRun.id}/feedback`,
        { feedback },
      );
      const refreshed = await api<AiRunDetail>(`/t/${tenantSlug}/ai/runs/${activeRun.id}`);
      setDetail(refreshed);
      setRuns((prev) => prev.map((item) => (item.id === refreshed.run.id ? refreshed.run : item)));
    } catch (caught) {
      setError(errorMessage(caught));
    } finally {
      setSubmittingFeedback(false);
    }
  }

  const activeRun = detail?.run ?? runs[0] ?? null;
  const isRunning = activeRun?.status === "queued" || activeRun?.status === "running";
  const triage = activeRun?.triage_output ?? null;
  const citations = activeRun?.final_output?.retrieved_knowledge ?? [];
  const recalledMemories = activeRun?.final_output?.retrieved_memories ?? [];
  const diagnosis = activeRun?.final_output?.diagnosis ?? null;
  const plans = detail?.plans ?? [];
  const planTasks = detail?.plan_tasks ?? [];
  const evaluations = detail?.evaluations ?? [];
  const a2aMessages = detail?.a2a_messages ?? [];
  const runMemories = detail?.run_memories ?? [];
  const approvals = detail?.approvals ?? [];
  const latestEvaluation = evaluations.at(-1) ?? null;
  const latestPlan = plans.at(-1) ?? null;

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
                ? `${aiStatus.provider} / ${aiStatus.model}${aiStatus.source === "tenant_byok" ? " (BYOK)" : ""}`
                : "Not configured for this workspace"}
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
          <select
            className="ai-run-select"
            aria-label="Investigation depth"
            value={runMode}
            disabled={starting || isRunning}
            onChange={(event) => setRunMode(event.target.value as "full" | "triage")}
          >
            <option value="triage">Fast (Triage + RAG)</option>
            <option value="full">Deep (Multi-Agent)</option>
          </select>
          <button
            type="button"
            className="button secondary small"
            disabled={starting || isRunning || !aiStatus?.enabled}
            onClick={() => void triggerRun()}
          >
            {starting || isRunning ? "Investigating..." : "Run AI analysis"}
          </button>
        </div>
      </div>

      <ErrorAlert message={error} />

      {loading ? (
        <p className="muted small">Loading AI runs...</p>
      ) : !aiStatus?.enabled && !activeRun ? (
        <p className="muted small">
          AI assistance is not configured for this workspace yet. A tenant administrator can connect
          a BYOK provider (Gemini, Groq, OpenAI, OpenRouter, Ollama, or vLLM) under AI Operations.
        </p>
      ) : !activeRun ? (
        <EmptyState title="No AI analysis yet">
          Run Fast (Triage + RAG) for a quick classification and runbook lookup, or Deep
          (Multi-Agent) for a full specialist investigation and proposed actions.
        </EmptyState>
      ) : (
        <div className="stack">
          <div className="ai-status-bar">
            <span className={`badge ${runStatusTone(activeRun.status)}`}>
              {humanize(activeRun.status)}
            </span>
            {activeRun.trigger_source === "outbox" && (
              <span className="badge subtle">Auto-triage</span>
            )}
            {latestEvaluation && (
              <span className={`badge ${verdictTone(latestEvaluation.verdict)}`}>
                Critic: {humanize(latestEvaluation.verdict)} (
                {Math.round(Number(latestEvaluation.evidence_sufficiency) * 100)}% evidence)
              </span>
            )}
            {activeRun.human_feedback === "helpful" && (
              <span className="badge sla-met">Verified helpful</span>
            )}
            {activeRun.human_feedback === "inaccurate" && (
              <span className="badge sla-breached">Marked inaccurate</span>
            )}
            {activeRun.current_node && isRunning && (
              <span className="muted small mono">step: {activeRun.current_node}</span>
            )}
            {totalTokens > 0 && (
              <span className="muted small mono">{totalTokens.toLocaleString()} tokens</span>
            )}
            {totalLatencyMs > 0 && (
              <span className="muted small mono">{totalLatencyMs} ms</span>
            )}
            <span className="muted small">{formatDate(activeRun.created_at)}</span>
          </div>

          {isRunning && (
            <div className="ai-live-banner" role="status" aria-live="polite">
              <span className="ai-live-dot" aria-hidden="true" />
              <span>
                Running AI analysis
                {activeRun.current_node ? ` - ${humanize(activeRun.current_node)}` : "..."}
              </span>
            </div>
          )}

          {activeRun.error && <ErrorAlert message={activeRun.error} />}

          {diagnosis && (
            <div className="ai-diagnosis-card">
              <div className="ai-step-main">
                <p className="ai-subhead" style={{ marginBottom: 0 }}>
                  Root cause diagnosis
                </p>
                <span className="badge subtle">
                  Confidence: {Math.round(diagnosis.confidence * 100)}%
                </span>
              </div>
              <p className="ai-root-cause">{diagnosis.rootCause}</p>
              <p className="muted small">{diagnosis.impactAssessment}</p>

              <div className="ai-meta-grid">
                {diagnosis.recommendedActions.length > 0 && (
                  <div>
                    <p className="ai-subhead">Recommended corrective actions</p>
                    <ul className="ai-bullet-list">
                      {diagnosis.recommendedActions.map((item) => (
                        <li key={item}>{item}</li>
                      ))}
                    </ul>
                  </div>
                )}

                {diagnosis.supportingEvidence.length > 0 && (
                  <div>
                    <p className="ai-subhead">Supporting evidence</p>
                    <ul className="ai-bullet-list">
                      {diagnosis.supportingEvidence.map((item) => (
                        <li key={item}>{item}</li>
                      ))}
                    </ul>
                  </div>
                )}

                {diagnosis.alternativeHypotheses.length > 0 && (
                  <div>
                    <p className="ai-subhead">Alternative hypotheses</p>
                    <ul className="ai-bullet-list">
                      {diagnosis.alternativeHypotheses.map((item) => (
                        <li key={item}>{item}</li>
                      ))}
                    </ul>
                  </div>
                )}
              </div>

              {latestEvaluation && (
                <div className="ai-critic-note">
                  <span className="small">
                    <strong>Critic evaluation (iter #{latestEvaluation.iteration}):</strong>{" "}
                    {latestEvaluation.feedback}
                  </span>
                </div>
              )}
            </div>
          )}

          {approvals.length > 0 && (
            <div className="stack">
              <p className="ai-subhead" style={{ marginBottom: 0 }}>
                Proposed resolution actions (human approval gate)
              </p>
              <div className="kb-citation-list">
                {approvals.map((item) => (
                  <div key={item.id} className="kb-citation-card">
                    <div className="ai-step-main">
                      <span className="badge subtle mono">{item.action_type}</span>
                      <span
                        className={`badge ${
                          item.risk_level === "high"
                            ? "priority-red"
                            : item.risk_level === "medium"
                              ? "priority-orange"
                              : "subtle"
                        }`}
                      >
                        {item.risk_level} risk
                      </span>
                      <span
                        className={`badge ${
                          item.status === "executed"
                            ? "sla-met"
                            : item.status === "rejected" || item.status === "failed"
                              ? "sla-breached"
                              : "sla-at_risk"
                        }`}
                      >
                        {humanize(item.status)}
                      </span>
                    </div>
                    <strong className="small">{item.title}</strong>
                    <p className="small muted">{item.rationale}</p>
                    {typeof item.payload.body === "string" && (
                      <p className="small mono">{item.payload.body.slice(0, 260)}</p>
                    )}
                    {typeof item.payload.priorityKey === "string" && (
                      <p className="small mono">Target priority: {item.payload.priorityKey}</p>
                    )}
                    {typeof item.payload.teamKey === "string" && (
                      <p className="small mono">Target team: {item.payload.teamKey}</p>
                    )}
                    {item.status === "pending" && (
                      <div className="ai-panel-actions" style={{ marginTop: 4 }}>
                        <button
                          type="button"
                          className="button small"
                          disabled={decidingId === item.id}
                          onClick={() => void handleApprovalDecision(item, "approve")}
                        >
                          {decidingId === item.id ? "Applying..." : "Approve & execute"}
                        </button>
                        <button
                          type="button"
                          className="button secondary small"
                          disabled={decidingId === item.id}
                          onClick={() => void handleApprovalDecision(item, "reject")}
                        >
                          Reject
                        </button>
                      </div>
                    )}
                  </div>
                ))}
              </div>
            </div>
          )}

          {latestPlan && (
            <div className="stack">
              <div className="ai-summary-block">
                <div className="ai-step-main">
                  <p className="ai-subhead" style={{ marginBottom: 0 }}>
                    Investigation plan (v{latestPlan.version})
                  </p>
                  <span className="badge subtle">{humanize(latestPlan.status)}</span>
                </div>
                <p className="small">{latestPlan.objective}</p>
                <p className="muted small">{latestPlan.strategy}</p>
                {latestPlan.revision_reason && (
                  <p className="small warning">
                    Revision reason: {latestPlan.revision_reason}
                  </p>
                )}
              </div>

              {planTasks.length > 0 && (
                <div className="ai-specialist-grid">
                  {planTasks.map((task) => (
                    <div key={task.id} className="kb-citation-card">
                      <div className="ai-step-main">
                        <span className="badge subtle mono">{task.assigned_agent}</span>
                        <span
                          className={`badge ${task.status === "completed" ? "sla-met" : "sla-breached"}`}
                        >
                          {task.status}
                        </span>
                        {task.output && (
                          <span className="muted small mono">
                            {Math.round(task.output.confidence * 100)}%
                          </span>
                        )}
                      </div>
                      <strong className="small">{task.title}</strong>
                      {task.output ? (
                        <>
                          <p className="small">{task.output.hypothesis}</p>
                          {task.output.findings.length > 0 && (
                            <ul className="ai-bullet-list">
                              {task.output.findings.map((f) => (
                                <li key={f}>{f}</li>
                              ))}
                            </ul>
                          )}
                          {task.output.supportingCitations.length > 0 && (
                            <div className="ai-chip-row">
                              {task.output.supportingCitations.map((c) => (
                                <span key={c} className="ai-chip mono">
                                  {c}
                                </span>
                              ))}
                            </div>
                          )}
                        </>
                      ) : (
                        task.error && <p className="danger small">{task.error}</p>
                      )}
                    </div>
                  ))}
                </div>
              )}
            </div>
          )}

          {triage && (
            <div className="ai-triage-body">
              <div className="ai-chip-row">
                <span className={`badge ${severityTone(triage.severity)}`}>
                  Severity: {humanize(triage.severity)}
                </span>
                <span className="badge subtle">Category: {triage.categoryKey}</span>
                <span className="badge subtle">Priority: {triage.prioritySuggestion}</span>
                <span className="badge subtle">
                  Triage confidence: {Math.round(triage.confidence * 100)}%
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
                          {item.sectionTitle && (
                            <span className="muted small">/ {item.sectionTitle}</span>
                          )}
                          <span className="badge subtle">{humanize(item.sourceType)}</span>
                          <span className="muted small mono">v{item.documentVersion}</span>
                        </div>
                        <p className="small muted">{item.content.slice(0, 320)}</p>
                      </div>
                    ))}
                  </div>
                </div>
              )}

              {(recalledMemories.length > 0 || runMemories.length > 0) && (
                <div>
                  <p className="ai-subhead">Related past tickets & context</p>
                  <div className="kb-citation-list">
                    {recalledMemories.map((mem) => (
                      <div key={`recalled-${mem.id}`} className="kb-citation-card">
                        <div className="ai-step-main">
                          <span className="badge subtle mono">
                            Recalled {humanize(mem.layer)}
                          </span>
                          <strong>{mem.title}</strong>
                          <span className="muted small mono">
                            {Math.round(mem.confidence * 100)}%
                          </span>
                        </div>
                        <p className="small muted">{mem.summary.slice(0, 280)}</p>
                      </div>
                    ))}
                    {runMemories.map((mem) => (
                      <div key={`written-${mem.id}`} className="kb-citation-card">
                        <div className="ai-step-main">
                          <span className="badge sla-met mono">
                            Verified {humanize(mem.memory_layer)}
                          </span>
                          <strong>{mem.title}</strong>
                          <span className="muted small mono">
                            {Math.round(Number(mem.confidence) * 100)}%
                          </span>
                        </div>
                        <p className="small muted">{mem.summary.slice(0, 280)}</p>
                      </div>
                    ))}
                  </div>
                </div>
              )}
            </div>
          )}

          {(activeRun.status === "completed" || activeRun.status === "awaiting_approval") && (
            <div className="ai-timeline-section">
              <div className="ai-step-main">
                <span className="muted small">Was this analysis accurate?</span>
                <button
                  type="button"
                  className={`button small ${activeRun.human_feedback === "helpful" ? "" : "secondary"}`}
                  aria-pressed={activeRun.human_feedback === "helpful"}
                  disabled={submittingFeedback}
                  onClick={() => void handleFeedback("helpful")}
                >
                  {activeRun.human_feedback === "helpful"
                    ? "Helpful (saved)"
                    : "Helpful (verify & save)"}
                </button>
                <button
                  type="button"
                  className={`button small ${activeRun.human_feedback === "inaccurate" ? "danger" : "secondary"}`}
                  aria-pressed={activeRun.human_feedback === "inaccurate"}
                  disabled={submittingFeedback}
                  onClick={() => void handleFeedback("inaccurate")}
                >
                  {activeRun.human_feedback === "inaccurate" ? "Marked inaccurate" : "Inaccurate"}
                </button>
              </div>
            </div>
          )}

          {detail &&
            (detail.steps.length > 0 ||
              detail.tool_executions.length > 0 ||
              a2aMessages.length > 0) && (
              <div className="ai-timeline-section">
                <button
                  type="button"
                  className="button ghost small"
                  onClick={() => setShowDetails((prev) => !prev)}
                >
                  {showDetails ? "Hide execution details" : "Show execution details"} (
                  {detail.steps.length} steps
                  {a2aMessages.length > 0 ? `, ${a2aMessages.length} messages` : ""})
                </button>

                {showDetails && (
                  <div className="stack">
                    {detail.steps.length > 0 && (
                      <div className="ai-step-list">
                        {detail.steps.map((step) => (
                          <div key={step.id} className="ai-step-row">
                            <div className="ai-step-main">
                              <span className="mono small">#{step.step_index + 1}</span>
                              <strong>{step.node_name}</strong>
                              <span className="badge subtle mono">{step.agent_key}</span>
                              <span
                                className={`badge ${step.status === "completed" ? "sla-met" : "sla-breached"}`}
                              >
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

                    {a2aMessages.length > 0 && (
                      <div className="ai-step-list">
                        <p className="ai-subhead" style={{ marginBottom: 0 }}>
                          Signed agent messages ({a2aMessages.length})
                        </p>
                        {a2aMessages.map((msg) => (
                          <div key={msg.id} className="ai-step-row">
                            <div className="ai-step-main">
                              <span className="badge subtle mono">{msg.message_type}</span>
                              <span className="mono small">
                                {msg.sender_agent} -&gt; {msg.recipient_agent}
                              </span>
                              {msg.result_status && (
                                <span
                                  className={`badge ${msg.result_status === "failed" || msg.result_status === "timed_out" ? "sla-breached" : "sla-met"}`}
                                >
                                  {msg.result_status}
                                </span>
                              )}
                            </div>
                            <div className="ai-step-meta muted small mono">
                              <span>HMAC: {msg.auth_signature.slice(0, 12)}...</span>
                            </div>
                          </div>
                        ))}
                      </div>
                    )}
                  </div>
                )}
              </div>
            )}
        </div>
      )}
    </section>
  );
}

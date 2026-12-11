import { useEffect, useState } from "react";
import { Link, useParams } from "react-router-dom";
import { api, errorMessage, formatDate, humanize, patch } from "../api.js";
import { useAuth } from "../auth.js";
import { EmptyState, ErrorAlert, PageSkeleton } from "../components.js";
import type { AiAgentDefinition, AiDashboardMetrics } from "../types.js";

export function AiDashboardPage() {
  const { tenantSlug = "" } = useParams();
  const { memberships } = useAuth();
  const membership = memberships.find((m) => m.slug === tenantSlug);
  const isAdmin = membership?.role === "tenant_admin";

  const [days, setDays] = useState(30);
  const [metrics, setMetrics] = useState<AiDashboardMetrics | null>(null);
  const [agents, setAgents] = useState<AiAgentDefinition[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [togglingKey, setTogglingKey] = useState<string | null>(null);

  async function load(periodDays: number): Promise<void> {
    setLoading(true);
    setError(null);
    try {
      const [dashRes, agentsRes] = await Promise.all([
        api<AiDashboardMetrics>(`/t/${tenantSlug}/ai/dashboard?days=${periodDays}`),
        api<{ items: AiAgentDefinition[] }>(`/t/${tenantSlug}/ai/agents`),
      ]);
      setMetrics(dashRes);
      setAgents(agentsRes.items);
    } catch (caught) {
      setError(errorMessage(caught));
    } finally {
      setLoading(false);
    }
  }

  useEffect(() => {
    void load(days);
  }, [tenantSlug, days]);

  async function toggleAgent(agent: AiAgentDefinition): Promise<void> {
    setTogglingKey(agent.agent_key);
    setError(null);
    try {
      const res = await patch<{ agent: AiAgentDefinition }>(
        `/t/${tenantSlug}/ai/agents/${agent.agent_key}`,
        { isActive: !agent.is_active },
      );
      setAgents((prev) =>
        prev.map((a) => (a.agent_key === agent.agent_key ? res.agent : a)),
      );
    } catch (caught) {
      setError(errorMessage(caught));
    } finally {
      setTogglingKey(null);
    }
  }

  return (
    <div className="stack">
      <div className="page-header">
        <div>
          <h1>AI Operations & Evaluation</h1>
          <p className="muted">
            Monitor multi-agent investigations, model usage, critic evaluations, and agent controls.
          </p>
        </div>
        <div className="ai-panel-actions">
          {[7, 30, 90].map((d) => (
            <button
              key={d}
              type="button"
              className={`button small ${days === d ? "" : "secondary"}`}
              onClick={() => setDays(d)}
            >
              {d}d
            </button>
          ))}
        </div>
      </div>

      <ErrorAlert message={error} />

      {loading || !metrics ? (
        <PageSkeleton rows={5} cols={4} label="Loading AI telemetry" />
      ) : (
        <>
          <div className="kpi-grid">
            <div className="card kpi-card">
              <span className="muted small">Investigations ({metrics.periodDays}d)</span>
              <strong>{metrics.summary.total_runs}</strong>
              <span className="muted small">
                {metrics.summary.completed_runs} completed / {metrics.summary.awaiting_approval_runs}{" "}
                awaiting approval
              </span>
            </div>
            <div className="card kpi-card">
              <span className="muted small">Avg duration</span>
              <strong>{metrics.summary.avg_duration_ms.toLocaleString()} ms</strong>
              <span className="muted small">
                Avg LLM latency: {metrics.summary.avg_llm_latency_ms} ms
              </span>
            </div>
            <div className="card kpi-card">
              <span className="muted small">Token usage</span>
              <strong>{metrics.summary.total_tokens.toLocaleString()}</strong>
              <span className="muted small mono">
                Est. ${metrics.summary.estimated_cost_usd.toFixed(4)}
              </span>
            </div>
            <div className="card kpi-card">
              <span className="muted small">Human approvals</span>
              <strong>{metrics.summary.pending_approvals} pending</strong>
              <span className="muted small">
                {metrics.summary.executed_approvals} executed / {metrics.summary.rejected_approvals}{" "}
                rejected
              </span>
            </div>
            <div className="card kpi-card">
              <span className="muted small">RAG knowledge</span>
              <strong>{metrics.summary.indexed_documents} docs</strong>
              <span className="muted small">
                {metrics.summary.knowledge_chunks} chunks ({metrics.summary.embedded_chunks}{" "}
                vectors)
              </span>
            </div>
            <div className="card kpi-card">
              <span className="muted small">Operational memory</span>
              <strong>
                {metrics.summary.memories.semantic + metrics.summary.memories.episodic} stored
              </strong>
              <span className="muted small">
                {metrics.summary.memories.semantic} semantic / {metrics.summary.memories.episodic}{" "}
                episodic
              </span>
            </div>
          </div>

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

          <section className="card stack">
            <h2>Model usage by provider</h2>
            {metrics.by_model.length === 0 ? (
              <EmptyState title="No model calls recorded">
                Model token and latency telemetry appears here after your first AI investigation.
              </EmptyState>
            ) : (
              <div className="table-wrap">
                <table className="table">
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

          <section className="card stack">
            <h2>Agent performance</h2>
            {metrics.by_agent.length === 0 ? (
              <EmptyState title="No agent executions yet">
                Per-agent success rate, latency, and token budgets appear once investigations run.
              </EmptyState>
            ) : (
              <div className="table-wrap">
                <table className="table">
                  <thead>
                    <tr>
                      <th>Agent</th>
                      <th>Executions</th>
                      <th>Success rate</th>
                      <th>Avg duration</th>
                      <th>Tokens</th>
                    </tr>
                  </thead>
                  <tbody>
                    {metrics.by_agent.map((row) => (
                      <tr key={row.agent_key}>
                        <td className="mono">{row.agent_key}</td>
                        <td>{row.executions}</td>
                        <td>
                          <span
                            className={`badge ${row.success_rate >= 90 ? "sla-met" : "sla-at_risk"}`}
                          >
                            {row.success_rate}%
                          </span>
                        </td>
                        <td className="mono">{row.avg_duration_ms} ms</td>
                        <td className="mono">{row.total_tokens.toLocaleString()}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </section>

          <section className="card stack">
            <h2>Agent registry & permissions</h2>
            <div className="table-wrap">
              <table className="table">
                <thead>
                  <tr>
                    <th>Agent</th>
                    <th>Responsibility</th>
                    <th>Allowed tools</th>
                    <th>Status</th>
                    {isAdmin && <th>Action</th>}
                  </tr>
                </thead>
                <tbody>
                  {agents.map((agent) => (
                    <tr key={agent.id}>
                      <td>
                        <strong>{agent.display_name}</strong>
                        <div className="muted small mono">{agent.agent_key}</div>
                      </td>
                      <td className="small">{agent.role_description}</td>
                      <td>
                        <div className="ai-chip-row">
                          {agent.allowed_tools.map((t) => (
                            <span key={t} className="ai-chip mono">
                              {t}
                            </span>
                          ))}
                        </div>
                      </td>
                      <td>
                        <span className={`badge ${agent.is_active ? "sla-met" : "subtle"}`}>
                          {agent.is_active ? "Active" : "Disabled"}
                        </span>
                      </td>
                      {isAdmin && (
                        <td>
                          <button
                            type="button"
                            className="button secondary small"
                            disabled={togglingKey === agent.agent_key}
                            onClick={() => void toggleAgent(agent)}
                          >
                            {agent.is_active ? "Disable" : "Enable"}
                          </button>
                        </td>
                      )}
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </section>

          {metrics.recent_runs.length > 0 && (
            <section className="card stack">
              <h2>Recent investigations</h2>
              <div className="table-wrap">
                <table className="table">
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

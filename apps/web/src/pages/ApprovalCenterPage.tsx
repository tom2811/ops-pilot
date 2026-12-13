import { useEffect, useState } from "react";
import { Link, useParams } from "react-router-dom";
import { api, errorMessage, formatDate, humanize, post } from "../api.js";
import { EmptyState, ErrorAlert, PageHeader, PageSkeleton } from "../components.js";
import { useToast } from "../ui.js";
import type { AiApproval } from "../types.js";

function renderActionSummary(payload: Record<string, unknown>): string[] {
  const lines: string[] = [];
  if (typeof payload.priorityKey === "string") lines.push(`Target priority: ${payload.priorityKey}`);
  if (typeof payload.teamKey === "string") lines.push(`Target team: ${payload.teamKey}`);
  if (typeof payload.body === "string") lines.push(payload.body);
  return lines;
}

export function ApprovalCenterPage() {
  const { tenantSlug = "" } = useParams();
  const toast = useToast();
  const [items, setItems] = useState<AiApproval[]>([]);
  const [filter, setFilter] = useState<"pending" | "all">("pending");
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [notes, setNotes] = useState<Record<string, string>>({});

  async function load(activeFilter: "pending" | "all"): Promise<void> {
    setLoading(true);
    setError(null);
    try {
      const qs = activeFilter === "pending" ? "?status=pending" : "";
      const res = await api<{ items: AiApproval[] }>(`/t/${tenantSlug}/ai/approvals${qs}`);
      setItems(res.items);
    } catch (caught) {
      setError(errorMessage(caught));
    } finally {
      setLoading(false);
    }
  }

  useEffect(() => {
    void load(filter);
  }, [tenantSlug, filter]);

  async function decide(id: string, decision: "approve" | "reject"): Promise<void> {
    setBusyId(id);
    setError(null);
    try {
      await post<{ approval: AiApproval }>(`/t/${tenantSlug}/ai/approvals/${id}/decision`, {
        decision,
        note: notes[id]?.trim() || undefined,
      });
      toast.success(decision === "approve" ? "Action approved and executed." : "Action rejected.");
      await load(filter);
    } catch (caught) {
      setError(errorMessage(caught));
    } finally {
      setBusyId(null);
    }
  }

  return (
    <div className="stack-lg">
      <PageHeader
        eyebrow="Workspace"
        title="Approval Center"
        actions={
          <div className="ai-panel-actions" role="group" aria-label="Approval filter">
            <button
              type="button"
              className={`button small ${filter === "pending" ? "" : "secondary"}`}
              aria-pressed={filter === "pending"}
              onClick={() => setFilter("pending")}
            >
              Pending
            </button>
            <button
              type="button"
              className={`button small ${filter === "all" ? "" : "secondary"}`}
              aria-pressed={filter === "all"}
              onClick={() => setFilter("all")}
            >
              All history
            </button>
          </div>
        }
      >
        <p className="muted">
          Review and authorize allowlisted AI resolution actions before they modify tickets.
        </p>
      </PageHeader>

      <ErrorAlert message={error} />

      {loading ? (
        <PageSkeleton rows={4} cols={4} label="Loading approvals" />
      ) : items.length === 0 ? (
        <div className="card">
          <EmptyState
            title={filter === "pending" ? "No pending approvals" : "No AI approval records yet"}
          >
            Run an AI investigation on any open ticket to generate allowlisted resolution proposals
            for human review.
          </EmptyState>
        </div>
      ) : (
        <div className="stack">
          {items.map((item) => (
            <section key={item.id} className="card stack">
              <div className="section-heading">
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
                <span className="muted small">{formatDate(item.created_at)}</span>
              </div>

              <div>
                <h2 style={{ marginBottom: 4 }}>{item.title}</h2>
                {item.ticket_number && (
                  <p className="small muted">
                    Ticket:{" "}
                    <Link to={`/t/${tenantSlug}/tickets/${item.ticket_id}`}>
                      {item.ticket_number} - {item.ticket_subject}
                    </Link>
                  </p>
                )}
              </div>

              <p className="small">{item.rationale}</p>

              <div className="ai-summary-block">
                <p className="ai-subhead">Proposed change</p>
                {renderActionSummary(item.payload).map((line) => (
                  <p key={line} className="small">
                    {line}
                  </p>
                ))}
                <details style={{ marginTop: 4 }}>
                  <summary className="small muted" style={{ cursor: "pointer" }}>
                    Inspect raw payload JSON
                  </summary>
                  <pre className="mono small" style={{ margin: "6px 0 0", whiteSpace: "pre-wrap" }}>
                    {JSON.stringify(item.payload, null, 2)}
                  </pre>
                </details>
              </div>

              {item.supporting_evidence.length > 0 && (
                <div>
                  <p className="ai-subhead">Supporting evidence</p>
                  <ul className="ai-bullet-list">
                    {item.supporting_evidence.map((ev) => (
                      <li key={ev}>{ev}</li>
                    ))}
                  </ul>
                </div>
              )}

              {item.status === "pending" ? (
                <div className="ai-panel-actions" style={{ justifyContent: "space-between", flexWrap: "wrap" }}>
                  <input
                    type="text"
                    aria-label={`Reviewer note for ${item.title}`}
                    placeholder="Optional reviewer note..."
                    value={notes[item.id] ?? ""}
                    onChange={(event) =>
                      setNotes((prev) => ({ ...prev, [item.id]: event.target.value }))
                    }
                    style={{ flex: "1 1 240px" }}
                  />
                  <div className="ai-panel-actions">
                    <button
                      type="button"
                      className="button small"
                      disabled={busyId === item.id}
                      onClick={() => void decide(item.id, "approve")}
                    >
                      {busyId === item.id ? "Applying..." : "Approve & execute"}
                    </button>
                    <button
                      type="button"
                      className="button secondary small"
                      disabled={busyId === item.id}
                      onClick={() => void decide(item.id, "reject")}
                    >
                      Reject
                    </button>
                  </div>
                </div>
              ) : (
                <p className="small muted">
                  Decided {item.decided_at ? formatDate(item.decided_at) : ""}
                  {item.decided_by_name ? ` by ${item.decided_by_name}` : ""}
                  {item.decision_note ? ` - "${item.decision_note}"` : ""}
                </p>
              )}
            </section>
          ))}
        </div>
      )}
    </div>
  );
}

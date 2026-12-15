import { useEffect, useState, type FormEvent } from "react";
import { useParams } from "react-router-dom";
import { api, apiUrl, csrfHeaders, del, errorMessage, formatDate, humanize, post } from "../api.js";
import { useAuth } from "../auth.js";
import { EmptyState, ErrorAlert, PageHeader, PageSkeleton } from "../components.js";
import { Sheet, useConfirm, useToast } from "../ui.js";
import type { AiDocument, AiDocumentChunk, AiKnowledgeCitation } from "../types.js";

const SOURCE_TYPES: AiDocument["source_type"][] = [
  "runbook",
  "troubleshooting",
  "architecture",
  "incident_report",
  "canned_response",
];

export function KnowledgeBasePage() {
  const { tenantSlug = "" } = useParams();
  const { memberships } = useAuth();
  const membership = memberships.find((item) => item.slug === tenantSlug);
  const role = membership?.role ?? "employee";
  const canManage = membership?.permissions.includes("config.manage") ?? false;
  const confirm = useConfirm();
  const toast = useToast();

  const [docs, setDocs] = useState<AiDocument[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [refresh, setRefresh] = useState(0);

  const [query, setQuery] = useState("");
  const [sourceFilter, setSourceFilter] = useState<string>("all");
  const [searching, setSearching] = useState(false);
  const [searchResults, setSearchResults] = useState<AiKnowledgeCitation[] | null>(null);

  const [uploadOpen, setUploadOpen] = useState(false);
  const [title, setTitle] = useState("");
  const [sourceType, setSourceType] = useState<AiDocument["source_type"]>("runbook");
  const [sourceRef, setSourceRef] = useState("");
  const [content, setContent] = useState("");
  const [uploadFile, setUploadFile] = useState<File | null>(null);
  const [saving, setSaving] = useState(false);
  const [reindexing, setReindexing] = useState(false);

  const [inspectDoc, setInspectDoc] = useState<AiDocument | null>(null);
  const [chunks, setChunks] = useState<AiDocumentChunk[]>([]);
  const [loadingChunks, setLoadingChunks] = useState(false);

  useEffect(() => {
    if (role === "employee") {
      setLoading(false);
      return;
    }
    let cancelled = false;
    setLoading(true);
    setError(null);
    api<{ items: AiDocument[] }>(`/t/${tenantSlug}/ai/documents`)
      .then((res) => {
        if (!cancelled) setDocs(res.items);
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
  }, [tenantSlug, role, refresh]);

  if (role === "employee") {
    return (
      <div className="stack-lg">
        <PageHeader eyebrow="Workspace" title="Knowledge base" />
        <EmptyState title="Knowledge base is restricted">
          Technical runbooks and indexed incident guides are available to support agents and administrators.
        </EmptyState>
      </div>
    );
  }

  if (loading) return <PageSkeleton rows={5} cols={5} label="Loading knowledge base" />;

  async function runSearch(event: FormEvent): Promise<void> {
    event.preventDefault();
    if (!query.trim()) {
      setSearchResults(null);
      return;
    }
    setSearching(true);
    setError(null);
    try {
      const res = await post<{ items: AiKnowledgeCitation[] }>(`/t/${tenantSlug}/ai/search`, {
        query: query.trim(),
        topK: 6,
        ...(sourceFilter !== "all" ? { sourceTypes: [sourceFilter] } : {}),
      });
      setSearchResults(res.items);
    } catch (caught) {
      setError(errorMessage(caught));
    } finally {
      setSearching(false);
    }
  }

  async function submitDocument(event: FormEvent): Promise<void> {
    event.preventDefault();
    setSaving(true);
    setError(null);
    try {
      if (uploadFile) {
        const form = new FormData();
        if (title.trim()) form.append("title", title.trim());
        form.append("sourceType", sourceType);
        if (sourceRef.trim()) form.append("sourceRef", sourceRef.trim());
        form.append("file", uploadFile);
        const response = await fetch(apiUrl(`/t/${tenantSlug}/ai/documents`), {
          method: "POST",
          credentials: "include",
          headers: csrfHeaders(),
          body: form,
        });
        if (!response.ok) {
          const text = await response.text();
          let message = `Upload failed (${response.status})`;
          try {
            const parsed = JSON.parse(text) as { error?: string };
            if (parsed.error) message = parsed.error;
          } catch {
            /* ignore */
          }
          throw new Error(message);
        }
      } else {
        await post(`/t/${tenantSlug}/ai/documents`, {
          title: title.trim(),
          sourceType,
          ...(sourceRef.trim() ? { sourceRef: sourceRef.trim() } : {}),
          content,
        });
      }
      toast.success("Document indexed into workspace knowledge base.");
      setUploadOpen(false);
      setTitle("");
      setSourceRef("");
      setContent("");
      setUploadFile(null);
      setRefresh((v) => v + 1);
    } catch (caught) {
      setError(errorMessage(caught));
    } finally {
      setSaving(false);
    }
  }

  async function openChunks(doc: AiDocument): Promise<void> {
    setInspectDoc(doc);
    setChunks([]);
    setLoadingChunks(true);
    try {
      const res = await api<{ items: AiDocumentChunk[] }>(
        `/t/${tenantSlug}/ai/documents/${doc.id}/chunks`,
      );
      setChunks(res.items);
    } catch (caught) {
      setError(errorMessage(caught));
    } finally {
      setLoadingChunks(false);
    }
  }

  async function removeDoc(doc: AiDocument): Promise<void> {
    const ok = await confirm({
      title: `Delete "${doc.title}"?`,
      body: "All indexed chunks and embeddings for this document will be removed from this workspace.",
      confirmLabel: "Delete document",
      tone: "danger",
    });
    if (!ok) return;
    try {
      await del(`/t/${tenantSlug}/ai/documents/${doc.id}`);
      toast.success("Document deleted.");
      if (inspectDoc?.id === doc.id) setInspectDoc(null);
      setRefresh((v) => v + 1);
    } catch (caught) {
      setError(errorMessage(caught));
    }
  }

  async function backfillEmbeddings(): Promise<void> {
    setReindexing(true);
    setError(null);
    try {
      const res = await post<{
        updatedChunks: number;
        pendingChunks: number;
        vectorIndexed: boolean;
      }>(`/t/${tenantSlug}/ai/documents/reindex`, {});
      if (res.updatedChunks > 0) {
        toast.success(`Generated pgvector embeddings for ${res.updatedChunks} chunks.`);
        setRefresh((v) => v + 1);
      } else if (res.pendingChunks > 0 && !res.vectorIndexed) {
        toast.info("Embedding provider not configured on API server (using BM25 full-text search).");
      } else {
        toast.info("All document chunks already have vector embeddings.");
      }
    } catch (caught) {
      setError(errorMessage(caught));
    } finally {
      setReindexing(false);
    }
  }

  const hasMissingVectors = docs.some(
    (d) => (d.embedded_chunk_count ?? 0) < (d.chunk_count ?? 0),
  );

  return (
    <div className="stack-lg">
      <PageHeader
        eyebrow="Workspace"
        title="Knowledge base"
        actions={
          canManage ? (
            <div className="ai-panel-actions">
              {hasMissingVectors && (
                <button
                  type="button"
                  className="button secondary"
                  disabled={reindexing}
                  onClick={() => void backfillEmbeddings()}
                >
                  {reindexing ? "Indexing..." : "Backfill vectors"}
                </button>
              )}
              <button type="button" className="button" onClick={() => setUploadOpen(true)}>
                Add document
              </button>
            </div>
          ) : undefined
        }
      >
        <p className="muted">
          Tenant-isolated runbooks, troubleshooting guides, and resolved tickets indexed for hybrid search and AI Assist.
        </p>
      </PageHeader>

      <ErrorAlert message={error} />

      {!canManage && (
        <div className="callout info">
          <strong>Read-only reviewer mode</strong>
          <p>
            You can inspect indexed documents, view chunks, and test hybrid search. Uploading or deleting knowledge
            base documents requires Tenant Administrator permissions.
          </p>
        </div>
      )}

      <section className="card">
        <div className="section-heading">
          <h2>Hybrid RAG search</h2>
          <span className="muted small">PostgreSQL pgvector + full-text + trigram RRF</span>
        </div>
        <form className="kb-search-bar" onSubmit={(event) => void runSearch(event)}>
          <input
            type="search"
            placeholder="Search runbooks, error codes, or past resolutions (e.g. pg pool exhausted 504)..."
            value={query}
            onChange={(event) => setQuery(event.target.value)}
          />
          <select
            aria-label="Filter by source type"
            value={sourceFilter}
            onChange={(event) => setSourceFilter(event.target.value)}
          >
            <option value="all">All types</option>
            {SOURCE_TYPES.map((type) => (
              <option key={type} value={type}>
                {humanize(type)}
              </option>
            ))}
          </select>
          <button className="button secondary" type="submit" disabled={searching || !query.trim()}>
            {searching ? "Searching..." : "Search"}
          </button>
        </form>

        {searchResults !== null && (
          <div className="stack" style={{ marginTop: 14 }}>
            {searchResults.length === 0 ? (
              <EmptyState title="No matching knowledge chunks">
                Try broader technical terms or upload a runbook covering this service.
              </EmptyState>
            ) : (
              <div className="kb-citation-list">
                {searchResults.map((hit) => (
                  <div key={hit.chunkId} className="kb-citation-card">
                    <div className="ai-step-main">
                      <span className="badge subtle mono">{hit.citationKey}</span>
                      <strong>{hit.documentTitle}</strong>
                      {hit.sectionTitle && <span className="muted small">/ {hit.sectionTitle}</span>}
                      <span className="badge subtle">{humanize(hit.sourceType)}</span>
                      <span className="muted small mono">
                        v{hit.documentVersion} · score {hit.fusedScore.toFixed(4)}
                        {hit.semanticScore > 0 ? ` (vec ${hit.semanticScore.toFixed(2)})` : ""}
                      </span>
                    </div>
                    <p className="small muted">{hit.content}</p>
                  </div>
                ))}
              </div>
            )}
          </div>
        )}
      </section>

      <section className="list-panel">
        <div className="toolbar">
          <h2>Indexed documents</h2>
          <span className="muted small">{docs.length} total</span>
        </div>
        {docs.length === 0 ? (
          <EmptyState title="No documents indexed yet">
            Add a runbook or troubleshooting guide to help agents search procedures and ground AI Assist replies.
          </EmptyState>
        ) : (
          <div className="table-wrap">
            <table>
              <thead>
                <tr>
                  <th>Title</th>
                  <th>Type</th>
                  <th>Version</th>
                  <th>Chunks</th>
                  <th>Updated</th>
                  <th>Actions</th>
                </tr>
              </thead>
              <tbody>
                {docs.map((doc) => (
                  <tr key={doc.id}>
                    <td>
                      <strong>{doc.title}</strong>
                      {doc.source_ref && <div className="muted small mono">{doc.source_ref}</div>}
                    </td>
                    <td>
                      <span className="badge subtle">{humanize(doc.source_type)}</span>
                    </td>
                    <td className="mono">v{doc.version}</td>
                    <td className="mono small">
                      {doc.chunk_count ?? 0} ({doc.embedded_chunk_count ?? 0} vec)
                    </td>
                    <td className="muted small nowrap">{formatDate(doc.updated_at)}</td>
                    <td className="nowrap">
                      <div className="ai-panel-actions">
                        <button
                          type="button"
                          className="button ghost small"
                          onClick={() => void openChunks(doc)}
                        >
                          Chunks
                        </button>
                        {canManage && (
                          <button
                            type="button"
                            className="button ghost small danger"
                            onClick={() => void removeDoc(doc)}
                          >
                            Delete
                          </button>
                        )}
                      </div>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>

      <Sheet open={uploadOpen} title="Add knowledge document" onClose={() => setUploadOpen(false)}>
        <form className="stack" onSubmit={(event) => void submitDocument(event)}>
          <label>
            Title
            <input
              type="text"
              value={title}
              onChange={(event) => setTitle(event.target.value)}
              placeholder="e.g. Redis Sentinel Failover Runbook"
              required={!uploadFile}
            />
          </label>
          <label>
            Source type
            <select
              value={sourceType}
              onChange={(event) => setSourceType(event.target.value as AiDocument["source_type"])}
            >
              {SOURCE_TYPES.map((type) => (
                <option key={type} value={type}>
                  {humanize(type)}
                </option>
              ))}
            </select>
          </label>
          <label>
            Version key (optional)
            <input
              type="text"
              value={sourceRef}
              onChange={(event) => setSourceRef(event.target.value)}
              placeholder="e.g. manual:redis-failover (re-uploading increments version)"
            />
          </label>
          <label>
            Upload Markdown / text file (optional)
            <input
              type="file"
              accept=".md,.txt,.log,.json,.yaml,.yml"
              onChange={(event) => setUploadFile(event.target.files?.[0] ?? null)}
            />
          </label>
          {!uploadFile && (
            <label>
              Markdown content
              <textarea
                rows={10}
                value={content}
                onChange={(event) => setContent(event.target.value)}
                placeholder="## Symptoms&#10;Describe error patterns...&#10;&#10;## Remediation&#10;Step-by-step recovery procedure..."
                required
              />
            </label>
          )}
          <div className="ai-panel-actions">
            <button type="submit" className="button" disabled={saving}>
              {saving ? "Indexing..." : "Index document"}
            </button>
            <button
              type="button"
              className="button secondary"
              onClick={() => setUploadOpen(false)}
            >
              Cancel
            </button>
          </div>
        </form>
      </Sheet>

      <Sheet
        open={Boolean(inspectDoc)}
        title={inspectDoc ? `${inspectDoc.title} (v${inspectDoc.version})` : "Chunks"}
        onClose={() => setInspectDoc(null)}
      >
        {loadingChunks ? (
          <p className="muted small">Loading chunks...</p>
        ) : chunks.length === 0 ? (
          <EmptyState title="No chunks" />
        ) : (
          <div className="stack">
            {chunks.map((chunk) => (
              <div key={chunk.id} className="kb-chunk-card">
                <div className="ai-step-main">
                  <span className="mono small">Chunk #{chunk.chunk_index + 1}</span>
                  {chunk.section_title && <strong>{chunk.section_title}</strong>}
                  <span className="muted small mono">{chunk.token_count} tok</span>
                  <span className={`badge ${chunk.has_embedding ? "sla-met" : "subtle"}`}>
                    {chunk.has_embedding ? "pgvector" : "keyword-only"}
                  </span>
                </div>
                <p className="small">{chunk.content}</p>
              </div>
            ))}
          </div>
        )}
      </Sheet>
    </div>
  );
}

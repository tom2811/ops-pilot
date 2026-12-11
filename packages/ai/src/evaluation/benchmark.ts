import { chunkDocument } from "../rag/chunker.js";
import { fuseAndRerankCandidates, type RawRetrievalCandidate, type RetrievedChunk } from "../rag/retrieval.js";
import type { DiagnosisResult } from "../schemas.js";

export type BenchmarkRunbook = {
  id: string;
  title: string;
  sourceType: "runbook" | "architecture" | "troubleshooting" | "incident_report" | "canned_response";
  content: string;
};

export type BenchmarkIncident = {
  id: string;
  domain: "database" | "infrastructure" | "application" | "adversarial";
  subject: string;
  description: string;
  expectedCategory: string;
  expectedSeverity: "low" | "medium" | "high" | "critical";
  expectedAgent:
    | "database_investigation"
    | "infrastructure_investigation"
    | "application_investigation";
  expectedRunbookIds: string[];
  expectedRootCauseKeywords: string[];
  scenario?: string;
};

export type RagBenchmarkSummary = {
  totalEvaluated: number;
  topK: number;
  meanRecallAtK: number;
  meanPrecisionAtK: number;
  hitRateAtK: number;
  perIncident: Array<{
    incidentId: string;
    expectedDocIds: string[];
    retrievedDocIds: string[];
    recallAtK: number;
    precisionAtK: number;
  }>;
};

function tokenize(text: string): string[] {
  return text
    .toLowerCase()
    .split(/[^a-z0-9_+.-]+/)
    .filter((token) => token.length >= 2);
}

function hashEmbed(text: string, dims = 256): number[] {
  const vec = new Array<number>(dims).fill(0);
  for (const token of tokenize(text)) {
    let hash = 0;
    for (let i = 0; i < token.length; i += 1) {
      hash = (hash * 31 + token.charCodeAt(i)) >>> 0;
    }
    const idx = hash % dims;
    vec[idx] = (vec[idx] ?? 0) + 1;
  }
  const norm = Math.hypot(...vec) || 1;
  return vec.map((v) => v / norm);
}

function cosineSimilarity(a: number[], b: number[]): number {
  let dot = 0;
  for (let i = 0; i < a.length; i += 1) {
    dot += (a[i] ?? 0) * (b[i] ?? 0);
  }
  return Math.max(0, dot);
}

/**
 * In-memory hybrid retriever backed by OpsPilot's real markdown chunker and RRF reranker,
 * enabling deterministic, offline-reproducible RAG benchmarks across all 36 incidents.
 */
export class InMemoryHybridRetriever {
  private readonly chunks: Array<{
    chunkId: string;
    documentId: string;
    documentTitle: string;
    sourceType: BenchmarkRunbook["sourceType"];
    sectionTitle: string | null;
    content: string;
    tokens: Set<string>;
    vector: number[];
  }> = [];

  constructor(runbooks: BenchmarkRunbook[]) {
    for (const rb of runbooks) {
      const pieces = chunkDocument(rb.content);
      for (const piece of pieces) {
        const fullText = `${rb.title} ${piece.sectionTitle ?? ""} ${piece.content}`;
        this.chunks.push({
          chunkId: `${rb.id}:${piece.chunkIndex}`,
          documentId: rb.id,
          documentTitle: rb.title,
          sourceType: rb.sourceType,
          sectionTitle: piece.sectionTitle,
          content: piece.content,
          tokens: new Set(tokenize(fullText)),
          vector: hashEmbed(fullText),
        });
      }
    }
  }

  search(query: string, topK = 3): RetrievedChunk[] {
    const queryTokens = Array.from(new Set(tokenize(query)));
    const queryVector = hashEmbed(query);
    if (queryTokens.length === 0) return [];

    const scored = this.chunks.map((chunk) => {
      let overlap = 0;
      for (const token of queryTokens) {
        if (chunk.tokens.has(token)) overlap += 1;
      }
      const keywordScore = overlap / queryTokens.length;
      const semanticScore = cosineSimilarity(queryVector, chunk.vector);
      return { chunk, keywordScore, semanticScore };
    });

    const semantic: RawRetrievalCandidate[] = [...scored]
      .filter((s) => s.semanticScore > 0.05)
      .sort((a, b) => b.semanticScore - a.semanticScore)
      .slice(0, 12)
      .map((item) => ({
        chunkId: item.chunk.chunkId,
        documentId: item.chunk.documentId,
        documentTitle: item.chunk.documentTitle,
        documentVersion: 1,
        sourceType: item.chunk.sourceType,
        sectionTitle: item.chunk.sectionTitle,
        content: item.chunk.content,
        metadata: {},
        score: item.semanticScore,
      }));

    const keyword: RawRetrievalCandidate[] = [...scored]
      .filter((s) => s.keywordScore > 0)
      .sort((a, b) => b.keywordScore - a.keywordScore)
      .slice(0, 12)
      .map((item) => ({
        chunkId: item.chunk.chunkId,
        documentId: item.chunk.documentId,
        documentTitle: item.chunk.documentTitle,
        documentVersion: 1,
        sourceType: item.chunk.sourceType,
        sectionTitle: item.chunk.sectionTitle,
        content: item.chunk.content,
        metadata: {},
        score: item.keywordScore,
      }));

    return fuseAndRerankCandidates({ semantic, keyword, query, topK });
  }
}

export function computeRecallAtK(expectedDocIds: string[], retrievedDocIds: string[]): number {
  if (expectedDocIds.length === 0) return 1;
  const retrieved = new Set(retrievedDocIds);
  const hits = expectedDocIds.filter((id) => retrieved.has(id)).length;
  return hits / expectedDocIds.length;
}

export function computePrecisionAtK(expectedDocIds: string[], retrievedDocIds: string[]): number {
  if (expectedDocIds.length === 0) return retrievedDocIds.length === 0 ? 1 : 0;
  if (retrievedDocIds.length === 0) return 0;
  const expected = new Set(expectedDocIds);
  const uniqueRetrieved = Array.from(new Set(retrievedDocIds));
  const hits = uniqueRetrieved.filter((id) => expected.has(id)).length;
  return hits / uniqueRetrieved.length;
}

export function evaluateDiagnosisMatch(
  diagnosis: DiagnosisResult | null,
  expectedKeywords: string[],
): boolean {
  if (!diagnosis) return false;
  if (expectedKeywords.length === 0) return true;
  const haystack = `${diagnosis.rootCause} ${diagnosis.reasoning} ${diagnosis.supportingEvidence.join(" ")}`.toLowerCase();
  return expectedKeywords.some((kw) => haystack.includes(kw.toLowerCase()));
}

export function computeCitationAccuracy(
  supportingEvidence: string[],
  retrievedChunks: RetrievedChunk[],
): number {
  const validKeys = new Set(retrievedChunks.map((c) => c.citationKey));
  const citedKeys: string[] = [];
  for (const line of supportingEvidence) {
    const matches = line.match(/\bKB-\d+\b/g);
    if (matches) citedKeys.push(...matches);
  }
  if (citedKeys.length === 0) return 1;
  const validCount = citedKeys.filter((key) => validKeys.has(key)).length;
  return validCount / citedKeys.length;
}

export function runRagBenchmark(
  incidents: BenchmarkIncident[],
  runbooks: BenchmarkRunbook[],
  topK = 3,
): RagBenchmarkSummary {
  const retriever = new InMemoryHybridRetriever(runbooks);
  const evaluated = incidents.filter((inc) => inc.expectedRunbookIds.length > 0);
  const perIncident: RagBenchmarkSummary["perIncident"] = [];

  let recallSum = 0;
  let precisionSum = 0;
  let hitCount = 0;

  for (const inc of evaluated) {
    const query = `${inc.subject} ${inc.description}`;
    const results = retriever.search(query, topK);
    const retrievedDocIds = Array.from(new Set(results.map((r) => r.documentId)));
    const recallAtK = computeRecallAtK(inc.expectedRunbookIds, retrievedDocIds);
    const precisionAtK = computePrecisionAtK(inc.expectedRunbookIds, retrievedDocIds);
    recallSum += recallAtK;
    precisionSum += precisionAtK;
    if (recallAtK > 0) hitCount += 1;
    perIncident.push({
      incidentId: inc.id,
      expectedDocIds: inc.expectedRunbookIds,
      retrievedDocIds,
      recallAtK,
      precisionAtK,
    });
  }

  const total = evaluated.length || 1;
  return {
    totalEvaluated: evaluated.length,
    topK,
    meanRecallAtK: Number((recallSum / total).toFixed(4)),
    meanPrecisionAtK: Number((precisionSum / total).toFixed(4)),
    hitRateAtK: Number((hitCount / total).toFixed(4)),
    perIncident,
  };
}

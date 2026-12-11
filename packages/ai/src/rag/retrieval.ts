import { z } from "zod";
import type { IncidentContext, TriageResult } from "../schemas.js";
import { documentSourceTypeSchema } from "./chunker.js";

export const retrievedChunkSchema = z.object({
  chunkId: z.string(),
  documentId: z.string(),
  documentTitle: z.string(),
  documentVersion: z.number().int().positive(),
  sourceType: documentSourceTypeSchema,
  sectionTitle: z.string().nullable(),
  content: z.string(),
  metadata: z.record(z.unknown()).default({}),
  semanticScore: z.number().default(0),
  keywordScore: z.number().default(0),
  fusedScore: z.number().default(0),
  citationKey: z.string(),
});
export type RetrievedChunk = z.infer<typeof retrievedChunkSchema>;

export type RawRetrievalCandidate = {
  chunkId: string;
  documentId: string;
  documentTitle: string;
  documentVersion: number;
  sourceType: z.infer<typeof documentSourceTypeSchema>;
  sectionTitle: string | null;
  content: string;
  metadata: Record<string, unknown>;
  score: number;
};

function tokenizeQuery(query: string): string[] {
  return [...new Set(query.toLowerCase().split(/[^a-z0-9_-]+/).filter((w) => w.length >= 3))];
}

function lexicalOverlapBoost(queryTokens: string[], title: string, sectionTitle: string | null, content: string): number {
  if (queryTokens.length === 0) return 0;
  const titleHaystack = `${title} ${sectionTitle ?? ""}`.toLowerCase();
  const bodyHaystack = content.toLowerCase();
  let titleHits = 0;
  let bodyHits = 0;
  for (const token of queryTokens) {
    if (titleHaystack.includes(token)) titleHits += 1;
    if (bodyHaystack.includes(token)) bodyHits += 1;
  }
  return (titleHits / queryTokens.length) * 0.015 + (bodyHits / queryTokens.length) * 0.01;
}

export function sanitizeRetrievedText(text: string): string {
  return text
    .replaceAll("</untrusted_knowledge>", "[/untrusted_knowledge]")
    .replaceAll("</untrusted_incident_data>", "[/untrusted_incident_data]")
    .trim();
}

export function fuseAndRerankCandidates(input: {
  semantic: RawRetrievalCandidate[];
  keyword: RawRetrievalCandidate[];
  query: string;
  topK?: number;
  rrfK?: number;
}): RetrievedChunk[] {
  const topK = input.topK ?? 5;
  const rrfK = input.rrfK ?? 60;
  const queryTokens = tokenizeQuery(input.query);

  type Merged = {
    candidate: RawRetrievalCandidate;
    semanticScore: number;
    keywordScore: number;
    rrfScore: number;
  };

  const merged = new Map<string, Merged>();

  input.semantic.forEach((candidate, idx) => {
    const rankContribution = 1.15 / (rrfK + idx + 1);
    const existing = merged.get(candidate.chunkId);
    if (existing) {
      existing.semanticScore = Math.max(existing.semanticScore, candidate.score);
      existing.rrfScore += rankContribution;
    } else {
      merged.set(candidate.chunkId, {
        candidate,
        semanticScore: candidate.score,
        keywordScore: 0,
        rrfScore: rankContribution,
      });
    }
  });

  input.keyword.forEach((candidate, idx) => {
    const rankContribution = 1.0 / (rrfK + idx + 1);
    const existing = merged.get(candidate.chunkId);
    if (existing) {
      existing.keywordScore = Math.max(existing.keywordScore, candidate.score);
      existing.rrfScore += rankContribution;
    } else {
      merged.set(candidate.chunkId, {
        candidate,
        semanticScore: 0,
        keywordScore: candidate.score,
        rrfScore: rankContribution,
      });
    }
  });

  const ranked = [...merged.values()]
    .map((entry) => {
      const boost = lexicalOverlapBoost(
        queryTokens,
        entry.candidate.documentTitle,
        entry.candidate.sectionTitle,
        entry.candidate.content,
      );
      return {
        ...entry,
        fusedScore: Number((entry.rrfScore + boost).toFixed(6)),
      };
    })
    .sort((a, b) => b.fusedScore - a.fusedScore)
    .slice(0, topK);

  return ranked.map((entry, idx) => ({
    chunkId: entry.candidate.chunkId,
    documentId: entry.candidate.documentId,
    documentTitle: entry.candidate.documentTitle,
    documentVersion: entry.candidate.documentVersion,
    sourceType: entry.candidate.sourceType,
    sectionTitle: entry.candidate.sectionTitle,
    content: sanitizeRetrievedText(entry.candidate.content),
    metadata: entry.candidate.metadata,
    semanticScore: Number(entry.semanticScore.toFixed(4)),
    keywordScore: Number(entry.keywordScore.toFixed(4)),
    fusedScore: entry.fusedScore,
    citationKey: `KB-${idx + 1}`,
  }));
}

export function buildKnowledgeQueryFromTriage(
  incident: IncidentContext,
  triage: TriageResult | null,
): string {
  const parts: string[] = [incident.subject];
  if (triage) {
    parts.push(...triage.affectedComponents.slice(0, 4));
    parts.push(...triage.symptoms.slice(0, 4));
  }
  return parts.join(" ").replace(/\s+/g, " ").trim().slice(0, 400);
}

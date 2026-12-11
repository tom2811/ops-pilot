import { z } from "zod";

export const documentSourceTypeSchema = z.enum([
  "runbook",
  "architecture",
  "troubleshooting",
  "incident_report",
  "canned_response",
]);
export type DocumentSourceType = z.infer<typeof documentSourceTypeSchema>;

export type DocumentChunk = {
  chunkIndex: number;
  sectionTitle: string | null;
  content: string;
  tokenCount: number;
};

export function estimateTokenCount(text: string): number {
  const words = text.trim().split(/\s+/).filter(Boolean).length;
  return Math.max(1, Math.ceil(words * 1.3));
}

function normalizeText(raw: string): string {
  return raw
    .replace(/\u0000/g, "")
    .replace(/\r\n?/g, "\n")
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

type Section = {
  title: string | null;
  body: string;
};

function splitIntoSections(content: string): Section[] {
  const lines = content.split("\n");
  const sections: Section[] = [];
  let currentTitle: string | null = null;
  let buffer: string[] = [];

  const flush = () => {
    const body = buffer.join("\n").trim();
    if (body.length > 0) {
      sections.push({ title: currentTitle, body });
    }
    buffer = [];
  };

  for (const line of lines) {
    const heading = line.match(/^#{1,4}\s+(.+?)\s*#*$/);
    if (heading?.[1]) {
      flush();
      currentTitle = heading[1].trim().slice(0, 180);
    } else {
      buffer.push(line);
    }
  }
  flush();

  if (sections.length === 0 && content.length > 0) {
    return [{ title: null, body: content }];
  }
  return sections;
}

function splitLongText(text: string, maxTokens: number, overlapTokens: number): string[] {
  if (estimateTokenCount(text) <= maxTokens) return [text];

  const paragraphs = text.split(/\n\n+/).filter((p) => p.trim().length > 0);
  const chunks: string[] = [];
  let current = "";

  const pushOversizedParagraph = (paragraph: string) => {
    const words = paragraph.split(/\s+/).filter(Boolean);
    const maxWords = Math.max(40, Math.floor(maxTokens / 1.3));
    const overlapWords = Math.min(Math.floor(maxWords / 3), Math.floor(overlapTokens / 1.3));
    const step = Math.max(1, maxWords - overlapWords);
    for (let start = 0; start < words.length; start += step) {
      const slice = words.slice(start, start + maxWords).join(" ").trim();
      if (slice) chunks.push(slice);
      if (start + maxWords >= words.length) break;
    }
  };

  for (const para of paragraphs) {
    const candidate = current ? `${current}\n\n${para}` : para;
    if (estimateTokenCount(candidate) <= maxTokens) {
      current = candidate;
      continue;
    }

    if (current) {
      chunks.push(current);
      // Seed next chunk with trailing overlap words from previous chunk
      const prevWords = current.split(/\s+/).filter(Boolean);
      const overlapCount = Math.min(prevWords.length, Math.floor(overlapTokens / 1.3));
      const overlapPrefix = overlapCount > 0 ? prevWords.slice(-overlapCount).join(" ") : "";
      if (estimateTokenCount(para) > maxTokens) {
        current = "";
        pushOversizedParagraph(para);
      } else {
        const withOverlap = overlapPrefix ? `${overlapPrefix}\n\n${para}` : para;
        current = estimateTokenCount(withOverlap) <= maxTokens ? withOverlap : para;
      }
    } else {
      pushOversizedParagraph(para);
    }
  }

  if (current) chunks.push(current);
  return chunks;
}

export function chunkDocument(
  rawContent: string,
  options: { maxTokens?: number; overlapTokens?: number } = {},
): DocumentChunk[] {
  const maxTokens = options.maxTokens ?? 450;
  const overlapTokens = options.overlapTokens ?? 60;
  const normalized = normalizeText(rawContent);
  if (!normalized) return [];

  const sections = splitIntoSections(normalized);
  const results: DocumentChunk[] = [];

  for (const section of sections) {
    const pieces = splitLongText(section.body, maxTokens, overlapTokens);
    for (const piece of pieces) {
      const trimmed = piece.trim();
      if (!trimmed) continue;
      results.push({
        chunkIndex: results.length,
        sectionTitle: section.title,
        content: trimmed,
        tokenCount: estimateTokenCount(trimmed),
      });
    }
  }

  return results;
}

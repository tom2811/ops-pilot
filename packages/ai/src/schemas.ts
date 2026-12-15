import { z } from "zod";
import type { RetrievedChunk } from "./rag/retrieval.js";

export const severitySchema = z.enum(["low", "medium", "high", "critical"]);
export type Severity = z.infer<typeof severitySchema>;

export const ticketCommentSnapshotSchema = z.object({
  authorName: z.string(),
  visibility: z.enum(["public", "internal"]),
  body: z.string(),
  createdAt: z.string(),
});

export const ticketAttachmentSnapshotSchema = z.object({
  filename: z.string(),
  contentType: z.string(),
  size: z.number().int().nonnegative(),
  textExcerpt: z.string().optional(),
});

export const ticketAssistInputSchema = z.object({
  ticketNumber: z.string(),
  subject: z.string(),
  description: z.string(),
  statusKey: z.string(),
  categoryName: z.string(),
  priorityKey: z.string(),
  teamName: z.string().nullable(),
  customFields: z.record(z.unknown()).default({}),
  comments: z.array(ticketCommentSnapshotSchema).default([]),
  attachments: z.array(ticketAttachmentSnapshotSchema).default([]),
  availableCategories: z.array(z.object({ slug: z.string(), name: z.string() })).default([]),
  availablePriorities: z
    .array(z.object({ key: z.string(), label: z.string(), rank: z.number() }))
    .default([]),
});
export type TicketAssistInput = z.infer<typeof ticketAssistInputSchema>;

export const ticketAssistResultSchema = z.object({
  summary: z.string().trim().min(1).max(600),
  severity: severitySchema,
  categoryKey: z.string().trim().min(1).max(80),
  prioritySuggestion: z.string().trim().min(1).max(80),
  confidence: z.number().min(0).max(1),
  missingInformation: z.array(z.string().trim().min(1).max(200)).max(5).default([]),
  nextSteps: z.array(z.string().trim().min(1).max(260)).max(5).default([]),
  draftReply: z.string().trim().min(1).max(2000),
});
export type TicketAssistResult = z.infer<typeof ticketAssistResultSchema>;

export type TicketAssistExecutionOutput = {
  result: TicketAssistResult;
  citations: RetrievedChunk[];
  provider: string;
  model: string;
  inputTokens: number;
  outputTokens: number;
  latencyMs: number;
  estimatedCostUsd: number;
};

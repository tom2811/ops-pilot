import type { z } from "zod";

export function stripJsonFences(raw: string): string {
  const trimmed = raw.trim();
  const match = trimmed.match(/^```(?:json)?\s*([\s\S]*?)\s*```$/i);
  return match?.[1]?.trim() ?? trimmed;
}

export function parseStructuredJson<T extends z.ZodTypeAny>(raw: string, schema: T): z.output<T> {
  const cleaned = stripJsonFences(raw);
  let json: unknown;
  try {
    json = JSON.parse(cleaned);
  } catch (error) {
    throw new Error(`Invalid JSON: ${error instanceof Error ? error.message : String(error)}`);
  }
  const parsed = schema.safeParse(json);
  if (!parsed.success) {
    const issue = parsed.error.issues
      .slice(0, 3)
      .map((i) => `${i.path.join(".") || "root"}: ${i.message}`)
      .join("; ");
    throw new Error(`Schema validation failed: ${issue}`);
  }
  return parsed.data;
}

export function escapeUntrustedTags(text: string): string {
  return text
    .replaceAll("</untrusted_incident_data>", "[/untrusted_incident_data]")
    .replaceAll("</untrusted_knowledge>", "[/untrusted_knowledge]");
}

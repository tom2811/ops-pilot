import { describe, expect, it } from "vitest";
import { extractAttachmentTextExcerpt } from "../src/domain/ai.js";

describe("extractAttachmentTextExcerpt", () => {
  it("extracts utf-8 text from log and json attachments", () => {
    const logBuf = Buffer.from("ERROR 504 upstream timeout on /api/v2/orders\n", "utf8");
    const excerpt = extractAttachmentTextExcerpt("bgp-telemetry.log", "application/octet-stream", logBuf);
    expect(excerpt).toBe("ERROR 504 upstream timeout on /api/v2/orders");
  });

  it("ignores binary image attachments", () => {
    const pngBuf = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    expect(extractAttachmentTextExcerpt("screenshot.png", "image/png", pngBuf)).toBeUndefined();
  });

  it("truncates large text attachments to the byte budget and strips null bytes", () => {
    const large = Buffer.from(`start\u0000${"x".repeat(5000)}`, "utf8");
    const excerpt = extractAttachmentTextExcerpt("trace.txt", "text/plain", large, 64);
    expect(excerpt).toBeDefined();
    expect(excerpt!.length).toBeLessThanOrEqual(64);
    expect(excerpt).not.toContain("\u0000");
  });
});

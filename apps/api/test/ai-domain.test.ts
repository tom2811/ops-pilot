import { describe, expect, it } from "vitest";
import { extractAttachmentTextExcerpt } from "../src/domain/aiAssist.js";
import {
  decryptApiKey,
  encryptApiKey,
  validateProviderBaseUrl,
} from "../src/domain/aiSettings.js";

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

describe("BYOK credential encryption and SSRF URL validation", () => {
  it("encrypts and decrypts API keys with AES-256-GCM and rejects tampering", () => {
    const secret = "test-master-key-32-chars-minimum!";
    const apiKey = "AIzaSyExampleKey1234567890";
    const encrypted = encryptApiKey(apiKey, secret);

    expect(encrypted).toMatch(/^v1:[0-9a-f]{24}:[0-9a-f]{32}:[0-9a-f]+$/);
    expect(encrypted).not.toContain(apiKey);
    expect(decryptApiKey(encrypted, secret)).toBe(apiKey);

    const tampered = `${encrypted.slice(0, -2)}00`;
    expect(() => decryptApiKey(tampered, secret)).toThrow();
    expect(() => decryptApiKey(encrypted, "wrong-master-key-value-123456")).toThrow();
  });

  it("blocks private, loopback, metadata, and non-HTTPS provider URLs in production", () => {
    expect(() => validateProviderBaseUrl("http://169.254.169.254/latest", true)).toThrow();
    expect(() => validateProviderBaseUrl("https://169.254.169.254/v1", true)).toThrow();
    expect(() => validateProviderBaseUrl("https://127.0.0.1:11434/v1", true)).toThrow();
    expect(() => validateProviderBaseUrl("https://localhost:8000/v1", true)).toThrow();
    expect(() => validateProviderBaseUrl("https://10.0.0.5/v1", true)).toThrow();
    expect(() => validateProviderBaseUrl("http://llm.example.com/v1", true)).toThrow();
    expect(() => validateProviderBaseUrl("https://user:pass@llm.example.com/v1", true)).toThrow();

    expect(validateProviderBaseUrl("https://llm.example.com/v1/", true)).toBe(
      "https://llm.example.com/v1",
    );
    expect(validateProviderBaseUrl("http://127.0.0.1:11434/v1", false)).toBe(
      "http://127.0.0.1:11434/v1",
    );
  });
});

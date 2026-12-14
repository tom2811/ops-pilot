import { LLMProviderError, LLMTimeoutError, type LLMProviderType } from "./provider.js";

export type EmbeddingRequest = {
  texts: string[];
  timeoutMs?: number;
};

export interface EmbeddingProvider {
  readonly providerName: string;
  readonly model: string;
  readonly dimensions: number;
  embed(request: EmbeddingRequest): Promise<number[][]>;
}

export type EmbeddingProviderConfig = {
  provider: LLMProviderType;
  baseUrl?: string;
  apiKey?: string;
  model: string;
  dimensions?: number;
  fetchImpl?: typeof fetch;
};

const DEFAULT_BASE_URLS: Record<LLMProviderType, string> = {
  gemini: "https://generativelanguage.googleapis.com/v1beta/openai",
  ollama: "http://localhost:11434/v1",
  groq: "https://api.groq.com/openai/v1",
  vllm: "http://localhost:8000/v1",
  openai: "https://api.openai.com/v1",
  openrouter: "https://openrouter.ai/api/v1",
};

export function defaultEmbeddingModel(provider: LLMProviderType): string {
  switch (provider) {
    case "gemini":
      return "gemini-embedding-001";
    case "ollama":
      return "nomic-embed-text";
    case "openai":
    case "openrouter":
      return "text-embedding-3-small";
    default:
      return "nomic-embed-text";
  }
}

export function normalizeVectorDimensions(vector: number[], targetDim: number): number[] {
  const cleaned = vector.map((v) => (Number.isFinite(v) ? v : 0));
  if (cleaned.length === targetDim) return cleaned;
  if (cleaned.length > targetDim) {
    const sliced = cleaned.slice(0, targetDim);
    const norm = Math.hypot(...sliced);
    return norm > 0 ? sliced.map((v) => v / norm) : sliced;
  }
  return cleaned.concat(new Array<number>(targetDim - cleaned.length).fill(0));
}

export function formatPgVectorLiteral(vector: number[], expectedDim = 768): string {
  const normalized = normalizeVectorDimensions(vector, expectedDim);
  return `[${normalized.map((v) => Number(v.toFixed(6))).join(",")}]`;
}

type OpenAIEmbeddingResponse = {
  data?: Array<{
    index: number;
    embedding: number[];
  }>;
};

export class OpenAICompatibleEmbeddingProvider implements EmbeddingProvider {
  readonly providerName: LLMProviderType;
  readonly model: string;
  readonly dimensions: number;
  private readonly baseUrl: string;
  private readonly apiKey: string | undefined;
  private readonly fetchImpl: typeof fetch;

  constructor(config: EmbeddingProviderConfig) {
    this.providerName = config.provider;
    this.model = config.model;
    this.dimensions = config.dimensions ?? 768;
    const rawBase = config.baseUrl?.trim() || DEFAULT_BASE_URLS[config.provider];
    this.baseUrl = rawBase.replace(/\/+$/, "");
    this.apiKey = config.apiKey?.trim() || undefined;
    this.fetchImpl = config.fetchImpl ?? fetch;
  }

  async embed(request: EmbeddingRequest): Promise<number[][]> {
    if (request.texts.length === 0) return [];
    const timeoutMs = request.timeoutMs ?? 20_000;
    const headers: Record<string, string> = {
      "content-type": "application/json",
    };
    if (this.apiKey) {
      headers["authorization"] = `Bearer ${this.apiKey}`;
    }

    const body: Record<string, unknown> = {
      model: this.model,
      input: request.texts,
    };
    if (this.providerName !== "ollama") {
      body.dimensions = this.dimensions;
    }

    const started = Date.now();
    const deadline = started + timeoutMs;
    const maxRetries = 2;
    let response: Response | null = null;
    let lastErrorText = "";

    for (let attempt = 0; attempt <= maxRetries; attempt += 1) {
      const remainingMs = deadline - Date.now();
      if (remainingMs <= 0) {
        throw new LLMTimeoutError(`${this.providerName} embeddings timed out after ${timeoutMs}ms`);
      }
      try {
        response = await this.fetchImpl(`${this.baseUrl}/embeddings`, {
          method: "POST",
          headers,
          body: JSON.stringify(body),
          signal: AbortSignal.timeout(remainingMs),
        });
      } catch (error) {
        const err = error as { name?: string; message?: string };
        if (err.name === "TimeoutError" || err.name === "AbortError") {
          throw new LLMTimeoutError(`${this.providerName} embeddings timed out after ${timeoutMs}ms`);
        }
        throw new LLMProviderError(
          `${this.providerName} embeddings request failed: ${err.message ?? String(error)}`,
        );
      }

      if (response.ok) break;
      lastErrorText = await response.text().catch(() => "");
      const isTransient =
        response.status === 429 ||
        response.status === 502 ||
        response.status === 503 ||
        response.status === 504;
      if (!isTransient || attempt === maxRetries) {
        throw new LLMProviderError(
          `${this.providerName} embeddings returned HTTP ${response.status}: ${lastErrorText.slice(0, 300)}`,
          response.status,
        );
      }
      const backoffMs = Math.min(4_000, 600 * 2 ** attempt);
      if (Date.now() + backoffMs >= deadline) {
        throw new LLMProviderError(
          `${this.providerName} embeddings returned HTTP ${response.status}: ${lastErrorText.slice(0, 300)}`,
          response.status,
        );
      }
      await new Promise((resolve) => setTimeout(resolve, backoffMs));
    }

    if (!response || !response.ok) {
      throw new LLMProviderError(
        `${this.providerName} embeddings returned HTTP ${response?.status ?? 500}: ${lastErrorText.slice(0, 300)}`,
        response?.status,
      );
    }

    const payload = (await response.json()) as OpenAIEmbeddingResponse;
    const items = [...(payload.data ?? [])].sort((a, b) => a.index - b.index);
    if (items.length !== request.texts.length) {
      throw new LLMProviderError(
        `${this.providerName} returned ${items.length} embeddings for ${request.texts.length} inputs`,
      );
    }

    return items.map((item) => normalizeVectorDimensions(item.embedding, this.dimensions));
  }
}

export function createEmbeddingProvider(config: EmbeddingProviderConfig): EmbeddingProvider {
  return new OpenAICompatibleEmbeddingProvider(config);
}

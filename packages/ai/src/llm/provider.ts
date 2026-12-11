export type ChatMessage = {
  role: "system" | "user" | "assistant";
  content: string;
};

export type LLMCompletionRequest = {
  messages: ChatMessage[];
  temperature?: number;
  maxTokens?: number;
  timeoutMs?: number;
  jsonMode?: boolean;
};

export type LLMCompletionResponse = {
  text: string;
  inputTokens: number;
  outputTokens: number;
  latencyMs: number;
  provider: string;
  model: string;
  estimatedCostUsd: number;
};

export interface LLMProvider {
  readonly providerName: string;
  readonly model: string;
  complete(request: LLMCompletionRequest): Promise<LLMCompletionResponse>;
}

export class LLMTimeoutError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "LLMTimeoutError";
  }
}

export class LLMProviderError extends Error {
  readonly statusCode: number | undefined;
  constructor(message: string, statusCode?: number) {
    super(message);
    this.name = "LLMProviderError";
    this.statusCode = statusCode;
  }
}

export type LLMProviderType = "gemini" | "ollama" | "groq" | "vllm" | "openai" | "openrouter";

export type LLMProviderConfig = {
  provider: LLMProviderType;
  baseUrl?: string;
  apiKey?: string;
  model: string;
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

function estimateCostUsd(
  provider: LLMProviderType,
  model: string,
  inputTokens: number,
  outputTokens: number,
): number {
  if (provider === "ollama" || provider === "vllm") return 0;
  const normalized = model.toLowerCase();
  let inputPerMillion = 0.15;
  let outputPerMillion = 0.6;
  if (normalized.includes("gemini") && normalized.includes("flash")) {
    inputPerMillion = 0.1;
    outputPerMillion = 0.4;
  } else if (normalized.includes("llama") && provider === "groq") {
    inputPerMillion = 0.08;
    outputPerMillion = 0.24;
  } else if (normalized.includes("gpt-4o-mini")) {
    inputPerMillion = 0.15;
    outputPerMillion = 0.6;
  }
  const cost = (inputTokens * inputPerMillion + outputTokens * outputPerMillion) / 1_000_000;
  return Number(cost.toFixed(6));
}

type OpenAIChatResponse = {
  choices?: Array<{
    message?: {
      content?: string | null;
    };
  }>;
  usage?: {
    prompt_tokens?: number;
    completion_tokens?: number;
  };
};

export class OpenAICompatibleProvider implements LLMProvider {
  readonly providerName: LLMProviderType;
  readonly model: string;
  private readonly baseUrl: string;
  private readonly apiKey: string | undefined;
  private readonly fetchImpl: typeof fetch;

  constructor(config: LLMProviderConfig) {
    this.providerName = config.provider;
    this.model = config.model;
    const rawBase = config.baseUrl?.trim() || DEFAULT_BASE_URLS[config.provider];
    this.baseUrl = rawBase.replace(/\/+$/, "");
    this.apiKey = config.apiKey?.trim() || undefined;
    this.fetchImpl = config.fetchImpl ?? fetch;
  }

  async complete(request: LLMCompletionRequest): Promise<LLMCompletionResponse> {
    const started = Date.now();
    const timeoutMs = request.timeoutMs ?? 30_000;
    const headers: Record<string, string> = {
      "content-type": "application/json",
    };
    if (this.apiKey) {
      headers["authorization"] = `Bearer ${this.apiKey}`;
    }

    const body: Record<string, unknown> = {
      model: this.model,
      messages: request.messages,
      temperature: request.temperature ?? 0.1,
    };
    if (request.maxTokens) {
      body.max_tokens = request.maxTokens;
    }
    if (request.jsonMode !== false) {
      body.response_format = { type: "json_object" };
    }

    let response: Response;
    try {
      response = await this.fetchImpl(`${this.baseUrl}/chat/completions`, {
        method: "POST",
        headers,
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (error) {
      const err = error as { name?: string; message?: string };
      if (err.name === "TimeoutError" || err.name === "AbortError") {
        throw new LLMTimeoutError(`${this.providerName} timed out after ${timeoutMs}ms`);
      }
      throw new LLMProviderError(`${this.providerName} request failed: ${err.message ?? String(error)}`);
    }

    const latencyMs = Date.now() - started;
    if (!response.ok) {
      const errorText = await response.text().catch(() => "");
      throw new LLMProviderError(
        `${this.providerName} returned HTTP ${response.status}: ${errorText.slice(0, 300)}`,
        response.status,
      );
    }

    const payload = (await response.json()) as OpenAIChatResponse;
    const text = payload.choices?.[0]?.message?.content?.trim() ?? "";
    if (!text) {
      throw new LLMProviderError(`${this.providerName} returned an empty completion`);
    }

    const inputTokens = Math.max(0, Math.trunc(payload.usage?.prompt_tokens ?? 0));
    const outputTokens = Math.max(0, Math.trunc(payload.usage?.completion_tokens ?? 0));
    const estimatedCostUsd = estimateCostUsd(this.providerName, this.model, inputTokens, outputTokens);

    return {
      text,
      inputTokens,
      outputTokens,
      latencyMs,
      provider: this.providerName,
      model: this.model,
      estimatedCostUsd,
    };
  }
}

export function createLLMProvider(config: LLMProviderConfig): LLMProvider {
  return new OpenAICompatibleProvider(config);
}

import { createLLMProvider, type LLMProvider, type LLMProviderConfig } from "./provider.js";

export interface ModelRouter {
  forAgent(agentKey: string): LLMProvider;
  describeRoutes(): Record<string, { provider: string; model: string }>;
}

/**
 * Routes each agent role to an appropriate LLMProvider (e.g. fast Ollama/Flash model
 * for triage/specialists, higher-reasoning vLLM/Gemini Pro model for diagnosis/critic).
 */
export function createModelRouter(config: {
  defaultProvider: LLMProvider;
  routes?: Record<string, LLMProvider>;
}): ModelRouter {
  const routes = new Map<string, LLMProvider>(Object.entries(config.routes ?? {}));

  return {
    forAgent(agentKey: string): LLMProvider {
      return routes.get(agentKey) ?? config.defaultProvider;
    },
    describeRoutes(): Record<string, { provider: string; model: string }> {
      const summary: Record<string, { provider: string; model: string }> = {
        default: {
          provider: config.defaultProvider.providerName,
          model: config.defaultProvider.model,
        },
      };
      for (const [key, provider] of routes.entries()) {
        summary[key] = { provider: provider.providerName, model: provider.model };
      }
      return summary;
    },
  };
}

/**
 * Convenience helper to construct a ModelRouter from declarative provider configs
 * (supports gemini, ollama, vllm, groq, openai, openrouter).
 */
export function createModelRouterFromConfigs(config: {
  defaultConfig: LLMProviderConfig;
  agentOverrides?: Record<string, LLMProviderConfig>;
}): ModelRouter {
  const defaultProvider = createLLMProvider(config.defaultConfig);
  const routes: Record<string, LLMProvider> = {};
  for (const [agentKey, cfg] of Object.entries(config.agentOverrides ?? {})) {
    routes[agentKey] = createLLMProvider(cfg);
  }
  return createModelRouter({ defaultProvider, routes });
}

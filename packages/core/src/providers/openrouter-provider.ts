import type {
  ModelDescriptor,
  ProviderCredentialCheck,
  ProviderRequest,
  ProviderResponse,
  ReasoningEffort
} from "@orchize/contracts";
import type { ModelProvider } from "./model-provider.js";
import {
  parseOpenAIToolCalls,
  toOpenAIMessages,
  toOpenAITools,
  type OpenAIToolCall
} from "./provider-wire.js";

type SecretGetter = (name: string) => Promise<string | undefined>;

interface OpenRouterResponse {
  model?: string;
  choices?: Array<{
    message?: {
      content?: string | null;
      tool_calls?: OpenAIToolCall[];
    };
    finish_reason?: string;
  }>;
  usage?: {
    prompt_tokens?: number;
    completion_tokens?: number;
    cost?: number;
    prompt_tokens_details?: { cached_tokens?: number };
    completion_tokens_details?: { reasoning_tokens?: number };
  };
}

interface OpenRouterModel {
  id: string;
  name?: string;
  context_length?: number;
  pricing?: {
    prompt?: string;
    completion?: string;
    input_cache_read?: string;
    input_cache_write?: string;
  };
  supported_parameters?: string[];
  reasoning?: {
    supported_efforts?: ReasoningEffort[] | null;
    default_effort?: ReasoningEffort;
    default_enabled?: boolean;
    mandatory?: boolean;
  };
  top_provider?: { max_completion_tokens?: number };
}

interface OpenRouterKeyResponse {
  data?: {
    limit?: number | null;
    limit_remaining?: number | null;
    usage?: number;
    usage_daily?: number;
    usage_weekly?: number;
    usage_monthly?: number;
    is_free_tier?: boolean;
  };
}

export class OpenRouterProvider implements ModelProvider {
  readonly id = "openrouter";

  constructor(
    private readonly getSecret: SecretGetter = async () =>
      process.env.OPENROUTER_API_KEY,
    private readonly baseUrl =
      process.env.OPENROUTER_BASE_URL ?? "https://openrouter.ai/api/v1",
    private readonly fetchImpl: typeof fetch = globalThis.fetch
  ) {}

  isAvailable(): boolean {
    return true;
  }

  async verifyCredential(): Promise<ProviderCredentialCheck> {
    const apiKey = await this.requireApiKey();
    const response = await this.fetchImpl(`${this.baseUrl}/key`, {
      headers: { Authorization: `Bearer ${apiKey}` }
    });
    if (!response.ok) {
      throw new Error(
        `OpenRouter credential check failed: ${response.status} ${await response.text()}`
      );
    }
    const payload = (await response.json()) as OpenRouterKeyResponse;
    const data = payload.data;
    if (!data) throw new Error("OpenRouter credential check returned no account data.");
    const accountState = data.is_free_tier
      ? "free_tier"
      : data.limit_remaining !== null &&
          data.limit_remaining !== undefined &&
          data.limit_remaining <= 0
        ? "limit_reached"
        : "funded_or_unlimited";
    const message =
      accountState === "free_tier"
        ? "OpenRouter accepted this key. The account is on the free tier, so Orchize will verify it with openrouter/free."
        : accountState === "limit_reached"
          ? "OpenRouter accepted this key, but its configured credit limit has been reached."
          : "OpenRouter accepted this key and reported usable paid or unlimited capacity.";
    return {
      provider: this.id,
      valid: true,
      accountState,
      creditLimitUsd: data.limit,
      creditRemainingUsd: data.limit_remaining,
      usageUsd: data.usage,
      usageDailyUsd: data.usage_daily,
      usageWeeklyUsd: data.usage_weekly,
      usageMonthlyUsd: data.usage_monthly,
      message,
      checkedAt: new Date().toISOString()
    };
  }

  async listModels(): Promise<ModelDescriptor[]> {
    const apiKey = await this.getSecret("openrouter");
    const response = await this.fetchImpl(`${this.baseUrl}/models`, {
      headers: apiKey ? { Authorization: `Bearer ${apiKey}` } : undefined
    });
    if (!response.ok) return [];
    const payload = (await response.json()) as { data?: OpenRouterModel[] };
    return (payload.data ?? []).map((model) => ({
      id: model.id,
      provider: this.id,
      displayName: model.name ?? model.id,
      capabilities: {
        chat: true,
        tools: model.supported_parameters?.includes("tools") ?? false,
        reasoning:
          model.supported_parameters?.includes("reasoning") ?? false,
        vision: model.supported_parameters?.includes("images") ?? false,
        embeddings: false,
        fim: false,
        structuredOutput:
          model.supported_parameters?.includes("response_format") ?? false
      },
      contextWindow: model.context_length ?? 32_000,
      maxOutputTokens: model.top_provider?.max_completion_tokens ?? 16_000,
      supportedReasoningEfforts:
        model.reasoning?.supported_efforts ?? undefined,
      privacyClass: "confidential",
      pricing: {
        inputPerMillionUsd: Number(model.pricing?.prompt ?? 0) * 1_000_000,
        outputPerMillionUsd:
          Number(model.pricing?.completion ?? 0) * 1_000_000,
        cacheReadPerMillionUsd:
          model.pricing?.input_cache_read === undefined
            ? undefined
            : Number(model.pricing.input_cache_read) * 1_000_000,
        cacheWritePerMillionUsd:
          model.pricing?.input_cache_write === undefined
            ? undefined
            : Number(model.pricing.input_cache_write) * 1_000_000
      },
      health: healthy(),
      enabled: true,
      metadata: {
        freeVariant: model.id === "openrouter/free" || model.id.endsWith(":free"),
        reasoning: model.reasoning
      }
    }));
  }

  async complete(request: ProviderRequest): Promise<ProviderResponse> {
    const apiKey = await this.requireApiKey();
    const started = performance.now();
    const response = await this.fetchImpl(`${this.baseUrl}/chat/completions`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${apiKey}`,
        "Content-Type": "application/json",
        "HTTP-Referer": process.env.OPENROUTER_APP_URL ?? "http://localhost",
        "X-Title": process.env.OPENROUTER_APP_NAME ?? "Orchize.ai",
        ...(request.idempotencyKey
          ? { "Idempotency-Key": request.idempotencyKey }
          : {})
      },
      body: JSON.stringify({
        model: request.model,
        messages: toOpenAIMessages(request.messages),
        max_tokens: request.maxTokens,
        temperature: request.temperature ?? 0.1,
        response_format:
          request.responseFormat === "json"
            ? { type: "json_object" }
            : undefined,
        tools: toOpenAITools(request.tools),
        tool_choice: request.tools?.length
          ? request.toolChoice ?? "auto"
          : undefined,
        reasoning: request.executionSettings?.reasoningEffort
          ? { effort: request.executionSettings.reasoningEffort }
          : undefined,
        usage: { include: true }
      }),
      signal: request.signal
    });
    if (!response.ok) {
      throw new Error(
        `OpenRouter request failed: ${response.status} ${await response.text()}`
      );
    }
    const data = (await response.json()) as OpenRouterResponse;
    const message = data.choices?.[0]?.message;
    const content = message?.content ?? "";
    const toolCalls = parseOpenAIToolCalls(message?.tool_calls);
    if (!content && !toolCalls.length) {
      throw new Error("OpenRouter returned neither content nor tool calls.");
    }
    return {
      model: data.model ?? request.model,
      content,
      toolCalls: toolCalls.length ? toolCalls : undefined,
      usage: {
        inputTokens: data.usage?.prompt_tokens ?? 0,
        outputTokens: data.usage?.completion_tokens ?? 0,
        cachedInputTokens:
          data.usage?.prompt_tokens_details?.cached_tokens ?? 0,
        uncachedInputTokens: Math.max(
          0,
          (data.usage?.prompt_tokens ?? 0) -
            (data.usage?.prompt_tokens_details?.cached_tokens ?? 0)
        ),
        reasoningTokens:
          data.usage?.completion_tokens_details?.reasoning_tokens ?? 0,
        totalCostUsd: data.usage?.cost ?? 0,
        costSource:
          (data.usage?.cost ?? 0) > 0 ? "provider_reported" : "unknown"
      },
      latencyMs: Math.round(performance.now() - started),
      finishReason: data.choices?.[0]?.finish_reason,
      raw: data
    };
  }

  private async requireApiKey(): Promise<string> {
    const apiKey = await this.getSecret("openrouter");
    if (!apiKey) throw new Error("OpenRouter credential is not configured.");
    return apiKey;
  }
}

function healthy(): ModelDescriptor["health"] {
  return {
    available: true,
    successRate: 1,
    p50LatencyMs: 0,
    p95LatencyMs: 0,
    consecutiveFailures: 0,
    checkedAt: new Date().toISOString()
  };
}

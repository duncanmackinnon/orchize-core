import type {
  ModelDescriptor,
  ProviderRequest,
  ProviderResponse
} from "@orchize/contracts";
import type { ModelProvider } from "./model-provider.js";
import { lookupModelPricing } from "./pricing-snapshots.js";
import {
  parseAnthropicToolCalls,
  toAnthropicMessages,
  toAnthropicTools,
  type AnthropicContentBlock
} from "./provider-wire.js";

type SecretGetter = (name: string) => Promise<string | undefined>;

export interface AnthropicCacheDiagnostics {
  requestedTtl: "5m" | "1h";
  ephemeral5mWriteTokens: number;
  ephemeral1hWriteTokens: number;
  breakpointsPlaced: number;
}

/**
 * Selects the cost-minimizing Anthropic prompt-cache TTL.
 * - "5m" writes cost 1.25x base input and renew on every hit within 5 minutes.
 * - "1h" writes cost 2.0x base input; this 0.75x write premium only pays off
 *   when at least one follow-up turn arrives after a >5m (and <=60m) idle gap,
 *   where "5m" would expire and incur a second 1.25x write (2.50x vs 2.10x).
 */
export function selectAnthropicCacheTtl(options: {
  expectedIdleGapMinutes: number;
  expectedFollowUpTurns: number;
}): "5m" | "1h" {
  if (
    options.expectedFollowUpTurns >= 1 &&
    options.expectedIdleGapMinutes > 5 &&
    options.expectedIdleGapMinutes <= 60
  ) {
    return "1h";
  }
  return "5m";
}

export class AnthropicProvider implements ModelProvider {
  readonly id = "anthropic";
  constructor(private readonly getSecret: SecretGetter) {}
  isAvailable(): boolean {
    return true;
  }
  async listModels(): Promise<ModelDescriptor[]> {
    try {
      const apiKey = await this.getSecret("anthropic");
      if (!apiKey) return [];
      const response = await fetch("https://api.anthropic.com/v1/models", {
        headers: {
          "x-api-key": apiKey,
          "anthropic-version": "2023-06-01"
        }
      });
      if (!response.ok) return [];
      const body = (await response.json()) as {
        data?: Array<{
          id?: string;
          display_name?: string;
          max_input_tokens?: number;
          max_tokens?: number;
          capabilities?: Record<string, unknown>;
        }>;
      };
      return (body.data ?? [])
        .filter((model): model is { id: string; display_name?: string; max_input_tokens?: number; max_tokens?: number; capabilities?: Record<string, unknown> } =>
          Boolean(model.id)
        )
        .map((model) => anthropicDescriptor(model));
    } catch {
      return [];
    }
  }
  async complete(request: ProviderRequest): Promise<ProviderResponse> {
    const apiKey = await this.getSecret("anthropic");
    if (!apiKey) throw new Error("Anthropic credential is not configured.");
    const requestedTtl = request.cacheTtl ?? "5m";
    const cacheControl = {
      type: "ephemeral" as const,
      ttl: requestedTtl
    };
    const system = request.messages
      .filter((message) => message.role === "system")
      .map((message) => message.content)
      .join("\n");
    let breakpointsPlaced = 0;
    const rawTools = toAnthropicTools(request.tools) as
      | Array<Record<string, unknown>>
      | undefined;
    const tools = rawTools?.length
      ? rawTools.map((tool, index) => {
          if (index === rawTools.length - 1) {
            breakpointsPlaced += 1;
            return { ...tool, cache_control: cacheControl };
          }
          return tool;
        })
      : undefined;
    const systemBlocks = system
      ? (() => {
          breakpointsPlaced += 1;
          return [
            {
              type: "text",
              text: system,
              cache_control: cacheControl
            }
          ];
        })()
      : undefined;
    const messages = applyRollingMessageCacheBreakpoint(
      toAnthropicMessages(request.messages) as Array<{
        role: string;
        content: Array<Record<string, unknown>>;
      }>,
      cacheControl,
      () => {
        breakpointsPlaced += 1;
      }
    );
    const started = performance.now();
    const response = await fetch("https://api.anthropic.com/v1/messages", {
      method: "POST",
      headers: {
        "x-api-key": apiKey,
        "anthropic-version": "2023-06-01",
        "content-type": "application/json",
        ...(request.idempotencyKey
          ? { "idempotency-key": request.idempotencyKey }
          : {})
      },
      body: JSON.stringify({
        model: request.model,
        system: systemBlocks,
        messages,
        max_tokens: request.maxTokens ?? 8_192,
        temperature: request.temperature ?? 0.1,
        tools,
        tool_choice: request.tools?.length
          ? anthropicToolChoice(request.toolChoice)
          : undefined,
        output_config: request.executionSettings?.reasoningEffort
          ? {
              effort: anthropicEffort(
                request.executionSettings.reasoningEffort
              )
            }
          : undefined
      }),
      signal: request.signal
    });
    if (!response.ok) {
      throw new Error(
        `Anthropic request failed: ${response.status} ${await response.text()}`
      );
    }
    const body = (await response.json()) as {
      model?: string;
      content?: AnthropicContentBlock[];
      usage?: {
        input_tokens?: number;
        output_tokens?: number;
        cache_read_input_tokens?: number;
        cache_creation_input_tokens?: number;
        cache_creation?: {
          ephemeral_5m_input_tokens?: number;
          ephemeral_1h_input_tokens?: number;
        };
      };
      stop_reason?: string;
    };
    const content = body.content
      ?.filter((item) => item.type === "text")
      .map((item) => item.text ?? "")
      .join("");
    const toolCalls = parseAnthropicToolCalls(body.content);
    if (!content && !toolCalls.length) {
      throw new Error("Anthropic returned neither content nor tool calls.");
    }
    const ephemeral5mWriteTokens =
      body.usage?.cache_creation?.ephemeral_5m_input_tokens ?? 0;
    const ephemeral1hWriteTokens =
      body.usage?.cache_creation?.ephemeral_1h_input_tokens ?? 0;
    const cacheWriteTokens =
      body.usage?.cache_creation_input_tokens ??
      ephemeral5mWriteTokens + ephemeral1hWriteTokens;
    const cacheReadTokens = body.usage?.cache_read_input_tokens ?? 0;
    const uncachedTokens = body.usage?.input_tokens ?? 0;
    const orchizeCacheDiagnostics: AnthropicCacheDiagnostics = {
      requestedTtl,
      ephemeral5mWriteTokens,
      ephemeral1hWriteTokens,
      breakpointsPlaced
    };
    return {
      model: body.model ?? request.model,
      content: content ?? "",
      toolCalls: toolCalls.length ? toolCalls : undefined,
      usage: {
        // Anthropic's input_tokens excludes both cache categories. Normalize
        // to the inclusive total used by Orchize's ledger and budget checks.
        // https://platform.claude.com/docs/en/build-with-claude/prompt-caching
        inputTokens: uncachedTokens + cacheReadTokens + cacheWriteTokens,
        outputTokens: body.usage?.output_tokens ?? 0,
        cachedInputTokens: cacheReadTokens,
        cacheWriteInputTokens: cacheWriteTokens,
        uncachedInputTokens: uncachedTokens,
        totalCostUsd: 0,
        costSource: "unknown"
      },
      latencyMs: Math.round(performance.now() - started),
      finishReason: body.stop_reason,
      raw: {
        ...body,
        orchizeCacheDiagnostics
      }
    };
  }
}

function applyRollingMessageCacheBreakpoint(
  messages: Array<{ role: string; content: Array<Record<string, unknown>> }>,
  cacheControl: { type: "ephemeral"; ttl: "5m" | "1h" },
  onPlaced: () => void
): Array<{ role: string; content: Array<Record<string, unknown>> }> {
  if (messages.length < 2) return messages;
  const targetMessageIndex = messages.length - 2;
  const targetMessage = messages[targetMessageIndex];
  if (!targetMessage?.content.length) return messages;
  onPlaced();
  return messages.map((message, index) => {
    if (index !== targetMessageIndex) return message;
    const lastBlockIndex = message.content.length - 1;
    return {
      ...message,
      content: message.content.map((block, blockIndex) =>
        blockIndex === lastBlockIndex
          ? { ...block, cache_control: cacheControl }
          : block
      )
    };
  });
}

function anthropicDescriptor(model: {
  id: string;
  display_name?: string;
  max_input_tokens?: number;
  max_tokens?: number;
  capabilities?: Record<string, unknown>;
}): ModelDescriptor {
  const id = model.id;
  const text = `${id} ${model.display_name ?? ""}`.toLowerCase();
  return {
    id,
    provider: "anthropic",
    displayName: model.display_name ?? id,
    capabilities: {
      chat: true,
      tools: true,
      reasoning: /(fable|mythos|opus|sonnet|thinking|reason)/i.test(text),
      vision: true,
      embeddings: false,
      fim: false,
      structuredOutput: true
    },
    contextWindow: model.max_input_tokens ?? 200_000,
    maxOutputTokens: model.max_tokens ?? 32_000,
    supportedReasoningEfforts: anthropicReasoningEfforts(id),
    privacyClass: "confidential",
    pricing: anthropicPricing(id),
    health: {
      available: true,
      successRate: 1,
      p50LatencyMs: 0,
      p95LatencyMs: 0,
      consecutiveFailures: 0,
      checkedAt: new Date().toISOString()
    },
    enabled: true,
    metadata: {
      source: "provider_models_api",
      capabilities: model.capabilities
    }
  };
}

function anthropicReasoningEfforts(
  id: string
): ModelDescriptor["supportedReasoningEfforts"] {
  const normalized = id.toLowerCase();
  if (
    /(?:fable|mythos)-5|opus-(?:5|4[-.]?(?:7|8))|sonnet-5/.test(
      normalized
    )
  ) {
    return ["low", "medium", "high", "xhigh", "max"];
  }
  if (/opus-4[-.]?6|sonnet-4[-.]?6/.test(normalized)) {
    return ["low", "medium", "high", "max"];
  }
  if (/opus-4[-.]?5/.test(normalized)) {
    return ["low", "medium", "high"];
  }
  return undefined;
}

function anthropicEffort(
  effort: NonNullable<ProviderRequest["executionSettings"]>["reasoningEffort"]
): "low" | "medium" | "high" | "xhigh" | "max" {
  if (!effort || effort === "none" || effort === "minimal" || effort === "ultra") {
    throw new Error(`Anthropic does not support reasoning effort ${String(effort)}.`);
  }
  return effort;
}

function anthropicPricing(id: string): ModelDescriptor["pricing"] {
  return (
    lookupModelPricing("anthropic", id)?.pricing ?? {
      inputPerMillionUsd: 0,
      outputPerMillionUsd: 0
    }
  );
}

function anthropicToolChoice(
  choice: ProviderRequest["toolChoice"]
): Record<string, string> {
  if (choice === "required") return { type: "any" };
  if (choice === "none") return { type: "none" };
  return { type: "auto" };
}

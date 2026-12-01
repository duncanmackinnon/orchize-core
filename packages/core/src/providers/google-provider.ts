import type {
  ModelDescriptor,
  ProviderRequest,
  ProviderResponse
} from "@orchize/contracts";
import type { ModelProvider } from "./model-provider.js";
import { lookupModelPricing } from "./pricing-snapshots.js";
import {
  parseGoogleToolCalls,
  toGoogleContents,
  toGoogleTools,
  type GooglePart
} from "./provider-wire.js";

type SecretGetter = (name: string) => Promise<string | undefined>;

export class GoogleProvider implements ModelProvider {
  readonly id = "google";
  constructor(private readonly getSecret: SecretGetter) {}
  isAvailable(): boolean {
    return true;
  }
  async listModels(): Promise<ModelDescriptor[]> {
    try {
      const apiKey = await this.getSecret("google");
      if (!apiKey) return [];
      const response = await fetch(
        `https://generativelanguage.googleapis.com/v1beta/models?key=${encodeURIComponent(apiKey)}`
      );
      if (!response.ok) return [];
      const body = (await response.json()) as {
        models?: Array<{
          name?: string;
          displayName?: string;
          description?: string;
          inputTokenLimit?: number;
          outputTokenLimit?: number;
          supportedGenerationMethods?: string[];
        }>;
      };
      return (body.models ?? [])
        .filter((model) =>
          Boolean(model.name) &&
          (model.supportedGenerationMethods ?? []).includes("generateContent")
        )
        .map((model) => googleDescriptor(model));
    } catch {
      return [];
    }
  }
  async complete(request: ProviderRequest): Promise<ProviderResponse> {
    const apiKey = await this.getSecret("google");
    if (!apiKey) throw new Error("Google credential is not configured.");
    const started = performance.now();
    const systemInstruction = request.messages
      .filter((message) => message.role === "system")
      .map((message) => message.content)
      .join("\n");
    const response = await fetch(
      `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(
        request.model
      )}:generateContent?key=${encodeURIComponent(apiKey)}`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          systemInstruction: systemInstruction
            ? { parts: [{ text: systemInstruction }] }
            : undefined,
          contents: toGoogleContents(request.messages),
          tools: toGoogleTools(request.tools),
          toolConfig: request.tools?.length
            ? {
                functionCallingConfig: {
                  mode: googleToolMode(request.toolChoice)
                }
              }
            : undefined,
          generationConfig: {
            temperature: request.temperature ?? 0.1,
            maxOutputTokens: request.maxTokens,
            thinkingConfig: request.executionSettings?.reasoningEffort
              ? {
                  thinkingLevel: googleThinkingLevel(
                    request.executionSettings.reasoningEffort
                  )
                }
              : undefined
          }
        }),
        signal: request.signal
      }
    );
    if (!response.ok) {
      throw new Error(
        `Google request failed: ${response.status} ${await response.text()}`
      );
    }
    const body = (await response.json()) as {
      candidates?: Array<{
        content?: { parts?: GooglePart[] };
        finishReason?: string;
      }>;
      usageMetadata?: {
        promptTokenCount?: number;
        candidatesTokenCount?: number;
        cachedContentTokenCount?: number;
        thoughtsTokenCount?: number;
      };
    };
    const parts = body.candidates?.[0]?.content?.parts;
    const content = parts
      ?.map((part) => part.text ?? "")
      .join("");
    const toolCalls = parseGoogleToolCalls(parts);
    if (!content && !toolCalls.length) {
      throw new Error("Google returned neither content nor tool calls.");
    }
    return {
      model: request.model,
      content: content ?? "",
      toolCalls: toolCalls.length ? toolCalls : undefined,
      usage: {
        inputTokens: body.usageMetadata?.promptTokenCount ?? 0,
        outputTokens: body.usageMetadata?.candidatesTokenCount ?? 0,
        cachedInputTokens:
          body.usageMetadata?.cachedContentTokenCount ?? 0,
        uncachedInputTokens: Math.max(
          0,
          (body.usageMetadata?.promptTokenCount ?? 0) -
            (body.usageMetadata?.cachedContentTokenCount ?? 0)
        ),
        reasoningTokens: body.usageMetadata?.thoughtsTokenCount ?? 0,
        totalCostUsd: 0,
        costSource: "unknown"
      },
      latencyMs: Math.round(performance.now() - started),
      finishReason: body.candidates?.[0]?.finishReason,
      raw: body
    };
  }
}

function googleDescriptor(model: {
  name?: string;
  displayName?: string;
  description?: string;
  inputTokenLimit?: number;
  outputTokenLimit?: number;
  supportedGenerationMethods?: string[];
}): ModelDescriptor {
  const id = (model.name ?? "models/gemini").replace(/^models\//, "");
  const text = `${id} ${model.displayName ?? ""} ${model.description ?? ""}`.toLowerCase();
  return {
    id,
    provider: "google",
    displayName: model.displayName ?? id,
    capabilities: {
      chat: true,
      tools: true,
      reasoning: /(pro|thinking|reason|3|2\.5)/i.test(text),
      vision: /gemini|vision|multimodal/i.test(text),
      embeddings: (model.supportedGenerationMethods ?? []).includes("embedContent"),
      fim: false,
      structuredOutput: true
    },
    contextWindow: model.inputTokenLimit ?? 128_000,
    maxOutputTokens: model.outputTokenLimit ?? 16_000,
    supportedReasoningEfforts: /^gemini-3(?:\.|-|$)/i.test(id)
      ? ["minimal", "low", "medium", "high"]
      : undefined,
    privacyClass: "confidential",
    pricing: googlePricing(id),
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
      supportedGenerationMethods: model.supportedGenerationMethods
    }
  };
}

function googleThinkingLevel(
  effort: NonNullable<ProviderRequest["executionSettings"]>["reasoningEffort"]
): "MINIMAL" | "LOW" | "MEDIUM" | "HIGH" {
  if (
    !effort ||
    effort === "none" ||
    effort === "xhigh" ||
    effort === "ultra" ||
    effort === "max"
  ) {
    throw new Error(
      `Google thinkingLevel cannot reproduce reasoning effort ${String(effort)}.`
    );
  }
  return effort.toUpperCase() as "MINIMAL" | "LOW" | "MEDIUM" | "HIGH";
}

function googlePricing(id: string): ModelDescriptor["pricing"] {
  return (
    lookupModelPricing("google", id)?.pricing ?? {
      inputPerMillionUsd: 0,
      outputPerMillionUsd: 0
    }
  );
}

function googleToolMode(
  choice: ProviderRequest["toolChoice"]
): "AUTO" | "ANY" | "NONE" {
  if (choice === "required") return "ANY";
  if (choice === "none") return "NONE";
  return "AUTO";
}

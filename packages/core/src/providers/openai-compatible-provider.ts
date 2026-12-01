import type {
  CompletionCandidate,
  CompletionRequest,
  ModelDescriptor,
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
type BaseUrlValue = string | (() => string | undefined);

interface OpenAICompatibleResponseBody {
  model?: string;
  choices?: Array<{
    message?: {
      content?: string | null;
      tool_calls?: OpenAIToolCall[];
    };
    finish_reason?: string | null;
  }>;
  usage?: {
    prompt_tokens?: number;
    completion_tokens?: number;
    total_cost?: number;
    prompt_tokens_details?: { cached_tokens?: number };
    completion_tokens_details?: { reasoning_tokens?: number };
  };
  streamedChunks?: number;
}

export interface OpenAICompatibleOptions {
  id: string;
  baseUrl: BaseUrlValue;
  secretName?: string;
  getSecret?: SecretGetter;
  privacyClass?: ModelDescriptor["privacyClass"];
  defaultModels?: string[];
  local?: boolean;
  contextWindow?: number;
  maxOutputTokens?: number;
  reasoningEffort?: ReasoningEffort;
}

export class OpenAICompatibleProvider implements ModelProvider {
  readonly id: string;
  private readonly baseUrlValue: BaseUrlValue;
  private readonly secretName?: string;
  private readonly getSecret: SecretGetter;
  private readonly privacyClass: ModelDescriptor["privacyClass"];
  private readonly defaultModels: string[];
  private readonly local: boolean;
  private readonly contextWindow: number;
  private readonly maxOutputTokens: number;
  private readonly reasoningEffort?: ReasoningEffort;

  constructor(options: OpenAICompatibleOptions) {
    this.id = options.id;
    this.baseUrlValue = options.baseUrl;
    this.secretName = options.secretName;
    this.getSecret = options.getSecret ?? (async () => undefined);
    this.privacyClass = options.privacyClass ?? "confidential";
    this.defaultModels = options.defaultModels ?? [];
    this.local = options.local ?? false;
    this.contextWindow =
      options.contextWindow ?? (this.local ? 8_192 : 128_000);
    this.maxOutputTokens =
      options.maxOutputTokens ?? (this.local ? 4_096 : 16_000);
    this.reasoningEffort = options.reasoningEffort;
  }

  isAvailable(): boolean {
    return true;
  }

  async listModels(): Promise<ModelDescriptor[]> {
    try {
      const response = await fetch(`${this.baseUrl()}/models`, {
        headers: await this.headers()
      });
      if (!response.ok) throw new Error("models unavailable");
      const body = (await response.json()) as {
        data?: Array<{ id: string; owned_by?: string }>;
      };
      return (body.data ?? []).map((model) => this.descriptor(model.id));
    } catch {
      return this.defaultModels.map((model) => this.descriptor(model));
    }
  }

  async complete(request: ProviderRequest): Promise<ProviderResponse> {
    const started = performance.now();
    let response: Response;
    try {
      response = await fetch(`${this.baseUrl()}/chat/completions`, {
        method: "POST",
        headers: await this.headers(request.idempotencyKey),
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
          tool_choice:
            request.toolChoice === "none"
              ? "none"
              : request.tools?.length
                ? request.toolChoice ?? "auto"
                : undefined,
          reasoning_effort:
            request.executionSettings?.reasoningEffort ?? this.reasoningEffort,
          prompt_cache_key: request.cacheKey,
          stream: this.local || undefined,
          stream_options: this.local ? { include_usage: true } : undefined
        }),
        signal: request.signal
      });
    } catch (error) {
      throw new Error(
        `${this.id} request failed before a response: ${fetchFailureMessage(error)}`,
        { cause: error }
      );
    }
    if (!response.ok) {
      const failureBody = await response.text();
      if (
        this.local &&
        request.tools?.length &&
        response.status >= 500 &&
        /invalid tool call arguments|unexpected end of json|tool call.*(?:json|argument)/i.test(
          failureBody
        )
      ) {
        return this.complete({
          ...request,
          messages: withLeadingSystemInstruction(
            request.messages,
            "Native tool serialization failed. Do not emit a native tool call. Return one compact, valid JSON agent action in message content instead. Use type tool with tool and args for a single file write, type patch with a unified diff, or type finish only when the requested implementation is already verified."
          ),
          tools: undefined,
          toolChoice: "none",
          responseFormat: "json",
          idempotencyKey: request.idempotencyKey
            ? `${request.idempotencyKey}:text-action-retry`
            : undefined
        });
      }
      throw new Error(
        `${this.id} request failed: ${response.status} ${failureBody}`
      );
    }
    const contentType = response.headers?.get?.("content-type") ?? "";
    const body = /text\/event-stream|application\/x-ndjson/i.test(contentType)
      ? parseOpenAIEventStream(await response.text())
      : ((await response.json()) as OpenAICompatibleResponseBody);
    const message = body.choices?.[0]?.message;
    const content = message?.content ?? "";
    const toolCalls = parseOpenAIToolCalls(message?.tool_calls);
    if (!content && !toolCalls.length) {
      throw new Error(`${this.id} returned neither content nor tool calls.`);
    }
    return {
      model: body.model ?? request.model,
      content,
      toolCalls: toolCalls.length ? toolCalls : undefined,
      usage: {
        inputTokens: body.usage?.prompt_tokens ?? 0,
        outputTokens: body.usage?.completion_tokens ?? 0,
        cachedInputTokens:
          body.usage?.prompt_tokens_details?.cached_tokens ?? 0,
        uncachedInputTokens: Math.max(
          0,
          (body.usage?.prompt_tokens ?? 0) -
            (body.usage?.prompt_tokens_details?.cached_tokens ?? 0)
        ),
        reasoningTokens:
          body.usage?.completion_tokens_details?.reasoning_tokens ?? 0,
        totalCostUsd: body.usage?.total_cost ?? 0,
        costSource:
          (body.usage?.total_cost ?? 0) > 0
            ? "provider_reported"
            : this.local
              ? "catalog_estimate"
              : "unknown"
      },
      latencyMs: Math.round(performance.now() - started),
      finishReason: body.choices?.[0]?.finish_reason ?? undefined,
      raw: body
    };
  }

  async completeFim(
    request: CompletionRequest,
    model: string
  ): Promise<CompletionCandidate[]> {
    const started = performance.now();
    const response = await this.complete({
      model,
      messages: [
        {
          role: "system",
          content:
            "Complete code at <CURSOR>. Return only the inserted text, without markdown."
        },
        {
          role: "user",
          content: `${request.prefix}<CURSOR>${request.suffix}`
        }
      ],
      maxTokens: request.maxTokens,
      temperature: 0,
      signal: request.signal
    });
    return [
      {
        text: response.content,
        model: response.model,
        provider: this.id,
        score: 1,
        latencyMs: Math.round(performance.now() - started),
        totalCostUsd: response.usage.totalCostUsd,
        cacheHit: false,
        usage: response.usage
      }
    ];
  }

  private descriptor(model: string): ModelDescriptor {
    const parameterCountBillions = inferParameterCountBillions(model);
    const reasoning =
      !this.local ||
      /(?:^|[/:_-])(?:r1|qwq|reasoning|think)(?:[/:_-]|$)/i.test(model);
    return {
      id: model,
      provider: this.id,
      displayName: model,
      capabilities: {
        chat: true,
        tools: true,
        reasoning,
        vision: false,
        embeddings: false,
        fim: true,
        structuredOutput: true
      },
      contextWindow: this.contextWindow,
      maxOutputTokens: this.maxOutputTokens,
      privacyClass: this.privacyClass,
      pricing: { inputPerMillionUsd: 0, outputPerMillionUsd: 0 },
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
        local: this.local,
        ...(parameterCountBillions !== undefined
          ? { parameterCountBillions }
          : {})
      }
    };
  }

  private async headers(
    idempotencyKey?: string
  ): Promise<Record<string, string>> {
    const secret = this.secretName
      ? await this.getSecret(this.secretName)
      : undefined;
    if (this.secretName && !secret) {
      throw new Error(`${this.id} credential is not configured.`);
    }
    return {
      "Content-Type": "application/json",
      ...(secret ? { Authorization: `Bearer ${secret}` } : {}),
      ...(idempotencyKey ? { "Idempotency-Key": idempotencyKey } : {})
    };
  }

  private baseUrl(): string {
    const value =
      typeof this.baseUrlValue === "function"
        ? this.baseUrlValue()
        : this.baseUrlValue;
    const trimmed = value?.trim();
    if (!trimmed) {
      throw new Error(`${this.id} base URL is not configured.`);
    }
    return trimmed.replace(/\/$/, "");
  }
}

function withLeadingSystemInstruction(
  messages: ProviderRequest["messages"],
  instruction: string
): ProviderRequest["messages"] {
  const systemContent = messages
    .filter((message) => message.role === "system")
    .map((message) => message.content.trim())
    .filter(Boolean);
  const conversation = messages.filter((message) => message.role !== "system");
  return [
    {
      role: "system",
      content: [...systemContent, instruction].join("\n\n")
    },
    ...conversation
  ];
}

export function parseOpenAIEventStream(
  payload: string
): OpenAICompatibleResponseBody {
  let model: string | undefined;
  let content = "";
  let finishReason: string | null | undefined;
  let usage: OpenAICompatibleResponseBody["usage"];
  let streamedChunks = 0;
  const toolCalls = new Map<
    number,
    { id?: string; type?: string; function: { name: string; arguments: string } }
  >();

  for (const rawLine of payload.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith(":")) continue;
    const serialized = line.startsWith("data:")
      ? line.slice("data:".length).trim()
      : line;
    if (!serialized || serialized === "[DONE]") continue;
    let chunk: {
      model?: string;
      choices?: Array<{
        delta?: {
          content?: string | null;
          tool_calls?: Array<{
            index?: number;
            id?: string;
            type?: string;
            function?: { name?: string; arguments?: string };
          }>;
        };
        finish_reason?: string | null;
      }>;
      usage?: OpenAICompatibleResponseBody["usage"];
    };
    try {
      chunk = JSON.parse(serialized) as typeof chunk;
    } catch {
      continue;
    }
    streamedChunks += 1;
    model = chunk.model ?? model;
    usage = chunk.usage ?? usage;
    const choice = chunk.choices?.[0];
    content += choice?.delta?.content ?? "";
    finishReason = choice?.finish_reason ?? finishReason;
    for (const delta of choice?.delta?.tool_calls ?? []) {
      const index = delta.index ?? toolCalls.size;
      const current = toolCalls.get(index) ?? {
        function: { name: "", arguments: "" }
      };
      if (delta.id) current.id = delta.id;
      if (delta.type) current.type = delta.type;
      current.function.name += delta.function?.name ?? "";
      current.function.arguments += delta.function?.arguments ?? "";
      toolCalls.set(index, current);
    }
  }

  return {
    model,
    choices: [
      {
        message: {
          content,
          tool_calls: toolCalls.size
            ? [...toolCalls.entries()]
                .sort(([left], [right]) => left - right)
                .map(([, call]) => call)
            : undefined
        },
        finish_reason: finishReason
      }
    ],
    usage,
    streamedChunks
  };
}

function fetchFailureMessage(error: unknown): string {
  if (!(error instanceof Error)) return String(error);
  const cause = error.cause as
    | { code?: unknown; message?: unknown }
    | undefined;
  const code = typeof cause?.code === "string" ? cause.code : undefined;
  const detail =
    typeof cause?.message === "string" && cause.message !== error.message
      ? cause.message
      : undefined;
  return [code, detail, error.message].filter(Boolean).join(": ");
}

function inferParameterCountBillions(model: string): number | undefined {
  const match = model.match(/(?:^|[/:_-])(\d+(?:\.\d+)?)b(?:[/:_-]|$)/i);
  const parsed = match ? Number(match[1]) : Number.NaN;
  return Number.isFinite(parsed) && parsed > 0 ? parsed : undefined;
}

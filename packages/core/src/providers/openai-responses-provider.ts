import type {
  CompletionCandidate,
  CompletionRequest,
  ModelDescriptor,
  ProviderMessage,
  ProviderRequest,
  ProviderResponse,
  ProviderToolCall,
  ToolDefinition
} from "@orchize/contracts";
import { randomUUID } from "node:crypto";
import type { ModelProvider } from "./model-provider.js";
import { openAiOfficialModelProfile } from "./openai-model-catalog.js";

type SecretGetter = (name: string) => Promise<string | undefined>;

interface OpenAIResponsesOptions {
  getSecret: SecretGetter;
  baseUrl?: string;
  defaultModels?: string[];
  fetchImpl?: typeof fetch;
}

interface ResponsesOutputItem {
  type?: string;
  role?: string;
  id?: string;
  call_id?: string;
  name?: string;
  arguments?: string;
  content?: Array<{ type?: string; text?: string }>;
}

const OPENAI_MIN_OUTPUT_TOKENS = 16;

export class OpenAIResponsesProvider implements ModelProvider {
  readonly id = "openai";
  private readonly baseUrl: string;
  private readonly defaultModels: string[];
  private readonly fetchImpl: typeof fetch;
  private readonly modelsWithoutTemperature = new Set<string>();

  constructor(options: OpenAIResponsesOptions) {
    this.baseUrl = (options.baseUrl ?? "https://api.openai.com/v1").replace(
      /\/$/,
      ""
    );
    this.defaultModels = options.defaultModels ?? [];
    this.getSecret = options.getSecret;
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch;
  }

  private readonly getSecret: SecretGetter;

  isAvailable(): boolean {
    return true;
  }

  async listModels(): Promise<ModelDescriptor[]> {
    try {
      const response = await this.fetchImpl(`${this.baseUrl}/models`, {
        headers: await this.headers()
      });
      if (!response.ok) throw new Error("models unavailable");
      const body = (await response.json()) as {
        data?: Array<{ id: string }>;
      };
      const ids = body.data?.map((model) => model.id) ?? [];
      return ids.map((id) => descriptor(id));
    } catch {
      return this.defaultModels.map((id) => descriptor(id));
    }
  }

  async complete(request: ProviderRequest): Promise<ProviderResponse> {
    const started = performance.now();
    const { instructions, input } = toResponsesInput(request.messages);
    const requestBody: Record<string, unknown> = {
      model: request.model,
      instructions: instructions || undefined,
      input,
      max_output_tokens:
        request.maxTokens === undefined
          ? undefined
          : Math.max(OPENAI_MIN_OUTPUT_TOKENS, request.maxTokens),
      text: toResponsesText(request),
      tools: toResponsesTools(request.tools),
      tool_choice: request.tools?.length
        ? responsesToolChoice(request.toolChoice)
        : undefined,
      reasoning: request.executionSettings?.reasoningEffort
        ? { effort: request.executionSettings.reasoningEffort }
        : undefined,
      prompt_cache_key: request.cacheKey,
      store: false
    };
    if (
      request.temperature !== undefined &&
      !this.modelsWithoutTemperature.has(request.model)
    ) {
      requestBody.temperature = request.temperature;
    }
    let response = await this.postResponse(
      requestBody,
      request.signal,
      request.idempotencyKey
    );
    if (!response.ok) {
      let errorBody = await response.text();
      if (
        requestBody.temperature !== undefined &&
        isUnsupportedTemperatureError(response.status, errorBody)
      ) {
        this.modelsWithoutTemperature.add(request.model);
        delete requestBody.temperature;
        response = await this.postResponse(
          requestBody,
          request.signal,
          request.idempotencyKey
            ? `${request.idempotencyKey}:without-temperature`
            : undefined
        );
        if (!response.ok) errorBody = await response.text();
      }
      if (!response.ok) {
        throw new Error(
          `OpenAI Responses request failed: ${response.status} ${errorBody}`
        );
      }
    }
    const body = (await response.json()) as {
      model?: string;
      output?: ResponsesOutputItem[];
      output_text?: string;
      usage?: {
        input_tokens?: number;
        output_tokens?: number;
        total_cost?: number;
        input_tokens_details?: { cached_tokens?: number };
        output_tokens_details?: { reasoning_tokens?: number };
      };
      status?: string;
    };
    const parsed = parseResponsesOutput(body.output ?? [], body.output_text);
    if (!parsed.content && !parsed.toolCalls.length) {
      throw new Error("OpenAI Responses returned neither content nor tool calls.");
    }
    return {
      model: body.model ?? request.model,
      content: parsed.content,
      toolCalls: parsed.toolCalls.length ? parsed.toolCalls : undefined,
      usage: {
        inputTokens: body.usage?.input_tokens ?? 0,
        outputTokens: body.usage?.output_tokens ?? 0,
        cachedInputTokens:
          body.usage?.input_tokens_details?.cached_tokens ?? 0,
        uncachedInputTokens: Math.max(
          0,
          (body.usage?.input_tokens ?? 0) -
            (body.usage?.input_tokens_details?.cached_tokens ?? 0)
        ),
        reasoningTokens:
          body.usage?.output_tokens_details?.reasoning_tokens ?? 0,
        totalCostUsd: body.usage?.total_cost ?? 0,
        costSource:
          (body.usage?.total_cost ?? 0) > 0
            ? "provider_reported"
            : "unknown"
      },
      latencyMs: Math.round(performance.now() - started),
      finishReason: body.status,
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

  private async headers(
    idempotencyKey?: string
  ): Promise<Record<string, string>> {
    const apiKey = await this.getSecret("openai");
    if (!apiKey) throw new Error("OpenAI credential is not configured.");
    return {
      Authorization: `Bearer ${apiKey}`,
      "Content-Type": "application/json",
      ...(idempotencyKey ? { "Idempotency-Key": idempotencyKey } : {})
    };
  }

  private async postResponse(
    body: Record<string, unknown>,
    signal?: AbortSignal,
    idempotencyKey?: string
  ): Promise<Response> {
    return this.fetchImpl(`${this.baseUrl}/responses`, {
      method: "POST",
      headers: await this.headers(idempotencyKey),
      body: JSON.stringify(body),
      signal
    });
  }
}

function isUnsupportedTemperatureError(status: number, body: string): boolean {
  return (
    status === 400 &&
    /unsupported parameter/i.test(body) &&
    /temperature/i.test(body)
  );
}

function toResponsesInput(messages: ProviderMessage[]): {
  instructions: string;
  input: unknown[];
} {
  const instructions = messages
    .filter((message) => message.role === "system")
    .map((message) => message.content)
    .join("\n");
  const input: unknown[] = [];
  for (const message of messages) {
    if (message.role === "system") continue;
    if (message.role === "tool") {
      input.push({
        type: "function_call_output",
        call_id: message.toolCallId ?? message.name ?? randomUUID(),
        output: message.content
      });
      continue;
    }
    if (message.role === "assistant" && message.toolCalls?.length) {
      if (message.content) {
        input.push({
          role: "assistant",
          content: [{ type: "output_text", text: message.content }]
        });
      }
      for (const call of message.toolCalls) {
        input.push({
          type: "function_call",
          call_id: call.id,
          name: call.name,
          arguments: JSON.stringify(call.arguments)
        });
      }
      continue;
    }
    input.push({
      role: message.role === "assistant" ? "assistant" : "user",
      content: [
        {
          type: message.role === "assistant" ? "output_text" : "input_text",
          text: message.content
        }
      ]
    });
  }
  return { instructions, input };
}

function toResponsesTools(tools: ToolDefinition[] | undefined): unknown {
  if (!tools?.length) return undefined;
  return tools.map((tool) => ({
    type: "function",
    name: tool.name,
    description: tool.description,
    parameters: tool.inputSchema
  }));
}

function toResponsesText(request: ProviderRequest): unknown {
  if (request.responseJsonSchema) {
    return {
      format: {
        type: "json_schema",
        name: request.responseJsonSchema.name,
        description: request.responseJsonSchema.description,
        schema: request.responseJsonSchema.schema,
        strict: request.responseJsonSchema.strict ?? true
      }
    };
  }
  if (request.responseFormat === "json") {
    return { format: { type: "json_object" } };
  }
  return undefined;
}

function responsesToolChoice(
  choice: ProviderRequest["toolChoice"]
): "auto" | "none" | "required" {
  if (choice === "none") return "none";
  if (choice === "required") return "required";
  return "auto";
}

function parseResponsesOutput(
  output: ResponsesOutputItem[],
  outputText?: string
): { content: string; toolCalls: ProviderToolCall[] } {
  const chunks: string[] = [];
  const toolCalls: ProviderToolCall[] = [];
  if (outputText) chunks.push(outputText);
  for (const item of output) {
    if (item.type === "message") {
      for (const block of item.content ?? []) {
        if (block.text) chunks.push(block.text);
      }
    }
    if (item.type === "function_call" && item.name) {
      toolCalls.push({
        id: item.call_id ?? item.id ?? randomUUID(),
        name: item.name,
        arguments: parseArguments(item.arguments ?? "{}"),
        rawArguments: item.arguments
      });
    }
  }
  return { content: chunks.join(""), toolCalls };
}

function parseArguments(value: string): Record<string, unknown> {
  try {
    const parsed = JSON.parse(value) as unknown;
    return parsed && typeof parsed === "object"
      ? (parsed as Record<string, unknown>)
      : {};
  } catch {
    return {};
  }
}

function descriptor(id: string): ModelDescriptor {
  const official = openAiOfficialModelProfile(id);
  return {
    id,
    provider: "openai",
    displayName: id,
    capabilities: {
      chat: true,
      tools: true,
      reasoning: official?.reasoning ?? true,
      vision: true,
      embeddings: false,
      fim: true,
      structuredOutput: true
    },
    contextWindow: official?.contextWindow ?? 400_000,
    maxOutputTokens: official?.maxOutputTokens ?? 32_000,
    supportedReasoningEfforts: official?.supportedReasoningEfforts,
    privacyClass: "confidential",
    pricing: official?.pricing ?? {
      inputPerMillionUsd: 0,
      outputPerMillionUsd: 0
    },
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
      api: "responses",
      pricingStatus: official ? "official" : "unknown",
      ...(official
        ? {
            pricingSource: "official_openai_model_documentation",
            pricingSourceUrl: official.pricingSourceUrl,
            pricingAsOf: official.pricingAsOf
          }
        : {})
    }
  };
}

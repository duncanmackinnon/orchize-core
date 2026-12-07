import type { IncomingHttpHeaders } from "node:http";
import type {
  GatewayMode,
  ProviderMessage,
  ProviderRequest,
  ProviderResponse,
  ProviderToolCall,
  ToolDefinition
} from "@orchize/contracts";

/**
 * The three wire formats the gateway speaks (OpenAI chat completions, OpenAI
 * responses, Anthropic messages). Each dialect only translates its request body
 * and formats results and stream events; routing and execution are shared.
 */
export interface GatewayBody {
  model?: string;
  tools?: unknown[];
  tool_choice?: unknown;
  temperature?: number;
  stream?: boolean;
  altcanvas?: { mode?: GatewayMode; maxBudgetUsd?: number; approved?: boolean };
}

export interface GatewayRequest {
  endpoint: string;
  requestedModel?: string;
  messages: ProviderMessage[];
  tools?: ToolDefinition[];
  toolChoice?: ProviderRequest["toolChoice"];
  maxTokens?: number;
  temperature?: number;
  responseFormat?: "text" | "json";
  mode?: GatewayMode;
  headers?: IncomingHttpHeaders;
  maxBudgetUsd?: number;
  approved?: boolean;
}

export interface GatewayResult {
  id: string;
  response: ProviderResponse;
  altcanvas: Record<string, unknown>;
}

export interface GatewayStream {
  text: (delta: string) => void;
  finish: (result: GatewayResult) => void;
}

export interface GatewayDialect<Body extends GatewayBody> {
  endpoint: string;
  /** The body-specific part of a request; the shared fields come from GatewayBody. */
  translate: (body: Body) => Pick<GatewayRequest, "messages" | "maxTokens" | "responseFormat">;
  formatResponse: (result: GatewayResult) => Record<string, unknown>;
  openStream: (write: (ssePayload: string) => void, id: string, model: string) => GatewayStream;
}

export interface ChatCompletionBody extends GatewayBody {
  messages?: unknown[];
  max_tokens?: number;
  response_format?: { type?: string };
}

export interface ResponsesBody extends GatewayBody {
  instructions?: string;
  input?: unknown;
  max_output_tokens?: number;
  text?: { format?: { type?: string } };
}

export interface AnthropicMessagesBody extends GatewayBody {
  system?: unknown;
  messages?: unknown[];
  max_tokens?: number;
}

const unixSeconds = (): number => Math.floor(Date.now() / 1000);

function sse(write: (ssePayload: string) => void) {
  return (type: string, payload: Record<string, unknown>): void => {
    write(`event: ${type}\ndata: ${JSON.stringify({ type, ...payload })}\n\n`);
  };
}

function openAiUsage({ response }: GatewayResult) {
  const { inputTokens, outputTokens } = response.usage;
  return { prompt_tokens: inputTokens, completion_tokens: outputTokens, total_tokens: inputTokens + outputTokens };
}

function anthropicUsage({ response }: GatewayResult) {
  const { inputTokens, outputTokens, cachedInputTokens } = response.usage;
  return { input_tokens: inputTokens, output_tokens: outputTokens, cache_read_input_tokens: cachedInputTokens ?? 0 };
}

function anthropicStopReason({ response }: GatewayResult): "tool_use" | "max_tokens" | "end_turn" {
  if (response.toolCalls?.length) return "tool_use";
  return response.finishReason === "length" ? "max_tokens" : "end_turn";
}

function responsesObject(id: string, result: GatewayResult) {
  return {
    id, object: "response", created_at: unixSeconds(), status: "completed", model: result.response.model,
    output_text: result.response.content, output: buildResponsesOutput(result.response),
    usage: { input_tokens: result.response.usage.inputTokens, output_tokens: result.response.usage.outputTokens },
    altcanvas: result.altcanvas
  };
}

export const chatDialect: GatewayDialect<ChatCompletionBody> = {
  endpoint: "/v1/chat/completions",
  translate: (body) => ({
    messages: toProviderMessages(body.messages ?? []),
    maxTokens: body.max_tokens,
    responseFormat: body.response_format?.type === "json_object" ? "json" : "text"
  }),
  formatResponse: (result) => {
    const toolCalls = formatOpenAIToolCalls(result.response.toolCalls);
    return {
      id: `chatcmpl-${result.id}`, object: "chat.completion", created: unixSeconds(), model: result.response.model,
      choices: [{
        index: 0,
        message: { role: "assistant", content: result.response.content, ...(toolCalls ? { tool_calls: toolCalls } : {}) },
        finish_reason: result.response.finishReason ?? (toolCalls ? "tool_calls" : "stop")
      }],
      usage: openAiUsage(result),
      altcanvas: result.altcanvas
    };
  },
  openStream: (write, id, model) => {
    const created = unixSeconds();
    const chunk = (delta: Record<string, unknown>, finishReason: string | null = null, extra?: Record<string, unknown>) => {
      write(`data: ${JSON.stringify({
        id: `chatcmpl-${id}`, object: "chat.completion.chunk", created, model,
        choices: [{ index: 0, delta, finish_reason: finishReason }], ...extra
      })}\n\n`);
    };
    chunk({ role: "assistant", content: "" });
    return {
      text: (content) => { chunk({ content }); },
      finish: (result) => {
        const toolCalls = formatOpenAIToolCalls(result.response.toolCalls, true);
        if (toolCalls) chunk({ tool_calls: toolCalls });
        chunk({}, result.response.finishReason ?? (toolCalls ? "tool_calls" : "stop"),
          { usage: openAiUsage(result), altcanvas: result.altcanvas });
        write("data: [DONE]\n\n");
      }
    };
  }
};

export const responsesDialect: GatewayDialect<ResponsesBody> = {
  endpoint: "/v1/responses",
  translate: (body) => ({
    messages: responsesToMessages(body),
    maxTokens: body.max_output_tokens,
    responseFormat: body.text?.format?.type === "json_object" ? "json" : "text"
  }),
  formatResponse: (result) => responsesObject(`resp-${result.id}`, result),
  openStream: (write, id, model) => {
    const event = sse(write);
    const responseId = `resp-${id}`;
    event("response.created", {
      response: { id: responseId, object: "response", created_at: unixSeconds(), status: "in_progress", model }
    });
    return {
      text: (delta) => { event("response.output_text.delta", { response_id: responseId, delta }); },
      finish: (result) => {
        event("response.completed", { response: responsesObject(responseId, result) });
        write("data: [DONE]\n\n");
      }
    };
  }
};

export const anthropicDialect: GatewayDialect<AnthropicMessagesBody> = {
  endpoint: "/v1/messages",
  translate: (body) => ({ messages: anthropicToMessages(body), maxTokens: body.max_tokens, responseFormat: "text" }),
  formatResponse: (result) => {
    const toolUse = (result.response.toolCalls ?? []).map((call) => ({
      type: "tool_use", id: call.id, name: call.name, input: call.arguments
    }));
    const text = result.response.content || toolUse.length === 0 ? [{ type: "text", text: result.response.content }] : [];
    return {
      id: `msg_${result.id}`, type: "message", role: "assistant", model: result.response.model,
      content: [...text, ...toolUse], stop_reason: anthropicStopReason(result), stop_sequence: null,
      usage: anthropicUsage(result), altcanvas: result.altcanvas
    };
  },
  openStream: (write, id, model) => {
    const event = sse(write);
    event("message_start", {
      message: {
        id: `msg_${id}`, type: "message", role: "assistant", model, content: [],
        stop_reason: null, stop_sequence: null, usage: { input_tokens: 0, output_tokens: 0 }
      }
    });
    event("content_block_start", { index: 0, content_block: { type: "text", text: "" } });
    return {
      text: (text) => { event("content_block_delta", { index: 0, delta: { type: "text_delta", text } }); },
      finish: (result) => {
        event("content_block_stop", { index: 0 });
        (result.response.toolCalls ?? []).forEach((call, offset) => {
          const index = offset + 1;
          event("content_block_start", { index, content_block: { type: "tool_use", id: call.id, name: call.name, input: {} } });
          event("content_block_delta", { index, delta: { type: "input_json_delta", partial_json: JSON.stringify(call.arguments) } });
          event("content_block_stop", { index });
        });
        event("message_delta", {
          delta: { stop_reason: anthropicStopReason(result), stop_sequence: null },
          usage: anthropicUsage(result),
          altcanvas: result.altcanvas
        });
        event("message_stop", {});
      }
    };
  }
};

/** The fields every dialect shares, plus the dialect's own translation of its body. */
export function gatewayRequest<Body extends GatewayBody>(
  dialect: GatewayDialect<Body>, body: Body, headers: IncomingHttpHeaders
): GatewayRequest {
  return {
    endpoint: dialect.endpoint,
    requestedModel: body.model,
    tools: normalizeGatewayTools(body.tools),
    toolChoice: normalizeGatewayToolChoice(body.tool_choice),
    temperature: body.temperature,
    mode: resolveVirtualGatewayMode(body.model, body.altcanvas?.mode, headers).mode,
    headers,
    maxBudgetUsd: body.altcanvas?.maxBudgetUsd,
    approved: body.altcanvas?.approved,
    ...dialect.translate(body)
  };
}

export function resolveVirtualGatewayMode(
  requestedModel: string | undefined,
  explicitMode: GatewayMode | undefined,
  headers: IncomingHttpHeaders
): {
  mode: GatewayMode;
  requestedModel: string | undefined;
  virtualModel?: "orchize/auto" | "auto" | "orchize/shadow";
  isAutoVirtual: boolean;
  isShadowVirtual: boolean;
} {
  const normalized = requestedModel?.trim().toLowerCase();
  if (normalized === "orchize/auto" || normalized === "auto") {
    return {
      mode: "route",
      requestedModel: undefined,
      virtualModel: normalized,
      isAutoVirtual: true,
      isShadowVirtual: false
    };
  }
  if (normalized === "orchize/shadow") {
    const mode = gatewayMode(explicitMode, headers);
    return {
      mode,
      requestedModel: undefined,
      virtualModel: "orchize/shadow",
      isAutoVirtual: false,
      isShadowVirtual: mode === "shadow"
    };
  }
  return {
    mode: gatewayMode(explicitMode, headers),
    requestedModel,
    isAutoVirtual: false,
    isShadowVirtual: false
  };
}

function gatewayMode(
  bodyMode: GatewayMode | undefined,
  headers: IncomingHttpHeaders
): GatewayMode {
  const header = headerValue(headers, "x-altcanvas-mode") as GatewayMode | undefined;
  if (bodyMode === "route" || bodyMode === "passthrough" || bodyMode === "shadow") {
    return bodyMode;
  }
  if (header === "route" || header === "passthrough" || header === "shadow") {
    return header;
  }
  return "shadow";
}

// ---- Wire translation ----

type Json = Record<string, unknown>;

const asString = (value: unknown): string | undefined => typeof value === "string" ? value : undefined;
const firstString = (...values: unknown[]): string | undefined => values.map(asString).find((value) => value !== undefined);
const firstObject = (...values: unknown[]): Json | undefined => values.find(isPlainObject);
const objects = (values: readonly unknown[]): Json[] => values.filter(isPlainObject);

function providerRole(role: unknown, allowTool: boolean): ProviderMessage["role"] {
  if (role === "system" || role === "developer") return "system";
  if (role === "assistant" || (allowTool && role === "tool")) return role;
  return "user";
}

function toProviderMessages(raw: unknown[]): ProviderMessage[] {
  return objects(raw).map((message) => {
    const role = providerRole(message.role, true);
    const toolCalls = role === "assistant" && Array.isArray(message.tool_calls)
      ? parseIncomingOpenAIToolCalls(message.tool_calls)
      : [];
    return {
      role,
      content: contentToText(message.content),
      name: asString(message.name),
      toolCallId: asString(message.tool_call_id),
      ...(toolCalls.length ? { toolCalls } : {})
    };
  });
}

function responsesToMessages(body: ResponsesBody): ProviderMessage[] {
  const system: ProviderMessage[] = body.instructions ? [{ role: "system", content: body.instructions }] : [];
  const items = Array.isArray(body.input) ? objects(body.input) : [];
  if (!items.some((item) => "role" in item || item.type === "function_call_output")) {
    return [...system, { role: "user", content: contentToText(body.input ?? "") }];
  }
  return [...system, ...items.map((item): ProviderMessage => item.type === "function_call_output"
    ? { role: "tool", toolCallId: asString(item.call_id), content: contentToText(item.output ?? "") }
    : { role: providerRole(item.role, false), content: contentToText(item.content ?? "") })];
}

function anthropicAssistantMessage(blocks: unknown[]): ProviderMessage {
  const text: string[] = [];
  const toolCalls: ProviderToolCall[] = [];
  for (const block of blocks) {
    if (typeof block === "string") text.push(block);
    else if (!isPlainObject(block)) continue;
    else if (block.type === "text" && typeof block.text === "string") text.push(block.text);
    else if (block.type === "tool_use" && typeof block.name === "string") {
      toolCalls.push({
        id: asString(block.id) ?? `toolu_${toolCalls.length + 1}`,
        name: block.name,
        arguments: firstObject(block.input) ?? {}
      });
    }
  }
  return { role: "assistant", content: text.join("\n"), ...(toolCalls.length ? { toolCalls } : {}) };
}

/** Tool results become tool messages; remaining text stays one message unless only results were sent. */
function anthropicUserMessages(role: ProviderMessage["role"], blocks: unknown[]): ProviderMessage[] {
  const text: string[] = [];
  const results: ProviderMessage[] = [];
  for (const block of blocks) {
    if (typeof block === "string") text.push(block);
    else if (!isPlainObject(block)) continue;
    else if (block.type === "tool_result") {
      const content = contentToText(block.content);
      const flagged = block.is_error === true && !/\berror\b/i.test(content);
      results.push({ role: "tool", toolCallId: asString(block.tool_use_id), content: flagged ? `Error: ${content}` : content });
    } else if (typeof block.text === "string") text.push(block.text);
  }
  return text.length > 0 || results.length === 0 ? [...results, { role, content: text.join("\n") }] : results;
}

function anthropicToMessages(body: AnthropicMessagesBody): ProviderMessage[] {
  const systemText = contentToText(body.system).trim();
  const messages: ProviderMessage[] = systemText ? [{ role: "system", content: systemText }] : [];
  for (const message of objects(body.messages ?? [])) {
    const role = message.role === "assistant" || message.role === "system" ? message.role : "user";
    if (!Array.isArray(message.content)) {
      messages.push({ role, content: contentToText(message.content) });
    } else if (role === "assistant") {
      messages.push(anthropicAssistantMessage(message.content));
    } else {
      messages.push(...anthropicUserMessages(role, message.content));
    }
  }
  return messages;
}

/** Accepts OpenAI function tools and Anthropic tools; gateway tools are read-only pass-throughs. */
function normalizeGatewayTools(rawTools: unknown[] | undefined): ToolDefinition[] | undefined {
  const tools = objects(rawTools ?? []).flatMap((tool): ToolDefinition[] => {
    const fn = tool.type === "function" ? firstObject(tool.function) : undefined;
    const name = firstString(fn?.name, tool.name)?.trim();
    if (!name) return [];
    return [{
      name: name as ToolDefinition["name"],
      description: firstString(fn?.description, tool.description) ?? "",
      inputSchema: firstObject(fn?.parameters, tool.input_schema, tool.inputSchema, tool.parameters) ??
        { type: "object", properties: {} },
      outputSchema: {},
      sideEffects: ["none"],
      minimumTrust: "read_only",
      approvalClass: "never",
      timeoutMs: 30_000,
      idempotent: false,
      controllerOnlyWrite: false,
      redactOutput: false
    }];
  });
  return tools.length > 0 ? tools : undefined;
}

const STRING_TOOL_CHOICES: Readonly<Record<string, ProviderRequest["toolChoice"]>> = {
  none: "none", auto: "auto", required: "required", any: "required"
};
const OBJECT_TOOL_CHOICES = { ...STRING_TOOL_CHOICES, tool: "required", function: "required" } as const;

function normalizeGatewayToolChoice(choice: unknown): ProviderRequest["toolChoice"] {
  const [table, key] = isPlainObject(choice)
    ? [OBJECT_TOOL_CHOICES, asString(choice.type)]
    : [STRING_TOOL_CHOICES, asString(choice)];
  return key !== undefined && Object.hasOwn(table, key) ? table[key as keyof typeof table] : undefined;
}

function formatOpenAIToolCalls(
  toolCalls: ProviderToolCall[] | undefined,
  includeIndex = false
): Json[] | undefined {
  if (!toolCalls?.length) return undefined;
  return toolCalls.map((call, index) => ({
    ...(includeIndex ? { index } : {}),
    id: call.id,
    type: "function",
    function: { name: call.name, arguments: call.rawArguments ?? JSON.stringify(call.arguments) }
  }));
}

function buildResponsesOutput(response: ProviderResponse): Json[] {
  const calls = response.toolCalls ?? [];
  const message = response.content || calls.length === 0
    ? [{ type: "message", role: "assistant", content: [{ type: "output_text", text: response.content }] }]
    : [];
  return [...message, ...calls.map((call) => ({
    type: "function_call",
    call_id: call.id,
    name: call.name,
    arguments: call.rawArguments ?? JSON.stringify(call.arguments)
  }))];
}

function parseJsonObject(text: string | undefined): Json | undefined {
  if (text === undefined) return undefined;
  try {
    return firstObject(JSON.parse(text));
  } catch {
    return undefined;
  }
}

function parseIncomingOpenAIToolCalls(rawCalls: unknown[]): ProviderToolCall[] {
  const parsed: ProviderToolCall[] = [];
  for (const call of objects(rawCalls)) {
    const fn = firstObject(call.function);
    const name = firstString(fn?.name, call.name);
    if (!name) continue;
    const rawArguments = firstString(fn?.arguments, call.arguments);
    parsed.push({
      id: asString(call.id) ?? `call_${parsed.length + 1}`,
      name,
      arguments: firstObject(fn?.arguments, call.arguments) ?? parseJsonObject(rawArguments) ?? {},
      ...(rawArguments !== undefined ? { rawArguments } : {})
    });
  }
  return parsed;
}

function isPlainObject(value: unknown): value is Json {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function textOf(value: unknown): string {
  if (value === undefined || value === null) return "";
  if (isPlainObject(value)) return "text" in value ? textOf(value.text) : JSON.stringify(value);
  return typeof value === "string" ? value : JSON.stringify(value);
}

function contentToText(value: unknown): string {
  return Array.isArray(value) ? value.map(textOf).join("\n") : textOf(value);
}

export function headerValue(headers: IncomingHttpHeaders, key: string): string | undefined {
  const found = Object.entries(headers).find(([name]) => name.toLowerCase() === key)?.[1];
  return Array.isArray(found) ? found[0] : found;
}

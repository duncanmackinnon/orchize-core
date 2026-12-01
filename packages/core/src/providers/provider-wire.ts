import type {
  ProviderMessage,
  ProviderToolCall,
  ToolDefinition
} from "@orchize/contracts";

export interface OpenAIToolCall {
  id?: string;
  type?: string;
  function?: {
    name?: string;
    arguments?: string;
  };
}

export interface AnthropicContentBlock {
  type?: string;
  id?: string;
  name?: string;
  input?: unknown;
  text?: string;
}

export interface GooglePart {
  text?: string;
  functionCall?: {
    id?: string;
    name?: string;
    args?: unknown;
  };
  functionResponse?: {
    id?: string;
    name?: string;
    response?: unknown;
  };
}

export function toOpenAIMessages(messages: ProviderMessage[]): unknown[] {
  return messages.map((message) => {
    if (message.role === "assistant" && message.toolCalls?.length) {
      return {
        role: "assistant",
        content: message.content || null,
        tool_calls: message.toolCalls.map((call) => ({
          id: call.id,
          type: "function",
          function: {
            name: call.name,
            arguments:
              call.rawArguments ?? JSON.stringify(call.arguments)
          }
        }))
      };
    }
    if (message.role === "tool") {
      return {
        role: "tool",
        content: message.content,
        tool_call_id: message.toolCallId,
        name: message.name
      };
    }
    return {
      role: message.role,
      content: message.content,
      ...(message.name ? { name: message.name } : {})
    };
  });
}

export function toAnthropicMessages(messages: ProviderMessage[]): unknown[] {
  const converted = messages
    .filter((message) => message.role !== "system")
    .map((message) => {
      if (message.role === "assistant") {
        return {
          role: "assistant",
          content: [
            ...(message.content
              ? [{ type: "text", text: message.content }]
              : []),
            ...(message.toolCalls ?? []).map((call) => ({
              type: "tool_use",
              id: call.id,
              name: call.name,
              input: call.arguments
            }))
          ]
        };
      }
      if (message.role === "tool") {
        return {
          role: "user",
          content: [
            {
              type: "tool_result",
              tool_use_id: message.toolCallId,
              content: message.content
            }
          ]
        };
      }
      return {
        role: "user",
        content: [{ type: "text", text: message.content }]
      };
    });
  return coalesceContentMessages(converted);
}

export function toGoogleContents(messages: ProviderMessage[]): unknown[] {
  const converted = messages
    .filter((message) => message.role !== "system")
    .map((message) => {
      if (message.role === "assistant") {
        return {
          role: "model",
          parts: [
            ...(message.content ? [{ text: message.content }] : []),
            ...(message.toolCalls ?? []).map((call) => ({
              functionCall: {
                id: call.id,
                name: call.name,
                args: call.arguments
              }
            }))
          ]
        };
      }
      if (message.role === "tool") {
        return {
          role: "user",
          parts: [
            {
              functionResponse: {
                id: message.toolCallId,
                name: message.name,
                response: { output: message.content }
              }
            }
          ]
        };
      }
      return {
        role: "user",
        parts: [{ text: message.content }]
      };
    });
  return coalescePartMessages(converted);
}

export function toOpenAITools(tools: ToolDefinition[] | undefined): unknown {
  if (!tools?.length) return undefined;
  return tools.map((tool) => ({
    type: "function",
    function: {
      name: tool.name,
      description: tool.description,
      parameters: tool.inputSchema
    }
  }));
}

export function toAnthropicTools(
  tools: ToolDefinition[] | undefined
): unknown {
  if (!tools?.length) return undefined;
  return tools.map((tool) => ({
    name: tool.name,
    description: tool.description,
    input_schema: tool.inputSchema
  }));
}

export function toGoogleTools(tools: ToolDefinition[] | undefined): unknown {
  if (!tools?.length) return undefined;
  return [
    {
      functionDeclarations: tools.map((tool) => ({
        name: tool.name,
        description: tool.description,
        parameters: tool.inputSchema
      }))
    }
  ];
}

export function parseOpenAIToolCalls(
  calls: OpenAIToolCall[] | undefined
): ProviderToolCall[] {
  return (calls ?? []).flatMap((call, index) => {
    const name = call.function?.name?.trim();
    if (!name) return [];
    const rawArguments = call.function?.arguments ?? "{}";
    return [
      {
        id: call.id ?? `tool-call-${index + 1}`,
        name,
        arguments: parseToolArguments(rawArguments),
        rawArguments
      }
    ];
  });
}

export function parseAnthropicToolCalls(
  blocks: AnthropicContentBlock[] | undefined
): ProviderToolCall[] {
  return (blocks ?? []).flatMap((block, index) => {
    const name = block.type === "tool_use" ? block.name?.trim() : undefined;
    if (!name) return [];
    return [
      {
        id: block.id ?? `tool-call-${index + 1}`,
        name,
        arguments: asObject(block.input)
      }
    ];
  });
}

export function parseGoogleToolCalls(
  parts: GooglePart[] | undefined
): ProviderToolCall[] {
  return (parts ?? []).flatMap((part, index) => {
    const name = part.functionCall?.name?.trim();
    if (!name) return [];
    return [
      {
        id: part.functionCall?.id ?? `tool-call-${index + 1}`,
        name,
        arguments: asObject(part.functionCall?.args)
      }
    ];
  });
}

export function parseToolArguments(value: string): Record<string, unknown> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(value);
  } catch {
    throw new Error("Provider returned malformed JSON tool arguments.");
  }
  return asObject(parsed);
}

function asObject(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error("Provider tool arguments must be a JSON object.");
  }
  return value as Record<string, unknown>;
}

function coalesceContentMessages(
  messages: Array<{ role: string; content: unknown[] }>
): Array<{ role: string; content: unknown[] }> {
  const result: Array<{ role: string; content: unknown[] }> = [];
  for (const message of messages) {
    const previous = result.at(-1);
    if (previous?.role === message.role) {
      previous.content.push(...message.content);
    } else {
      result.push({
        role: message.role,
        content: [...message.content]
      });
    }
  }
  return result;
}

function coalescePartMessages(
  messages: Array<{ role: string; parts: unknown[] }>
): Array<{ role: string; parts: unknown[] }> {
  const result: Array<{ role: string; parts: unknown[] }> = [];
  for (const message of messages) {
    const previous = result.at(-1);
    if (previous?.role === message.role) {
      previous.parts.push(...message.parts);
    } else {
      result.push({ role: message.role, parts: [...message.parts] });
    }
  }
  return result;
}

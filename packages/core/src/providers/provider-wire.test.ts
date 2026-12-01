import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  parseAnthropicToolCalls,
  parseGoogleToolCalls,
  parseOpenAIToolCalls,
  parseToolArguments,
  toAnthropicMessages,
  toAnthropicTools,
  toGoogleContents,
  toGoogleTools,
  toOpenAIMessages,
  toOpenAITools
} from "./provider-wire.js";
import { ToolRegistry } from "../tools/tool-registry.js";

describe("provider tool wire formats", () => {
  const tool = new ToolRegistry().get("read_file");

  it("normalizes OpenAI-compatible tool calls", () => {
    assert.deepEqual(
      parseOpenAIToolCalls([
        {
          id: "call-1",
          type: "function",
          function: {
            name: "read_file",
            arguments: '{"path":"src/index.ts","startLine":3}'
          }
        }
      ]),
      [
        {
          id: "call-1",
          name: "read_file",
          arguments: { path: "src/index.ts", startLine: 3 },
          rawArguments: '{"path":"src/index.ts","startLine":3}'
        }
      ]
    );
    assert.deepEqual(toOpenAITools([tool]), [
      {
        type: "function",
        function: {
          name: tool.name,
          description: tool.description,
          parameters: tool.inputSchema
        }
      }
    ]);
  });

  it("normalizes Anthropic and Gemini calls", () => {
    assert.deepEqual(
      parseAnthropicToolCalls([
        {
          type: "tool_use",
          id: "toolu-1",
          name: "search_workspace",
          input: { query: "RouterRuntime" }
        }
      ])[0],
      {
        id: "toolu-1",
        name: "search_workspace",
        arguments: { query: "RouterRuntime" }
      }
    );
    assert.deepEqual(
      parseGoogleToolCalls([
        {
          functionCall: {
            id: "google-1",
            name: "git_status",
            args: {}
          }
        }
      ])[0],
      {
        id: "google-1",
        name: "git_status",
        arguments: {}
      }
    );
    assert.ok(Array.isArray(toAnthropicTools([tool])));
    assert.ok(Array.isArray(toGoogleTools([tool])));
  });

  it("rejects malformed tool arguments", () => {
    assert.throws(
      () => parseToolArguments("{not-json"),
      /malformed JSON tool arguments/
    );
    assert.throws(
      () => parseToolArguments("[]"),
      /must be a JSON object/
    );
  });

  it("replays normalized assistant tool calls and tool results for each provider", () => {
    const messages = [
      { role: "user" as const, content: "Inspect the file." },
      {
        role: "assistant" as const,
        content: "",
        toolCalls: [
          {
            id: "call-1",
            name: "read_file",
            arguments: { path: "src/index.ts" }
          }
        ]
      },
      {
        role: "tool" as const,
        content: "export const value = 1;",
        name: "read_file",
        toolCallId: "call-1"
      }
    ];

    assert.match(JSON.stringify(toOpenAIMessages(messages)), /tool_calls/);
    assert.match(JSON.stringify(toOpenAIMessages(messages)), /tool_call_id/);
    assert.match(JSON.stringify(toAnthropicMessages(messages)), /tool_use/);
    assert.match(JSON.stringify(toAnthropicMessages(messages)), /tool_result/);
    assert.match(JSON.stringify(toGoogleContents(messages)), /functionCall/);
    assert.match(JSON.stringify(toGoogleContents(messages)), /functionResponse/);
  });
});

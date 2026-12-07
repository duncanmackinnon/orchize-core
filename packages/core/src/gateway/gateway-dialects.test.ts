import assert from "node:assert/strict";
import test from "node:test";
import type { ProviderResponse } from "@orchize/contracts";
import { anthropicDialect, chatDialect, gatewayRequest, responsesDialect, type GatewayResult } from "./gateway-dialects.js";

const response = {
  content: "Hello",
  model: "m1",
  usage: { inputTokens: 10, outputTokens: 2, cachedInputTokens: 4, totalCostUsd: 0 },
  toolCalls: [{ id: "c1", name: "lookup", arguments: { q: "x" } }]
} as unknown as ProviderResponse;
const result: GatewayResult = { id: "r1", response, altcanvas: { route: "m1" } };

function events(open: typeof chatDialect.openStream): unknown[] {
  const written: string[] = [];
  const stream = open((chunk) => written.push(chunk), "s1", "m1");
  stream.text("Hel");
  stream.text("lo");
  stream.finish(result);
  return written.map((chunk): unknown => chunk === "data: [DONE]\n\n" ? "[DONE]" : JSON.parse(chunk.slice(chunk.indexOf("data: ") + 6)));
}

test("chat completions stream opens with the role, ends with tool calls, usage and [DONE]", () => {
  const chunks = events(chatDialect.openStream) as { id?: string; choices?: { delta: unknown; finish_reason: string | null }[]; usage?: unknown }[];
  assert.deepEqual(chunks.map((chunk) => chunk === ("[DONE]" as never) ? chunk : chunk.choices?.[0]?.delta), [
    { role: "assistant", content: "" }, { content: "Hel" }, { content: "lo" },
    { tool_calls: [{ index: 0, id: "c1", type: "function", function: { name: "lookup", arguments: "{\"q\":\"x\"}" } }] },
    {}, "[DONE]"
  ]);
  assert.equal(chunks[0]?.id, "chatcmpl-s1");
  const last = chunks[4];
  assert.equal(last?.choices?.[0]?.finish_reason, "tool_calls");
  assert.deepEqual(last.usage, { prompt_tokens: 10, completion_tokens: 2, total_tokens: 12 });
});

test("responses stream emits created, deltas and the completed response", () => {
  const chunks = events(responsesDialect.openStream) as { type?: string; delta?: string; response?: { id: string; output_text?: string } }[];
  assert.deepEqual(chunks.map((chunk) => chunk.type ?? chunk), [
    "response.created", "response.output_text.delta", "response.output_text.delta", "response.completed", "[DONE]"
  ]);
  assert.deepEqual([chunks[3]?.response?.id, chunks[3]?.response?.output_text], ["resp-s1", "Hello"]);
});

test("anthropic stream wraps text and each tool call in content blocks", () => {
  const chunks = events(anthropicDialect.openStream) as { type: string; index?: number; delta?: { stop_reason?: string } }[];
  assert.deepEqual(chunks.map((chunk) => `${chunk.type}${chunk.index ?? ""}`), [
    "message_start", "content_block_start0", "content_block_delta0", "content_block_delta0", "content_block_stop0",
    "content_block_start1", "content_block_delta1", "content_block_stop1", "message_delta", "message_stop"
  ]);
  assert.equal(chunks[8]?.delta?.stop_reason, "tool_use");
});

test("non-streaming formats carry ids, usage and tool calls", () => {
  const anthropic = anthropicDialect.formatResponse(result) as { id: string; content: { type: string }[]; usage: unknown };
  assert.equal(anthropic.id, "msg_r1");
  assert.deepEqual(anthropic.content.map((block) => block.type), ["text", "tool_use"]);
  assert.deepEqual(anthropic.usage, { input_tokens: 10, output_tokens: 2, cache_read_input_tokens: 4 });
  const chat = chatDialect.formatResponse(result) as { choices: { finish_reason: string }[] };
  assert.equal(chat.choices[0]?.finish_reason, "tool_calls");
  assert.equal((responsesDialect.formatResponse(result) as { id: string }).id, "resp-r1");
});

test("a request takes shared fields from the body and the rest from the dialect", () => {
  const request = gatewayRequest(chatDialect, {
    model: "orchize/auto", messages: [{ role: "user", content: "hi" }], max_tokens: 5,
    response_format: { type: "json_object" }, altcanvas: { maxBudgetUsd: 1 }
  }, {});
  assert.equal(request.endpoint, "/v1/chat/completions");
  assert.equal(request.mode, "route");
  assert.equal(request.maxTokens, 5);
  assert.equal(request.responseFormat, "json");
  assert.equal(request.maxBudgetUsd, 1);
  assert.equal(request.messages[0]?.content, "hi");
});

import assert from "node:assert/strict";
import { test } from "node:test";
import { ToolRegistry } from "../tools/tool-registry.js";
import {
  AnthropicProvider,
  selectAnthropicCacheTtl,
  type AnthropicCacheDiagnostics
} from "./anthropic-provider.js";

test("Anthropic normalizes disjoint cache categories into inclusive ledger input", async t => {
  const responses = [
    { input_tokens: 50, cache_read_input_tokens: 100_000, cache_creation_input_tokens: 4_000, output_tokens: 75 },
    { input_tokens: 50, output_tokens: 75 }
  ];
  const requests: Record<string, unknown>[] = [];
  t.mock.method(globalThis, "fetch", async (_url: unknown, options: RequestInit) => {
    requests.push(JSON.parse(String(options.body)) as Record<string, unknown>);
    return Response.json({ model: "test-model", content: [{ type: "text", text: "result" }],
      usage: responses.shift(), stop_reason: "end_turn" });
  });
  const provider = new AnthropicProvider(async () => "test-key");
  const cached = await provider.complete({ model: "test-model", cacheTtl: "1h",
    messages: [{ role: "system", content: "Stable instructions" }, { role: "user", content: "Question" }] });
  assert.deepEqual(cached.usage, { inputTokens: 104_050, outputTokens: 75, cachedInputTokens: 100_000,
    cacheWriteInputTokens: 4_000, uncachedInputTokens: 50, totalCostUsd: 0, costSource: "unknown" });
  assert.equal(cached.usage.inputTokens, cached.usage.cachedInputTokens! +
    cached.usage.cacheWriteInputTokens! + cached.usage.uncachedInputTokens!);
  assert.deepEqual(requests[0]?.system, [{ type: "text", text: "Stable instructions",
    cache_control: { type: "ephemeral", ttl: "1h" } }]);
  const fresh = await provider.complete({ model: "test-model", messages: [{ role: "user", content: "Question" }] });
  assert.equal(fresh.usage.inputTokens, 50);
  assert.equal(fresh.usage.uncachedInputTokens, 50);
  assert.equal(fresh.usage.cachedInputTokens, 0);
  assert.equal(fresh.usage.cacheWriteInputTokens, 0);
});

test("Anthropic places rolling prefix breakpoints across tools, system, and multi-turn messages and records 5m/1h cache buckets", async t => {
  const requests: Record<string, unknown>[] = [];
  t.mock.method(globalThis, "fetch", async (_url: unknown, options: RequestInit) => {
    requests.push(JSON.parse(String(options.body)) as Record<string, unknown>);
    return Response.json({
      model: "claude-sonnet-4-6",
      content: [{ type: "text", text: "Applied fix" }],
      usage: {
        input_tokens: 120,
        output_tokens: 45,
        cache_read_input_tokens: 8_000,
        cache_creation: {
          ephemeral_5m_input_tokens: 1_500,
          ephemeral_1h_input_tokens: 0
        }
      },
      stop_reason: "end_turn"
    });
  });

  const registry = new ToolRegistry();
  const provider = new AnthropicProvider(async () => "test-key");
  const response = await provider.complete({
    model: "claude-sonnet-4-6",
    tools: [registry.get("read_file"), registry.get("write_file")],
    messages: [
      { role: "system", content: "Follow workspace rules." },
      { role: "user", content: "Inspect src/index.ts" },
      {
        role: "assistant",
        content: "",
        toolCalls: [{ id: "toolu-1", name: "read_file", arguments: { path: "src/index.ts" } }]
      },
      { role: "tool", toolCallId: "toolu-1", name: "read_file", content: "export const x = 1;" }
    ]
  });

  const sent = requests[0]!;
  const tools = sent.tools as Array<Record<string, unknown>>;
  assert.equal(tools[0]?.cache_control, undefined);
  assert.deepEqual(tools[1]?.cache_control, { type: "ephemeral", ttl: "5m" });
  const messages = sent.messages as Array<{ role: string; content: Array<Record<string, unknown>> }>;
  assert.equal(messages.length, 3);
  assert.equal(messages[0]!.content[0]!.cache_control, undefined);
  assert.deepEqual(messages[1]!.content[0]!.cache_control, { type: "ephemeral", ttl: "5m" });
  assert.equal(messages[2]!.content[0]!.cache_control, undefined);

  assert.equal(response.usage.cacheWriteInputTokens, 1_500);
  assert.equal(response.usage.inputTokens, 9_620);
  const diagnostics = (response.raw as { orchizeCacheDiagnostics: AnthropicCacheDiagnostics })
    .orchizeCacheDiagnostics;
  assert.deepEqual(diagnostics, {
    requestedTtl: "5m",
    ephemeral5mWriteTokens: 1_500,
    ephemeral1hWriteTokens: 0,
    breakpointsPlaced: 3
  });
});

test("selectAnthropicCacheTtl chooses 1h only when a >5m and <=60m idle gap has follow-up turns", () => {
  assert.equal(selectAnthropicCacheTtl({ expectedIdleGapMinutes: 2, expectedFollowUpTurns: 5 }), "5m");
  assert.equal(selectAnthropicCacheTtl({ expectedIdleGapMinutes: 5, expectedFollowUpTurns: 3 }), "5m");
  assert.equal(selectAnthropicCacheTtl({ expectedIdleGapMinutes: 15, expectedFollowUpTurns: 0 }), "5m");
  assert.equal(selectAnthropicCacheTtl({ expectedIdleGapMinutes: 15, expectedFollowUpTurns: 2 }), "1h");
  assert.equal(selectAnthropicCacheTtl({ expectedIdleGapMinutes: 90, expectedFollowUpTurns: 4 }), "5m");
});

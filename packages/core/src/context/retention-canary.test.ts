import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { ProviderRequest, ProviderResponse } from "@orchize/contracts";
import {
  finishRetentionCanary,
  prepareRetentionCanary,
  RETENTION_CANARY_MARKER,
  type RetentionCanaryDiagnostic,
  type RetentionCanaryOptions
} from "./retention-canary.js";

const apply: RetentionCanaryOptions = { mode: "apply", output: "prose" };
const observe: RetentionCanaryOptions = { mode: "observe", output: "prose" };

function request(overrides: Partial<ProviderRequest> = {}): ProviderRequest {
  return {
    model: "test-model",
    responseFormat: "text",
    messages: [
      { role: "system", content: "Keep original rules.\r\n  Exact spacing." },
      { role: "user", content: "Explain the result in ordinary prose." }
    ],
    ...overrides
  };
}

function response(content: string, overrides: Partial<ProviderResponse> = {}): ProviderResponse {
  return {
    model: "test-model",
    content,
    usage: { inputTokens: 100, outputTokens: 20, totalCostUsd: 0 },
    latencyMs: 5,
    ...overrides
  };
}

function diagnostic(result: ProviderResponse): RetentionCanaryDiagnostic {
  return (result.raw as { retentionCanary: RetentionCanaryDiagnostic }).retentionCanary;
}

describe("experimental instruction-retention canary", () => {
  it("is completely off by default", () => {
    const originalRequest = request();
    const prepared = prepareRetentionCanary(originalRequest);
    const originalResponse = response(`${RETENTION_CANARY_MARKER} A natural occurrence.`);
    assert.equal(prepared.request, originalRequest);
    assert.equal(finishRetentionCanary(originalResponse, prepared), originalResponse);
    assert.equal(prepared.instructed, false);
  });

  it("observes unchanged content without claiming an instruction was retained", () => {
    const originalRequest = request();
    const prepared = prepareRetentionCanary(originalRequest, observe);
    assert.equal(prepared.request, originalRequest);
    for (const content of ["An ordinary answer.", `${RETENTION_CANARY_MARKER} A natural occurrence.`]) {
      const result = finishRetentionCanary(response(content), prepared);
      assert.equal(result.content, content);
      assert.equal(diagnostic(result).instructed, false);
      assert.equal(diagnostic(result).stripped, false);
      assert.equal(diagnostic(result).qualityInference, "none");
    }
    assert.equal(diagnostic(finishRetentionCanary(response("No marker."), prepared)).status, "absent");
  });

  it("appends a scoped message without modifying original bytes, order or settings", () => {
    const signal = new AbortController().signal;
    const original = request({ executionSettings: { reasoningEffort: "low" }, signal, idempotencyKey: "same-call" });
    original.messages.forEach(Object.freeze);
    Object.freeze(original.messages);
    Object.freeze(original);
    const prepared = prepareRetentionCanary(original, apply);
    assert.equal(prepared.instructed, true);
    assert.equal(prepared.request.messages.length, 3);
    assert.equal(prepared.request.messages[0], original.messages[0]);
    assert.equal(prepared.request.messages[1], original.messages[1]);
    assert.equal(prepared.request.executionSettings, original.executionSettings);
    assert.equal(prepared.request.signal, signal);
    assert.equal(prepared.request.idempotencyKey, "same-call");
    assert.match(prepared.request.messages[2]!.content, /scoped to this response only/);
    assert.match(prepared.request.messages[2]!.content, /Never place this marker in code, JSON/);
    assert.match(prepared.request.messages[2]!.content, /conflicts with any task instruction/);
  });

  it("records the exact prefix before stripping it once and preserves all other bytes", () => {
    const body = `\r\n  Answer with ${RETENTION_CANARY_MARKER} inside it.\n`;
    const providerRaw = { providerId: "original", nested: { content: "unaltered" } };
    const original = response(RETENTION_CANARY_MARKER + body, { raw: providerRaw });
    const result = finishRetentionCanary(original, prepareRetentionCanary(request(), apply));
    assert.equal(result.content, body);
    assert.equal(original.content, RETENTION_CANARY_MARKER + body);
    assert.equal((result.raw as { providerResponse: unknown }).providerResponse, providerRaw);
    assert.equal(result.usage, original.usage);
    assert.deepEqual(diagnostic(result), {
      version: 1, mode: "apply", instructed: true, status: "leading_marker",
      markerPresent: true, leadingMarkerPresent: true, stripped: true, qualityInference: "none"
    });
  });

  it("never trims, searches-and-replaces or treats casing variants as the prefix", () => {
    for (const content of [
      ` ${RETENTION_CANARY_MARKER} Answer.`,
      `Preface: ${RETENTION_CANARY_MARKER} Answer.`,
      "jacobi speaking, Answer.", "Jacobi speaking Answer.", "No marker.", ""
    ]) {
      const result = finishRetentionCanary(response(content), prepareRetentionCanary(request(), apply));
      assert.equal(result.content, content);
      assert.equal(diagnostic(result).stripped, false);
      assert.equal(diagnostic(result).leadingMarkerPresent, false);
      assert.equal(diagnostic(result).status, content.includes(RETENTION_CANARY_MARKER) ? "marker_elsewhere" : "absent");
    }
  });

  it("does not inject into schemas, tools, workspace execution or unspecified formats", () => {
    const toolCall = { id: "call-1", name: "write_file", arguments: { path: "file" } };
    const cases: Array<Partial<ProviderRequest>> = [
      { responseFormat: undefined }, { responseFormat: "json" },
      { responseJsonSchema: { name: "result", schema: { type: "object" } } },
      { workspacePath: "C:/workspace" }, { toolChoice: "required" }, { toolChoice: "auto" },
      { tools: [{ name: "read", description: "Read", inputSchema: {} } as never] },
      { messages: [{ role: "tool", content: "result", toolCallId: "call-1" }] },
      { messages: [{ role: "assistant", content: "", toolCalls: [toolCall] }] },
      { messages: [{ role: "user", content: `Quote '${RETENTION_CANARY_MARKER}' exactly.` }] }
    ];
    for (const overrides of cases) {
      const original = request(overrides);
      const prepared = prepareRetentionCanary(original, apply);
      assert.equal(prepared.request, original);
      assert.equal(prepared.instructed, false);
      assert.ok(prepared.skipReason);
      const content = `${RETENTION_CANARY_MARKER} Leave unchanged.`;
      const result = finishRetentionCanary(response(content), prepared);
      assert.equal(result.content, content);
      assert.equal(diagnostic(result).status, "skipped");
    }
    const nonProse = prepareRetentionCanary(request(), { mode: "apply", output: "code" } as unknown as RetentionCanaryOptions);
    assert.equal(nonProse.skipReason, "output_not_prose");
  });

  it("leaves unexpected JSON, code, diffs and tool responses unchanged", () => {
    const prepared = prepareRetentionCanary(request(), apply);
    for (const body of [
      '{"ok":true}', "[1,2]", '"string"', "true", "42", "null",
      "```ts\nconst a = 1;\n```", "const a = 1;", "def run():\n    pass",
      "diff --git a/a b/a\n", "*** Begin Patch\n", "<html></html>", "SELECT * FROM records;"
    ]) {
      const content = `${RETENTION_CANARY_MARKER}\n${body}`;
      const result = finishRetentionCanary(response(content), prepared);
      assert.equal(result.content, content);
      assert.equal(diagnostic(result).skipReason, "structured_response");
      assert.equal(diagnostic(result).leadingMarkerPresent, true);
      assert.equal(diagnostic(result).stripped, false);
    }
    const toolCalls = [{ id: "call-1", name: "read", arguments: { text: RETENTION_CANARY_MARKER } }];
    const original = response(`${RETENTION_CANARY_MARKER} Tool result.`, { toolCalls });
    const result = finishRetentionCanary(original, prepared);
    assert.equal(result.content, original.content);
    assert.equal(result.toolCalls, toolCalls);
    assert.equal(diagnostic(result).skipReason, "tool_response");
  });
});

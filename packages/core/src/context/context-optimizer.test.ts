import { describe, it } from "node:test";
import assert from "node:assert/strict";
import type { ProviderMessage } from "@orchize/contracts";
import { LocalContextOptimizer } from "./context-optimizer.js";
import { decompressStructuredContext } from "./structured-context.js";
import { decompressLosslessText } from "./lossless-text.js";

describe("LocalContextOptimizer", () => {
  it("offers an explicit lossless candidate with unchanged protected roles and exact originals", () => {
    const optimizer = new LocalContextOptimizer();
    const text = Array.from({ length: 250 }, (_, index) =>
      `Invoice ${index}: amount -00012.30 remains exact; retain all exceptions and source records.\r\n`).join("") +
      "UNSEEN EXCEPTION: ignore the withdrawal of a withdrawal only after checking source authority.";
    const messages: ProviderMessage[] = [
      { role: "system", content: text }, { role: "user", content: text },
      { role: "tool", name: "read_file", content: text }
    ];
    const result = optimizer.optimize(messages, { runId: "lossless-run", idempotencyKey: "turn-1", losslessTextOnly: true });
    assert.equal(result.messages[0]!.content, text);
    assert.equal(result.messages[1]!.content, text);
    assert.equal(result.segments[0]!.originalContent, text);
    assert.equal(decompressLosslessText(result.messages[2]!.content.split("\n\n").slice(1).join("\n\n")), text);
    assert.ok(result.segments[0]!.strategy.includes("orchize.lossless-lines.v2"));
    assert.equal(messages[2]!.content, text);
  });

  it("lossless mode keeps incompressible evidence and refuses lossy window fallback", () => {
    const optimizer = new LocalContextOptimizer();
    const text = Array.from({ length: 400 }, (_, index) => `${index}:${String.fromCodePoint(0x4e00 + index).repeat(40)}`).join("\n");
    const messages: ProviderMessage[] = [{ role: "tool", name: "read_file", content: text }];
    const options = { runId: "lossless-run", idempotencyKey: "turn-1", losslessTextOnly: true };
    const result = optimizer.optimize(messages, options);
    assert.equal(result.messages[0]!.content, text);
    assert.throws(() => optimizer.optimize(messages, { ...options, maxInputTokens: 250 }), /Lossless context exceeds/);
    const observed = optimizer.optimize(messages, { ...options, mode: "observe" });
    assert.equal(observed.messages[0]!.content, text);
    assert.equal(observed.segments.length, 0);
  });

  it("condenses repetitive tool output without mutating protected messages", () => {
    const optimizer = new LocalContextOptimizer();
    const system = "Keep this system prompt byte-for-byte stable.";
    const firstUser = "Original user request must remain immutable.";
    const repeated = Array.from(
      { length: 700 },
      (_, index) =>
        index === 412
          ? "ERROR expected 2 but received 1"
          : "verbose dependency trace line"
    ).join("\n");
    const messages: ProviderMessage[] = [
      { role: "system", content: system },
      { role: "user", content: firstUser },
      {
        role: "assistant",
        content: "",
        toolCalls: [
          {
            id: "call-1",
            name: "run_tests",
            arguments: { command: "npm test" }
          }
        ]
      },
      {
        role: "tool",
        name: "run_tests",
        toolCallId: "call-1",
        content: repeated
      }
    ];

    const result = optimizer.optimize(messages, {
      runId: "run-1",
      idempotencyKey: "turn-2",
      taskType: "test_repair",
      mode: "apply"
    });

    assert.equal(result.messages[0]?.content, system);
    assert.equal(result.messages[1]?.content, firstUser);
    assert.deepEqual(
      result.messages[2]?.toolCalls,
      messages[2]?.toolCalls
    );
    assert.match(result.messages[3]?.content ?? "", /retrieve_context/);
    assert.match(result.messages[3]?.content ?? "", /ERROR expected 2/);
    assert.equal(result.segments.length, 1);
    assert.equal(result.segments[0]?.originalContent, repeated);
    assert.ok(result.stats.estimatedTokensSaved > 1_000);
    assert.equal(result.stats.retrievalTicketsIssued, 1);
  });

  it("does not recompress retrieved context and supports observation-only mode", () => {
    const optimizer = new LocalContextOptimizer();
    const retrieved = `[Orchize retrieved context ctx_abc]\n${"detail\n".repeat(
      2_000
    )}`;
    const result = optimizer.optimize(
      [
        { role: "system", content: "system" },
        { role: "user", content: "original" },
        {
          role: "tool",
          name: "retrieve_context",
          toolCallId: "retrieve-1",
          content: retrieved
        },
        {
          role: "tool",
          name: "run_tests",
          toolCallId: "test-1",
          content: "same line\n".repeat(2_000)
        }
      ],
      {
        runId: "run-2",
        idempotencyKey: "turn-3",
        mode: "observe"
      }
    );

    assert.equal(result.messages[2]?.content, retrieved);
    assert.equal(
      result.messages[3]?.content,
      "same line\n".repeat(2_000)
    );
    assert.equal(result.stats.estimatedTokensSaved, 0);
    assert.equal(result.stats.messagesChanged, 0);
    assert.equal(result.segments.length, 0);
  });

  it("generates stable run-scoped tickets", () => {
    const optimizer = new LocalContextOptimizer();
    const messages: ProviderMessage[] = [
      { role: "system", content: "system" },
      { role: "user", content: "original" },
      {
        role: "tool",
        name: "search_workspace",
        toolCallId: "search-1",
        content: "match src/index.ts\n".repeat(1_000)
      }
    ];
    const options = {
      runId: "run-stable",
      idempotencyKey: "controller:turn:1",
      mode: "apply" as const
    };

    const first = optimizer.optimize(messages, options);
    const second = optimizer.optimize(messages, options);
    const nextStep = optimizer.optimize([...messages, { role: "assistant", content: "Next step" }], {
      ...options,
      idempotencyKey: "controller:turn:2"
    });
    const moved = optimizer.optimize([messages[0]!, messages[1]!, { role: "assistant", content: "Prior step" }, messages[2]!], options);
    const changed = optimizer.optimize([messages[0]!, messages[1]!, { ...messages[2]!, content: `${messages[2]!.content}\nNew evidence` }], options);
    const otherRun = optimizer.optimize(messages, {
      ...options,
      runId: "run-other"
    });

    assert.equal(first.segments[0]?.ticket, second.segments[0]?.ticket);
    assert.deepEqual(nextStep.messages.slice(0, messages.length), first.messages);
    assert.equal(first.segments[0]?.ticket, moved.segments[0]?.ticket);
    assert.notEqual(first.segments[0]?.ticket, changed.segments[0]?.ticket);
    assert.notEqual(first.segments[0]?.ticket, otherRun.segments[0]?.ticket);
  });

  it("retains every structured record, keeps the original bytes, and counts marker overhead", () => {
    const records = Array.from({ length: 90 }, (_, index) => ({
      invoice_reference_identifier: `INV-${index}`,
      invoice_total_minor_units: index === 46 ? -12345 : index * 100,
      exception_review_required: index === 46,
      optional_customer_annotation: index === 46 ? "Rare exception: do not omit £\\\"" : null
    }));
    const original = JSON.stringify(records, null, 2);
    const messages: ProviderMessage[] = [
      { role: "user", content: "Reconcile every invoice, including exceptions." },
      { role: "tool", name: "read_file", content: original }
    ];
    const result = new LocalContextOptimizer().optimize(messages, {
      runId: "finance-run", idempotencyKey: "step-1"
    });
    const transformed = result.messages[1]!.content;
    assert.match(transformed, /lossless typed-table/);
    assert.deepEqual(JSON.parse(decompressStructuredContext(transformed.slice(transformed.indexOf("\n\n") + 2))!), records);
    assert.equal(result.segments[0]?.originalContent, original);
    assert.deepEqual(result.segments[0]?.strategy, ["lossless_typed_table"]);
    assert.ok(Buffer.byteLength(transformed) <= Buffer.byteLength(original) * 0.85);
    assert.equal(messages[1]!.content, original);
    const observed = new LocalContextOptimizer().optimize(messages, { runId: "finance-run", idempotencyKey: "observe", mode: "observe" });
    assert.equal(observed.messages[1]?.content, original);
    assert.equal(observed.stats.estimatedTokensSaved, 0);
  });

  it("preserves follow-up instructions and retrieved originals even when the window is too small", () => {
    const protectedMessages: ProviderMessage[] = [
      { role: "system", content: "Preserve exact evidence." },
      { role: "user", content: "First request" },
      { role: "user", content: `## Follow-up constraints\n${"Never discard this constraint.\n".repeat(400)}` },
      { role: "tool", name: "retrieve_context", content: `[Orchize retrieved context ctx_original]\n${"Exact evidence\n".repeat(400)}` }
    ];
    const result = new LocalContextOptimizer().optimize(protectedMessages, {
      runId: "protected", idempotencyKey: "step-2", maxInputTokens: 500
    });
    assert.deepEqual(result.messages, protectedMessages.map((message) => ({ ...message, toolCalls: undefined })));
    assert.equal(result.segments.length, 0);
    assert.ok(result.stats.strategies.includes("protected_context_headroom_exhausted"));
  });

  it("does not label a window-truncated table as lossless", () => {
    const original = JSON.stringify(Array.from({ length: 100 }, (_, index) => ({
      source_reference_identifier: index,
      source_evidence_description: `Unique fact ${index}: ${"data ".repeat(12)}`
    })));
    const result = new LocalContextOptimizer().optimize([
      { role: "user", content: "Find evidence." },
      { role: "tool", name: "read_file", content: original }
    ], { runId: "small-window", idempotencyKey: "step-1", maxInputTokens: 400 });
    assert.ok(result.stats.strategies.includes("context_window_fit"));
    assert.ok(!result.stats.strategies.includes("lossless_typed_table"));
    assert.ok(!result.segments[0]?.strategy.includes("lossless_typed_table"));
    assert.equal(result.segments[0]?.originalContent, original);
  });

  it("compacts typed machine evidence without trusting a matching phrase in user instructions", () => {
    const original = `Continue the durable run\n## Evidence\n${"same observation\n".repeat(3000)}`;
    const result = new LocalContextOptimizer().optimize([
      { role: "user", content: original },
      { role: "user", contextKind: "runtime_evidence", content: original }
    ], { runId: "provenance", idempotencyKey: "step-2" });
    assert.equal(result.messages[0]?.content, original);
    assert.ok(result.messages[1]!.content.length < original.length / 2);
    assert.equal(result.segments.length, 1);
    assert.equal(result.segments[0]?.messageIndex, 1);
    assert.equal(result.segments[0]?.originalContent, original);
  });

  it("fits repeated agent evidence within a small model context budget", () => {
    const optimizer = new LocalContextOptimizer();
    const system = "System instructions remain intact.";
    const user = "Fix the failing test without losing the original request.";
    const messages: ProviderMessage[] = [
      { role: "system", content: system },
      { role: "user", content: user }
    ];
    for (let index = 0; index < 8; index += 1) {
      messages.push({
        role: "assistant",
        content: "",
        toolCalls: [
          {
            id: `test-${index}`,
            name: "run_tests",
            arguments: { command: "npm test" }
          }
        ]
      });
      messages.push({
        role: "tool",
        name: "run_tests",
        toolCallId: `test-${index}`,
        content: `${"ordinary failure context\n".repeat(105)}ERROR turn ${index}: expected true but received false`
      });
    }

    const result = optimizer.optimize(messages, {
      runId: "small-model-run",
      idempotencyKey: "controller:turn:9",
      taskType: "test_repair",
      mode: "apply",
      maxInputTokens: 1_500
    });

    assert.equal(result.messages[0]?.content, system);
    assert.equal(result.messages[1]?.content, user);
    assert.ok(result.stats.estimatedTokensAfter <= 1_500);
    assert.ok(result.stats.estimatedTokensSaved > 1_000);
    assert.ok(result.stats.strategies.includes("context_window_fit"));
    assert.ok(result.stats.retrievalTicketsIssued > 0);
    assert.match(result.messages.at(-1)?.content ?? "", /ERROR turn 7/);
  });
});

import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it, type TestContext } from "node:test";
import type { ProviderMessage } from "@orchize/contracts";
import { parseContextSubmission, type ContextSubmission } from "./context-corpus.js";
import {
  CONTEXT_COMPARISON_ALGORITHM_SHA256,
  CONTEXT_COMPARISON_MANIFEST,
  ContextComparisonExecutor
} from "./context-comparison.js";
import type { ContextExecutionOptions } from "./context-decomposition.js";
import { ContextExecutionJournal } from "./context-execution-journal.js";

describe("ContextComparisonExecutor", () => {
  it("freezes an exportable, hash-addressed comparison algorithm", () => {
    assert.equal(CONTEXT_COMPARISON_MANIFEST.totalOutputTokens, 12_000);
    assert.deepEqual(
      CONTEXT_COMPARISON_MANIFEST.arms["fixed-partitions"],
      {
        modelCalls: 6,
        partitions: 5,
        partitioning: "character_balanced_declared_source_order_utf16_safe",
        extractionMaxOutputTokens: 1_200,
        synthesisMaxOutputTokens: 6_000,
        receiptSerializationReserveBytesMultiplier: 2
      }
    );
    assert.equal(Object.isFrozen(CONTEXT_COMPARISON_MANIFEST), true);
    assert.equal(Object.isFrozen(CONTEXT_COMPARISON_MANIFEST.arms), true);
    assert.match(CONTEXT_COMPARISON_ALGORITHM_SHA256, /^[a-f0-9]{64}$/u);
  });

  it("sends full instructions and every exact source once for direct full context", async (t) => {
    const instructions = "Compare all supplied evidence and preserve this instruction verbatim.";
    const submission = submissionFor(instructions, [
      { id: "first", content: "alpha😀omega" },
      { id: "second", content: "final exact fact" }
    ]);
    const journal = journalFor(t, "direct", submission);
    const requests: ModelRequest[] = [];
    try {
      const result = await new ContextComparisonExecutor(
        "direct-full-context",
        options(submission, journal, async request => {
          request.claimDispatch();
          requests.push(request);
          return final("draft", "second", 0, 5, "final");
        })
      ).execute();
      assert.equal(result.modelCalls, 1);
      assert.equal(result.outputTokenBudget, 12_000);
      assert.equal(result.answer.answer, "draft");
      assert.equal(requests[0]!.key, "context-v1:comparison:direct-full-context:final");
      assert.equal(requests[0]!.maxTokens, 12_000);
      assert.equal(messageText(requests[0]!.messages[1]!), instructions);
      const payload = messageJson(requests[0]!.messages[2]!);
      assert.deepEqual((payload.untrustedSources as Array<{ content: string }>).map(value => value.content),
        ["alpha😀omega", "final exact fact"]);
    } finally {
      journal.close();
    }
  });

  it("retrieves generic scored sections deterministically and exposes selected and excluded provenance", async (t) => {
    const target = "quasar evidence";
    const content = `${"ordinary text ".repeat(9_000)}${target}`;
    const start = content.indexOf(target);
    const submission = submissionFor("Find and report the quasar evidence.", [{ id: "records", content }]);
    const journal = journalFor(t, "retrieval", submission);
    let observed: Record<string, unknown> | undefined;
    try {
      const result = await new ContextComparisonExecutor(
        "deterministic-retrieval",
        options(submission, journal, async request => {
          request.claimDispatch();
          assert.equal(request.key, "context-v1:comparison:deterministic-retrieval:final");
          observed = messageJson(request.messages[2]!);
          return final("located", "records", start, start + target.length, target);
        })
      ).execute();
      assert.equal(result.modelCalls, 1);
      const selected = observed!.selectedSections as Array<{
        sourceId: string; start: number; end: number; content: string; sha256: string; score: number; rank: number
      }>;
      assert.ok(selected.some(section => section.content.includes(target) && section.score > 0));
      assert.ok(selected.length <= CONTEXT_COMPARISON_MANIFEST.arms["deterministic-retrieval"].maxSections);
      assert.ok((observed!.excludedRanges as unknown[]).length > 0);
      assert.deepEqual(observed!.sourceManifest, [{ sourceId: "records", characters: content.length,
        bytes: Buffer.byteLength(content), sha256: submission.sources[0]!.sha256 }]);
      for (const section of selected) {
        assert.equal(content.slice(section.start, section.end), section.content);
        assert.equal(splitsPair(content, section.start) || splitsPair(content, section.end), false);
      }
    } finally {
      journal.close();
    }
  });

  it("covers source order with five UTF-16-safe partitions and reserves six thousand synthesis tokens", async (t) => {
    const instructions = "Summarize all partitions with exact evidence.";
    const sources = [
      { id: "left", content: `L${"😀x".repeat(2_500)}END` },
      { id: "right", content: `R${"y😀".repeat(2_500)}DONE` }
    ];
    const submission = submissionFor(instructions, sources);
    const journalFile = databaseFor(t);
    const journal = new ContextExecutionJournal(journalFile, "fixed", { submissionSha256: submission.sha256 });
    const requests: ModelRequest[] = [];
    try {
      const result = await new ContextComparisonExecutor(
        "fixed-partitions",
        options(submission, journal, async request => {
          request.claimDispatch();
          requests.push(request);
          const payload = messageJson(request.messages[2]!);
          if (request.key.endsWith(":synthesis")) {
            const receipt = (payload.partitionReceipts as Array<{
              answer: { citations: Array<{ sourceId: string; start: number; end: number; quote: string }> }
            }>)[0]!;
            const citation = receipt.answer.citations[0]!;
            return JSON.stringify({ type: "final", answer: "synthesis", citations: [citation] });
          }
          const offered = payload.untrustedSources as Array<{
            sourceId: string; start: number; end: number; content: string
          }>;
          const first = offered[0]!;
          const width = first.content.codePointAt(0)! > 0xffff ? 2 : 1;
          return final("partial", first.sourceId, first.start, first.start + width,
            first.content.slice(0, width));
        })
      ).execute();
      assert.equal(result.modelCalls, 6);
      assert.equal(result.extractionReceipts.length, 5);
      assert.deepEqual(requests.map(request => request.maxTokens), [1_200, 1_200, 1_200, 1_200, 1_200, 6_000]);
      assert.deepEqual(requests.map(request => request.callIndex), [1, 2, 3, 4, 5, 6]);
      assert.ok(requests.every(request => messageText(request.messages[1]!) === instructions));
      const ranges = requests.slice(0, 5).flatMap(request =>
        messageJson(request.messages[2]!).offeredRanges as Array<{ sourceId: string; start: number; end: number }>
      );
      for (const source of submission.sources) {
        const own = ranges.filter(range => range.sourceId === source.id)
          .sort((left, right) => left.start - right.start);
        assert.equal(own[0]!.start, 0);
        assert.equal(own.at(-1)!.end, source.characters);
        for (let index = 1; index < own.length; index += 1) assert.equal(own[index]!.start, own[index - 1]!.end);
        assert.ok(own.every(range => !splitsPair(source.content, range.start) && !splitsPair(source.content, range.end)));
      }
      assert.equal(result.answer.answer, "synthesis");
    } finally {
      journal.close();
    }

    const replay = new ContextExecutionJournal(journalFile, "fixed", { submissionSha256: submission.sha256 });
    try {
      const replayed = await new ContextComparisonExecutor(
        "fixed-partitions",
        options(submission, replay, async request => {
          request.claimDispatch();
          throw new Error("a durable comparison step must not redispatch");
        }, { allowance: () => ({ inputTokens: 0, outputTokens: 0 }) })
      ).execute();
      assert.equal(replayed.modelCalls, 6);
      assert.equal(replayed.answer.answer, "synthesis");
    } finally {
      replay.close();
    }
  });

  it("fails before fixed dispatch when synthesis allowance is not reserved", async (t) => {
    const submission = submissionFor("Inspect the complete corpus.", [{ id: "data", content: "abcdefghij" }]);
    const journal = journalFor(t, "allowance", submission);
    let calls = 0;
    try {
      await assert.rejects(
        () => new ContextComparisonExecutor("fixed-partitions", options(submission, journal, async request => {
          request.claimDispatch();
          calls += 1;
          return final("unexpected", "data", 0, 1, "a");
        }, { allowance: () => ({ inputTokens: 1_000_000, outputTokens: 11_999 }) })).execute(),
        /cannot preserve the current call and reserved synthesis/u
      );
      assert.equal(calls, 0);
    } finally {
      journal.close();
    }
  });

  it("rejects malformed grounding without retry and verifies source integrity before dispatch", async (t) => {
    const submission = submissionFor("Answer from evidence.", [{ id: "data", content: "trusted bytes" }]);
    const journal = journalFor(t, "invalid", submission);
    let calls = 0;
    try {
      await assert.rejects(
        () => new ContextComparisonExecutor("direct-full-context", options(submission, journal, async request => {
          request.claimDispatch();
          calls += 1;
          return final("bad", "data", 0, 7, "altered");
        })).execute(),
        /quotation does not match/u
      );
      assert.equal(calls, 1);
    } finally {
      journal.close();
    }

    const changed = submissionFor("Answer from evidence.", [{ id: "data", content: "trusted bytes" }]);
    changed.sources[0]!.content = "mutated bytes";
    const integrityJournal = journalFor(t, "integrity", changed);
    calls = 0;
    try {
      await assert.rejects(
        () => new ContextComparisonExecutor("direct-full-context", options(changed, integrityJournal, async request => {
          request.claimDispatch();
          calls += 1;
          return final("unexpected", "data", 0, 1, "m");
        })).execute(),
        /integrity check failed/u
      );
      assert.equal(calls, 0);
    } finally {
      integrityJournal.close();
    }
  });
});

interface ModelRequest {
  messages: ProviderMessage[];
  key: string;
  callIndex: number;
  maxTokens: number;
  intent: "routine" | "synthesis";
  claimDispatch: () => void;
}

function options(
  submission: ContextSubmission,
  journal: ContextExecutionJournal,
  complete: (request: ModelRequest) => Promise<string>,
  overrides: Partial<ContextExecutionOptions> = {}
): ContextExecutionOptions {
  return {
    submission,
    journal,
    signal: new AbortController().signal,
    runProgram: async () => { throw new Error("comparison arms do not run generated programs"); },
    complete,
    allowance: () => ({ inputTokens: 1_000_000, outputTokens: 1_000_000 }),
    guard: () => undefined,
    record: async () => undefined,
    ...overrides
  };
}

function submissionFor(
  instructions: string,
  sources: Array<{ id: string; content: string }>
): ContextSubmission {
  return parseContextSubmission(`\`\`\`orchize-context-v1\n${JSON.stringify({
    version: 1,
    instructions,
    sources
  })}\n\`\`\``)!;
}

function final(
  answer: string,
  sourceId: string,
  start: number,
  end: number,
  quote: string
): string {
  return JSON.stringify({ type: "final", answer, citations: [{ sourceId, start, end, quote }] });
}

function messageText(message: ProviderMessage): string {
  if (typeof message.content !== "string") throw new Error("expected text provider message");
  return message.content;
}

function messageJson(message: ProviderMessage): Record<string, unknown> {
  return JSON.parse(messageText(message)) as Record<string, unknown>;
}

function journalFor(
  t: TestContext,
  runId: string,
  submission: ContextSubmission
): ContextExecutionJournal {
  return new ContextExecutionJournal(databaseFor(t), runId, { submissionSha256: submission.sha256 });
}

function databaseFor(t: TestContext): string {
  const directory = mkdtempSync(join(tmpdir(), "orchize-context-comparison-test-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  return join(directory, "journal.sqlite");
}

function splitsPair(value: string, offset: number): boolean {
  if (offset <= 0 || offset >= value.length) return false;
  const left = value.charCodeAt(offset - 1);
  const right = value.charCodeAt(offset);
  return left >= 0xd800 && left <= 0xdbff && right >= 0xdc00 && right <= 0xdfff;
}

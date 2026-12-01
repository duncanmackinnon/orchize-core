import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { parseContextSubmission } from "./context-corpus.js";
import { ContextExecutionJournal } from "./context-execution-journal.js";
import { ContextRepresentationComparisonExecutor } from "./context-representation-comparison.js";
import { decompressLosslessText } from "./lossless-text.js";
import type { ContextExecutionOptions } from "./context-decomposition.js";

test("lossless comparison keeps every source character and identical instructions with durable replay", async t => {
  const directory = await mkdtemp(path.join(tmpdir(), "orchize-representation-"));
  const original = "Approved total: 42.\r\n" + Array.from({ length: 200 }, (_, i) =>
    `Routine evidence row ${i}: exact amount -00012.30 remains unchanged; preserve this entire sentence.\r\n`).join("") + "Exception 😀: retain the withdrawn correction.";
  const submission = parseContextSubmission("```orchize-context-v1\n" + JSON.stringify({ version: 1,
    instructions: " Preserve all evidence and return the total. ", sources: [{ id: "source", content: original }] }) + "\n```")!;
  const journal = new ContextExecutionJournal(path.join(directory, "journal.sqlite"), "run", { fixture: "synthetic" });
  t.after(async () => { journal.close(); await rm(directory, { recursive: true, force: true }); });
  let calls = 0, remaining = 24000;
  const messages: Parameters<ContextExecutionOptions["complete"]>[0]["messages"][] = [];
  const options: ContextExecutionOptions = { submission, journal, signal: new AbortController().signal,
    guard: () => {}, allowance: () => ({ inputTokens: 250000, outputTokens: remaining }), record: async () => {},
    runProgram: async () => { throw new Error("No program is permitted"); },
    complete: async request => {
      calls++; request.claimDispatch(); messages.push(request.messages);
      return JSON.stringify({ type: "final", answer: "42", citations: [{ sourceId: "source", start: 0, end: 19, quote: "Approved total: 42." }] });
    } };
  await new ContextRepresentationComparisonExecutor("lossless-lines-v2", options).execute();
  await new ContextRepresentationComparisonExecutor("direct-full-context", options).execute();
  const packed = JSON.parse(messages[0]![2]!.content).sources[0];
  const direct = JSON.parse(messages[1]![2]!.content).sources[0];
  assert.equal(decompressLosslessText(JSON.stringify(packed.content)), original);
  assert.equal(direct.content, original);
  assert.deepEqual(packed.originalLineStarts, direct.originalLineStarts);
  assert.equal(packed.originalLineStarts[1], 21);
  assert.equal(messages[0]![0]!.content, messages[1]![0]!.content);
  assert.equal(messages[0]![1]!.content, submission.instructions);
  remaining = 0;
  await new ContextRepresentationComparisonExecutor("lossless-lines-v2", options).execute();
  assert.equal(calls, 2, "durable replay cannot consume another model dispatch");
  const changed = parseContextSubmission("```orchize-context-v1\n" + JSON.stringify({ version: 1,
    instructions: "Changed instructions", sources: [{ id: "source", content: original }] }) + "\n```")!;
  await assert.rejects(new ContextRepresentationComparisonExecutor("direct-full-context", { ...options,
    submission: changed }).execute(), /cannot change/);
});

test("fixed per-method output limits cannot shrink silently when the shared budget is insufficient", async t => {
  const directory = await mkdtemp(path.join(tmpdir(), "orchize-representation-budget-"));
  const submission = parseContextSubmission("```orchize-context-v1\n" + JSON.stringify({ version: 1,
    instructions: "Read this.", sources: [{ id: "source", content: "A short source." }] }) + "\n```")!;
  const journal = new ContextExecutionJournal(path.join(directory, "journal.sqlite"), "run", {});
  t.after(async () => { journal.close(); await rm(directory, { recursive: true, force: true }); });
  let calls = 0;
  const options: ContextExecutionOptions = { submission, journal, signal: new AbortController().signal,
    guard: () => {}, allowance: () => ({ inputTokens: 250000, outputTokens: 11999 }), record: async () => {},
    runProgram: async () => { throw new Error("No program"); }, complete: async () => { calls++; return ""; } };
  await assert.rejects(new ContextRepresentationComparisonExecutor("direct-full-context", options).execute(), /fixed input\/output allowance/);
  assert.equal(calls, 0);
});

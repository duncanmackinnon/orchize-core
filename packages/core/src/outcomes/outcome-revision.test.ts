import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { TelemetryStore } from "../telemetry/telemetry-store.js";
import { ContextTreasury } from "./context-treasury.js";
import { OutcomeService } from "./outcome-service.js";
import { setTimeout as delay } from "node:timers/promises";

test("revision preparation is read-only; applying the inspected request preserves identity, authority and history and does not replay", async t => {
  const directory = await mkdtemp(path.join(tmpdir(), "orchize-revision-")), store = await TelemetryStore.open(path.join(directory, "db.sqlite"));
  let now = new Date("2026-11-01T12:00:00Z");
  const service = new OutcomeService(store, new ContextTreasury(path.join(directory, "treasury"), () => Buffer.alloc(32, 4)), { now: () => now });
  t.after(async () => { store.close(); await rm(directory, { recursive: true, force: true }); });
  const original = "Summarize these facts.\r\nPRIVATE ORIGINAL FACTS   ";
  const initial = await service.preview({ prompt: original, autonomyMode: "preview", limits: { cashUsd: 0 }, permittedProviderIds: ["codex"] });
  const task = await service.create({ preview: initial.outcome, confirmed: false });
  const before = store.getOutcome(task.id)!, events = store.listOutcomeEvents(task.id).length;
  const revised = "  Summarize these facts in one sentence.\r\nPRIVATE REPLACEMENT FACTS  ";
  const prepared = await service.previewRevision(task.id, { action: "replan", expectedGraphRevision: 1,
    reason: "Shorten the result", revisedPrompt: revised, primaryObjective: "latency" });
  assert.deepEqual(store.getOutcome(task.id), before);
  assert.equal(store.listOutcomeEvents(task.id).length, events);
  assert.equal(store.listExecutionAttempts(task.id).length, 0);
  assert.equal(prepared.preview.outcome.graph.revision, 2);
  assert.equal(prepared.preview.outcome.graph.nodes[0]!.taskSpec.originalPrompt, revised);
  assert.equal(prepared.preview.outcome.originalInputSha256, before.originalInputSha256);
  assert.equal(prepared.preview.outcome.contract.objectivePriority[0], "latency");
  assert.deepEqual(prepared.preview.outcome.contract.permittedProviderIds, before.contract.permittedProviderIds);
  assert.ok(prepared.preview.outcome.autonomyPolicy.maxCashUsd <= before.autonomyPolicy.maxCashUsd);
  assert.equal(prepared.preview.outcome.autonomyPolicy.expiresAt, before.autonomyPolicy.expiresAt);
  const tampered = structuredClone(prepared); tampered.preview.outcome.autonomyPolicy.maxCashUsd = 100;
  await assert.rejects(() => service.applyRevision(task.id, tampered), /proof/);
  await assert.rejects(() => service.applyRevision("other-task", prepared), /proof/);
  const applied = await service.applyRevision(task.id, prepared);
  assert.equal(applied.id, task.id); assert.equal(applied.status, "awaiting_confirmation");
  assert.equal(applied.replanCount, 1);
  assert.equal(service.readRequest(task.id, 1, 0).text, original);
  assert.equal(service.readRequest(task.id, 2, 0).text, revised);
  assert.deepEqual(await service.applyRevision(task.id, prepared), JSON.parse(JSON.stringify(applied)));
  const stale = await service.previewRevision(task.id, { action: "replan", expectedGraphRevision: 2, reason: "Another change" });
  await service.control(task.id, { action: "cancel", expectedGraphRevision: 2 });
  assert.equal((await service.applyRevision(task.id, prepared)).status, "cancelled");
  assert.equal(store.getOutcome(task.id)!.replanCount, 1);
  await assert.rejects(() => service.previewRevision(task.id, { action: "replan", expectedGraphRevision: 2, reason: "Another change" }), /Cancelled/);
  now = new Date(now.getTime() + 11 * 60_000);
  await assert.rejects(() => service.applyRevision(task.id, stale), /expired/);
  assert.equal(store.listExecutionAttempts(task.id).length, 0);
});

test("state changes invalidate revision application and priority-only changes retain the complete input", async t => {
  const directory = await mkdtemp(path.join(tmpdir(), "orchize-revision-stale-")), store = await TelemetryStore.open(path.join(directory, "db.sqlite"));
  const service = new OutcomeService(store, new ContextTreasury(path.join(directory, "treasury"), () => Buffer.alloc(32, 4)));
  t.after(async () => { store.close(); await rm(directory, { recursive: true, force: true }); });
  const prompt = "Summarize supplied facts.\n" + "Exact private facts. ".repeat(100);
  const preview = await service.preview({ prompt, autonomyMode: "preview" });
  const task = await service.create({ preview: preview.outcome, confirmed: false });
  const command = { action: "replan" as const, expectedGraphRevision: 1, reason: "Change priority", primaryObjective: "cash" as const };
  const prepared = await service.previewRevision(task.id, command);
  assert.equal(prepared.preview.outcome.graph.nodes[0]!.taskSpec.originalPrompt, prompt);
  await service.control(task.id, { action: "pause", expectedGraphRevision: 1 });
  await assert.rejects(() => service.applyRevision(task.id, prepared), /changed/);
  await service.control(task.id, command);
  assert.equal(service.readRequest(task.id, 2, 0).text, prompt);
  const changed = store.getOutcome(task.id)!; changed.status = "running"; await store.saveOutcome(changed);
  await assert.rejects(() => service.previewRevision(task.id, { ...command, expectedGraphRevision: 2 }), /Pause/);
});

test("applying a reviewed guided revision executes the new input once and retains required human review", async t => {
  const directory = await mkdtemp(path.join(tmpdir(), "orchize-revision-execution-")), store = await TelemetryStore.open(path.join(directory, "db.sqlite"));
  const service = new OutcomeService(store, new ContextTreasury(path.join(directory, "treasury"), () => Buffer.alloc(32, 4)));
  t.after(async () => { store.close(); await rm(directory, { recursive: true, force: true }); });
  let calls = 0, received = "";
  service.registerExecutor({ kind: "deterministic", id: "synthetic-revision-executor", canExecute: () => true,
    estimate: () => ({ executor: "deterministic", executorId: "synthetic-revision-executor", expectedQuality: 1,
      expectedCashUsd: 0, expectedHumanMinutes: 0, expectedLatencyMs: 1, expectedRisk: 0, rationale: "Synthetic lifecycle fixture" }),
    execute: async ({ node }) => { calls++; received = node.taskSpec.originalPrompt!;
      const output = node.outputArtifactRequirements[0]!;
      return { artifacts: [{ kind: output.kind, mimeType: output.mimeType ?? "text/plain", content: "Synthetic result only", provenance: "deterministic" }],
        verifications: [], cashUsd: 0, humanMinutes: 0 }; } });
  const draft = await service.preview({ prompt: "Summarize fictional project Orion.", autonomyMode: "guided", limits: { cashUsd: 0 } });
  const task = await service.create({ preview: draft.outcome, confirmed: false });
  task.status = "paused"; await store.saveOutcome(task);
  const revised = "Summarize fictional project Orion in one sentence. Its design is ready.";
  const prepared = await service.previewRevision(task.id, { action: "replan", expectedGraphRevision: 1, reason: "Use the updated facts", revisedPrompt: revised });
  assert.equal(calls, 0); assert.equal(prepared.preview.outcome.status, "queued");
  await service.applyRevision(task.id, prepared);
  for (let tries = 0; tries < 100 && ["running", "queued"].includes(store.getOutcome(task.id)!.status); tries++) await delay(10);
  assert.equal(calls, 1); assert.equal(received, revised);
  assert.equal(store.getOutcome(task.id)!.status, "awaiting_approval");
  await service.applyRevision(task.id, prepared);
  assert.equal(calls, 1); assert.equal(store.getOutcome(task.id)!.replanCount, 1);
  assert.equal(store.getOutcome(task.id)!.assessment, undefined);
});

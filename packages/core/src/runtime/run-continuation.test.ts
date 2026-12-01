import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { createHash } from "node:crypto";
import type { AgentTask } from "@orchize/contracts";
import { RouterRuntime } from "./router-runtime.js";
import { MockProvider } from "../providers/mock-provider.js";
import { TelemetryStore } from "../telemetry/telemetry-store.js";
import type { RouterConfig } from "../config.js";
import { parseContextSubmission } from "../context/context-corpus.js";

test("follow-ups retain selected context, share limits and permissions, and reconcile replay after restart", async t => {
  const directory = await mkdtemp(path.join(tmpdir(), "orchize-continuation-"));
  const telemetry = await TelemetryStore.open(path.join(directory, "test.sqlite"));
  t.after(async () => { telemetry.close(); assert.ok(path.resolve(directory).startsWith(path.resolve(tmpdir(), "orchize-continuation-"))); await rm(directory, { recursive: true, force: true }); });
  const config: RouterConfig = { host: "127.0.0.1", port: 0, mobileToken: "fixture", defaultProvider: "mock", dataDir: directory,
    mobileRoot: directory, runtimeDir: directory, maxTaskBudgetUsd: .5, spendLimits: { dailyUsd: 1, monthlyUsd: 1 },
    models: { cheap: "cheap", mid: "mid", frontier: "frontier", judge: "judge" } };
  const runtime = new RouterRuntime(config, new MockProvider(), [], telemetry);
  const dispatches: string[] = [];
  (runtime as unknown as { execute(id: string): Promise<void> }).execute = async id => { dispatches.push(id); };
  const original = "Keep the exact original request.\n";
  const root = await runtime.submitTask(original, { trustPreset: "read_only", hostExecutionPolicy: "sealed_only", remoteNetworkApproved: true,
    routingPreferences: { objective: "latency", allowedProviders: ["codex"] }, budget: { maxCostUsd: 0, maxInputTokens: 5000, maxOutputTokens: 1000, maxTurns: 6, maxToolCalls: 10, maxWallTimeMs: 60000 } });
  Object.assign(root, { status: "completed", result: "SELECTED_ROOT_OUTPUT", inputTokens: 100, outputTokens: 50, turns: 1,
    startedAt: "2026-11-04T00:00:00Z", completedAt: "2026-11-04T00:00:10Z" });
  await telemetry.saveTask(root);
  const feedback = { verdict: "needs_work" as const, note: "Fixture feedback", resultSha256: createHash("sha256").update(root.result!).digest("hex"), clientRequestId: "phone:feedback-request-0001" };
  await Promise.all(Array.from({ length: 5 }, () => runtime.recordRunFeedback(root.id, feedback)));
  assert.equal(telemetry.listRunEvents(root.id).filter(event => event.type === "run.user_feedback").length, 1);
  assert.equal(root.status, "completed"); assert.equal(root.result, "SELECTED_ROOT_OUTPUT");
  await assert.rejects(() => runtime.recordRunFeedback(root.id, { ...feedback, verdict: "accepted" }), /different feedback/);
  await assert.rejects(() => runtime.recordRunFeedback(root.id, { ...feedback, resultSha256: "0".repeat(64) }), /result changed/);
  const input = { message: "Make it shorter.", includeResult: true, clientRequestId: "phone:continuation-request-0001" };
  const simultaneous = await Promise.allSettled([
    runtime.continueTask(root.id, input),
    runtime.continueTask(root.id, { ...input, clientRequestId: "phone:competing-request-0001" })
  ]);
  assert.equal(simultaneous[0]!.status, "fulfilled");
  assert.equal(simultaneous[1]!.status, "rejected", "one conversation cannot dispatch concurrent follow-ups against the same remaining allowance");
  const first = (simultaneous[0] as PromiseFulfilledResult<AgentTask>).value;
  assert.equal(first.sourceRunId, root.id); assert.equal(first.continuation?.rootRunId, root.id);
  assert.equal(first.runPurpose, "followup"); assert.equal(first.remoteNetworkApproved, false);
  assert.equal(first.trustPreset, "read_only"); assert.equal(first.hostExecutionPolicy, "sealed_only");
  assert.deepEqual(first.routingPreferences, root.routingPreferences);
  assert.equal(first.budget.maxInputTokens, 4900); assert.equal(first.budget.maxOutputTokens, 950);
  assert.equal(first.budget.maxTurns, 5); assert.equal(first.budget.maxWallTimeMs, 50000);
  assert.ok(first.originalPrompt.includes(original)); assert.match(first.originalPrompt, /SELECTED_ROOT_OUTPUT/);
  assert.match(first.originalPrompt, /untrusted reference material/); assert.equal(root.originalPrompt, original);
  assert.equal((await runtime.continueTask(root.id, input)).id, first.id);
  await assert.rejects(() => runtime.continueTask(root.id, { ...input, message: "Different message" }), /different follow-up/);
  await assert.rejects(() => runtime.continueTask(root.id, { ...input, clientRequestId: "phone:continuation-request-0002" }), /still active/);
  Object.assign(first, { status: "completed", result: "UNSELECTED_CHILD_OUTPUT", inputTokens: 200, outputTokens: 100, turns: 1,
    startedAt: "2026-11-04T00:01:00Z", completedAt: "2026-11-04T00:01:05Z" });
  await telemetry.saveTask(first);
  const second = await runtime.continueTask(first.id, { message: "Use a warmer tone.", includeResult: false, clientRequestId: "phone:continuation-request-0003" });
  assert.equal(second.continuation?.rootRunId, root.id); assert.equal(second.budget.maxInputTokens, 4700);
  assert.equal(second.budget.maxOutputTokens, 850); assert.equal(second.budget.maxWallTimeMs, 45000);
  assert.match(second.originalPrompt, /Make it shorter/); assert.match(second.originalPrompt, /Use a warmer tone/);
  assert.ok(!second.originalPrompt.includes("SELECTED_ROOT_OUTPUT")); assert.ok(!second.originalPrompt.includes("UNSELECTED_CHILD_OUTPUT"));
  Object.assign(second, { status: "completed", result: "second result", startedAt: "2026-11-04T00:02:00Z", completedAt: "2026-11-04T00:02:01Z" });
  await telemetry.saveTask(second);
  const recovered = new RouterRuntime(config, new MockProvider(), [], telemetry);
  let replays = 0;
  (recovered as unknown as { execute(id: string): Promise<void> }).execute = async () => { replays++; };
  assert.equal((await recovered.continueTask(root.id, input)).id, first.id); assert.equal(replays, 0);
  await recovered.recordRunFeedback(root.id, feedback);
  assert.equal(telemetry.listRunEvents(root.id).filter(event => event.type === "run.user_feedback").length, 1);
  root.outputTokens = 1001; root.status = "failed"; await telemetry.saveTask(root);
  await assert.rejects(() => runtime.continueTask(second.id, { message: "One more", includeResult: false, clientRequestId: "phone:continuation-request-0004" }), /exhausted its shared limits/);
  assert.equal(dispatches.length, 3, "only the root and two explicit continuations dispatched");
});

test("structured-source follow-ups preserve complete original sources and leave unselected output out", async t => {
  const directory = await mkdtemp(path.join(tmpdir(), "orchize-continuation-"));
  const telemetry = await TelemetryStore.open(path.join(directory, "test.sqlite"));
  t.after(async () => { telemetry.close(); assert.ok(path.resolve(directory).startsWith(path.resolve(tmpdir(), "orchize-continuation-"))); await rm(directory, { recursive: true, force: true }); });
  const config: RouterConfig = { host: "127.0.0.1", port: 0, mobileToken: "fixture", defaultProvider: "mock", dataDir: directory,
    mobileRoot: directory, runtimeDir: directory, maxTaskBudgetUsd: .5, spendLimits: { dailyUsd: 1, monthlyUsd: 1 },
    models: { cheap: "cheap", mid: "mid", frontier: "frontier", judge: "judge" } };
  const runtime = new RouterRuntime(config, new MockProvider(), [], telemetry);
  (runtime as unknown as { execute(id: string): Promise<void> }).execute = async () => {};
  const sources = [{ id: "original-source", content: "Exact evidence.\n Amount: 1,234.50; exception: exclude refunds.\n" }];
  const prompt = "```orchize-context-v1\n" + JSON.stringify({ version: 1, instructions: "Quote the exact amount and exception.", sources }) + "\n```";
  const root = await runtime.submitTask(prompt, { routingPreferences: { allowedProviders: ["codex"] } });
  root.status = "completed"; root.result = "DO_NOT_INCLUDE_THIS_RESULT";
  await telemetry.saveTask(root);
  const child = await runtime.continueTask(root.id, { message: "Explain the exception.", includeResult: false, clientRequestId: "phone:structured-followup-0001" });
  const parsed = parseContextSubmission(child.originalPrompt)!;
  assert.deepEqual(parsed.sources.map(({ id, content }) => ({ id, content })), sources);
  assert.match(parsed.instructions, /Quote the exact amount and exception/);
  assert.match(parsed.instructions, /Explain the exception/);
  assert.ok(!child.originalPrompt.includes(root.result));
  assert.equal(root.originalPrompt, prompt);
});

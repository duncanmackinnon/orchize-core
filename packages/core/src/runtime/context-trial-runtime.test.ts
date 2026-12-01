import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import type { AgentTask, ContextTrial, ModelDescriptor, ProviderRequest, ProviderResponse } from "@orchize/contracts";
import type { RouterConfig } from "../config.js";
import { CONTEXT_TRIAL_ALGORITHM_SHA256, CONTEXT_TRIAL_BUDGET, parseContextTrial } from "../context/context-trial.js";
import { reconcileContextUsage } from "../evidence/context-usage-evidence.js";
import { reconcileContextTrial } from "../evidence/context-trial-evidence.js";
import { ProviderRegistry } from "../providers/provider-registry.js";
import { TelemetryStore } from "../telemetry/telemetry-store.js";
import { RouterRuntime } from "./router-runtime.js";

const instructions = "Extract the approved total. Preserve all exact supporting source quotations.";
const variant = "trial-model:reasoning-medium";
const trial = (arm: ContextTrial["arm"] = "direct-full-context"): ContextTrial => ({ version: 1,
  registrationId: "controlled-test-v1", registrationSha256: "a".repeat(64),
  algorithmSha256: CONTEXT_TRIAL_ALGORITHM_SHA256, arm, trialId: "pair-01", modelId: variant });
const typed = (content = "Approved total: 42." + " irrelevant text".repeat(3_000)) =>
  "```orchize-context-v1\n" + JSON.stringify({ version: 1, instructions, sources: [{ id: "records", content }] }) + "\n```";
const comparison = () => "```orchize-context-compare-v1\n" + JSON.stringify({
  ...JSON.parse(typed().split("\n")[1]!), modelId: variant
}) + "\n```";
const answer = (quote = "Approved total: 42.", start = 0) => JSON.stringify({ type: "final", answer: "draft",
  citations: [{ sourceId: "records", start, end: start + quote.length, quote }] });
const response = (request: ProviderRequest, content = answer()): ProviderResponse => ({ model: request.model,
  content, usage: { inputTokens: 100, cachedInputTokens: 25, uncachedInputTokens: 75,
    outputTokens: 50, totalCostUsd: 0, costSource: "subscription_included" }, latencyMs: 1, finishReason: "stop",
  raw: { executionControls: { requestedModel: request.model, modelOverride: request.model,
    reasoningEffortOverride: request.executionSettings?.reasoningEffort, scope: "single_codex_exec",
    outputTokenLimit: "prompt_hint" } } });

async function fixture(t: TestContext, complete: (request: ProviderRequest) => Promise<ProviderResponse>,
  decision: "approved" | "rejected" | "pending" = "approved") {
  const directory = await mkdtemp(path.join(tmpdir(), "orchize-context-trial-"));
  const telemetry = await TelemetryStore.open(path.join(directory, "telemetry.sqlite"));
  t.after(() => telemetry.close());
  const descriptor: ModelDescriptor = { id: variant, baseModelId: "trial-model", provider: "codex",
    displayName: "Controlled subscription fixture", executionSettings: { reasoningEffort: "medium" },
    supportedReasoningEfforts: ["medium"], enabled: true, contextWindow: 250_000, maxOutputTokens: 16_000,
    capabilities: { chat: true, tools: true, reasoning: true, vision: false, embeddings: false, fim: false, structuredOutput: true },
    privacyClass: "confidential", pricing: { inputPerMillionUsd: 0, outputPerMillionUsd: 0 },
    health: { available: true, successRate: 1, p50LatencyMs: 1, p95LatencyMs: 1, consecutiveFailures: 0, checkedAt: new Date().toISOString() },
    metadata: { billingMode: "subscription", modelSelection: "explicit" } };
  const provider = { id: "codex", complete, isAvailable: () => true, listModels: async () => [descriptor] };
  const registry = new ProviderRegistry([provider]); registry.seedModels([descriptor]);
  const config: RouterConfig = { host: "127.0.0.1", port: 43111, mobileToken: "test", defaultProvider: "codex",
    dataDir: directory, mobileRoot: directory, runtimeDir: directory, maxTaskBudgetUsd: 0.5,
    spendLimits: { dailyUsd: 5, monthlyUsd: 100 }, models: { cheap: "trial-model", mid: "trial-model", frontier: "trial-model", judge: "trial-model" } };
  const runtime = new RouterRuntime(config, provider, [], telemetry, registry);
  const handled = new Set<string>();
  if (decision !== "pending") runtime.on("snapshot", snapshot => {
    for (const approval of snapshot.approvals) if (approval.status === "pending" && !handled.has(approval.id)) {
      handled.add(approval.id); queueMicrotask(() => void runtime.decideApproval(approval.id, decision));
    }
  });
  return { runtime, telemetry, registry, descriptor };
}
async function until(task: AgentTask, status?: AgentTask["status"]) {
  const end = Date.now() + 10_000;
  while (status ? task.status !== status : !["completed", "failed", "cancelled", "awaiting_spec_confirmation"].includes(task.status)) {
    if (Date.now() > end) throw new Error(`Timed out at ${task.status}: ${task.error}`);
    await new Promise(resolve => setTimeout(resolve, 10));
  }
}

test("one approval covers both fixed comparison methods without a sealed runner or extra permission prompts", async t => {
  const requests: ProviderRequest[] = [];
  const { runtime, telemetry } = await fixture(t, async request => { requests.push(request); return response(request); });
  const task = await runtime.submitTask(comparison());
  await until(task);
  assert.equal(task.status, "completed", telemetry.listArtifacts(task.id).find(item => item.label === "Document comparison receipt")?.content ?? task.error);
  assert.equal(requests.length, 2);
  assert.equal(task.turns, 2);
  assert.match(task.result ?? "", /Full documents: completed\. Selected sections: completed/);
  assert.match(task.result ?? "", /"answer": "draft"/);
  assert.equal(task.budget.maxCostUsd, 0);
  assert.equal(task.budget.maxTurns, 2);
  assert.equal(task.budget.maxWallTimeMs, 600_000);
  assert.ok(requests.every(request => request.model === "trial-model" && request.executionSettings?.reasoningEffort === "medium"));
  assert.ok(requests.every(request => request.responseJsonSchema?.name === "context_final_answer" && request.toolChoice === "none"));
  const approvals = telemetry.listApprovals(task.id);
  assert.equal(approvals.length, 1);
  assert.equal(approvals[0]!.toolRequest.summary, "Run this two-part comparison?");
  assert.match(approvals[0]!.reason, /Approve once for both parts/);
  assert.match(approvals[0]!.reason, /No extra API charges/);
  assert.doesNotMatch(approvals[0]!.reason, /[a-f0-9]{64}|preregistered|scope hash|raw input|route basis/i);
  const artifact = telemetry.listArtifacts(task.id).find(item => item.label === "Document comparison receipt")!;
  const receipt = JSON.parse(artifact.content!);
  assert.deepEqual(receipt.results.map((result: { status: string }) => result.status), ["completed", "completed"]);
  assert.ok(receipt.results.every((result: { observedCharges: unknown[] }) => result.observedCharges.length === 1));
  assert.equal(receipt.quality, "not_assessed");
  assert.equal(receipt.savings, "not_established");
  assert.equal(telemetry.listToolInvocations(task.id).length, 0);
  const usage = reconcileContextUsage(runtime.getRunDetails(task.id))!;
  assert.equal(usage.totals?.inputTokens, 200, JSON.stringify(usage.issues));
});

test("version-two comparison follows its frozen order, exact scope and complete accounting", async t => {
  const requests: ProviderRequest[] = [];
  const { runtime, telemetry } = await fixture(t, async request => { requests.push(request); return response(request); });
  const order = ["lossless-lines-v2", "direct-full-context"];
  const prompt = "```orchize-context-compare-v2\n" + JSON.stringify({ ...JSON.parse(typed().split("\n")[1]!), version: 2, modelId: variant, order }) + "\n```";
  const task = await runtime.submitTask(prompt);
  await until(task);
  assert.equal(task.status, "completed", task.error);
  assert.equal(requests.length, 2);
  const approvals = telemetry.listApprovals(task.id);
  assert.equal(approvals.length, 1);
  assert.match(approvals[0]!.reason, /lossless representation/);
  const details = runtime.getRunDetails(task.id);
  const experiment = JSON.parse(details.artifacts.find(item => item.label === "Document comparison receipt")!.content!);
  assert.equal(experiment.version, 2);
  assert.deepEqual(experiment.results.map((result: { arm: string }) => result.arm), order);
  assert.deepEqual((approvals[0]!.toolRequest.args.experiment as { order: string[] }).order, order);
  assert.match(experiment.algorithmSha256, /^[a-f0-9]{64}$/);
  const usage = reconcileContextUsage(details)!;
  assert.equal(usage.accounting, "complete", JSON.stringify(usage.issues));
  assert.equal(usage.dispatchedCalls, 2);
});

test("a declined comparison never dispatches either method", async t => {
  let calls = 0;
  const { runtime, telemetry } = await fixture(t, async request => { calls++; return response(request); }, "rejected");
  const task = await runtime.submitTask(comparison());
  await until(task);
  assert.equal(calls, 0);
  assert.equal(telemetry.listApprovals(task.id).length, 1);
  assert.equal(task.status, "failed");
});

test("one failed method is retained without another approval or an automatic retry", async t => {
  let calls = 0;
  const { runtime, telemetry } = await fixture(t, async request => {
    calls++;
    return response(request, calls === 1 ? '{"type":"unavailable"}' : answer());
  });
  const task = await runtime.submitTask(comparison());
  await until(task);
  assert.equal(task.status, "completed", task.error);
  assert.equal(calls, 2);
  assert.equal(telemetry.listApprovals(task.id).length, 1);
  const receipt = JSON.parse(telemetry.listArtifacts(task.id).find(item => item.label === "Document comparison receipt")!.content!);
  assert.deepEqual(receipt.results.map((result: { status: string }) => result.status), ["failed", "completed"]);
});

test("an unreceipted comparison dispatch stays unknown rather than becoming a zero-token saving", async t => {
  let calls = 0;
  const { runtime, telemetry } = await fixture(t, async request => {
    if (++calls === 1) throw new Error("Synthetic transport failure after dispatch");
    return response(request);
  });
  const task = await runtime.submitTask(comparison());
  await until(task);
  assert.equal(calls, 2);
  assert.equal(telemetry.listApprovals(task.id).length, 1);
  const usage = reconcileContextUsage(runtime.getRunDetails(task.id))!;
  assert.equal(usage.dispatchedCalls, 2);
  assert.equal(usage.receiptedCalls, 1);
  assert.equal(usage.accounting, "unresolved");
  assert.equal(usage.totals?.inputTokens, null);
});

test("comparison source scope, exact model and shared raw-input ceiling cannot be expanded", async t => {
  let calls = 0;
  const { runtime, telemetry } = await fixture(t, async request => {
    calls++;
    const result = response(request); result.usage.inputTokens = 250_001; result.usage.cachedInputTokens = 250_000;
    result.usage.uncachedInputTokens = 1;
    return result;
  });
  await assert.rejects(runtime.submitTask(comparison(), { contextTrial: trial() }), /owns its fixed route/);
  await assert.rejects(runtime.submitTask(comparison(), { forcedRoute: { kind: "model", provider: "codex", id: "other" } }), /owns its fixed route/);
  const task = await runtime.submitTask(comparison());
  await until(task);
  assert.equal(task.status, "failed");
  assert.equal(calls, 1);
  assert.equal(telemetry.listRunModelCharges(task.id)[0]!.inputTokens, 250_001);
});

test("direct trial preserves full large sources and exact controls behind one bound review", async t => {
  const requests: ProviderRequest[] = [];
  const { runtime, telemetry } = await fixture(t, async request => { requests.push(request); return response(request); });
  const prompt = typed();
  const task = await runtime.submitTask(prompt, { contextTrial: trial() });
  await until(task);
  assert.equal(task.status, "completed", task.error);
  assert.equal(task.originalPrompt, prompt);
  assert.deepEqual(task.budget, CONTEXT_TRIAL_BUDGET);
  assert.equal(requests.length, 1);
  assert.equal(requests[0]!.model, "trial-model");
  assert.equal(requests[0]!.executionSettings?.reasoningEffort, "medium");
  assert.equal(requests[0]!.temperature, 0);
  assert.equal(requests[0]!.maxTokens, 12_000);
  assert.equal(requests[0]!.tools, undefined);
  assert.equal(requests[0]!.toolChoice, "none");
  assert.equal(requests[0]!.responseJsonSchema?.name, "context_final_answer");
  assert.deepEqual((requests[0]!.responseJsonSchema!.schema.properties as Record<string, unknown>).type,
    { type: "string", enum: ["final"] });
  assert.equal(requests[0]!.messages[1]!.content, instructions);
  const sources = JSON.parse(String(requests[0]!.messages[2]!.content)).untrustedSources;
  assert.equal(sources[0].content, JSON.parse(prompt.split("\n")[1]!).sources[0].content);
  const approvals = telemetry.listApprovals(task.id);
  assert.equal(approvals.length, 1);
  assert.equal(approvals[0]!.toolRequest.idempotencyKey, `${task.id}:context:comparison:v1`);
  assert.deepEqual(approvals[0]!.toolRequest.args.trial, trial());
  assert.deepEqual(approvals[0]!.toolRequest.args.capability, { contract: "context_comparison_v1" });
  assert.equal(telemetry.listToolInvocations(task.id).length, 0);
  const usage = reconcileContextUsage(runtime.getRunDetails(task.id))!;
  assert.equal(usage.accounting, "complete");
  assert.equal(usage.totals?.inputTokens, 100);
  assert.equal(usage.totals?.uncachedInputTokens, 75);
  assert.equal(usage.quality, "not_assessed");
  const approved = telemetry.listRunEvents(task.id).find(event => event.type === "execution.context_scope_approved")!;
  assert.equal((approved.payload.approvalReceipt as { decision: string }).decision, "approved");
  const evidence = reconcileContextTrial(runtime.getRunDetails(task.id))!;
  assert.deepEqual(evidence.issues, []);
  assert.equal(evidence.evidence, "verified");
  assert.equal(evidence.chargeProvenance.observedProviderCashUsd, 0);
  assert.equal(evidence.requestedRoute.providerInternalExecution, "not_observed");
  assert.equal(evidence.quality, "not_assessed");
  await assert.rejects(runtime.forkTask(task.id), /new explicit trial identity/);
});

test("fixed partitions account all five extractions and synthesis using the common fixed route", async t => {
  const requests: ProviderRequest[] = [];
  const { runtime, telemetry } = await fixture(t, async request => {
    requests.push(request);
    const payload = JSON.parse(String(request.messages[2]!.content));
    if (payload.partitionReceipts) return response(request, JSON.stringify({ type: "final", answer: "synthesis",
      citations: payload.partitionReceipts[0].answer.citations }));
    const source = payload.untrustedSources[0];
    return response(request, answer(source.content.slice(0, 1), source.start));
  });
  const task = await runtime.submitTask(typed(), { contextTrial: trial("fixed-partitions") });
  await until(task);
  assert.equal(task.status, "completed", task.error);
  assert.deepEqual(requests.map(request => request.maxTokens), [1200, 1200, 1200, 1200, 1200, 6000]);
  assert.ok(requests.every(request => request.model === "trial-model" && request.executionSettings?.reasoningEffort === "medium"));
  assert.equal(telemetry.listRunModelCharges(task.id).length, 6);
  assert.equal(task.inputTokens, 600);
  assert.equal(task.turns, 6);
});

test("pending or rejected combined trial review never dispatches a model", async t => {
  let calls = 0;
  const { runtime, telemetry } = await fixture(t, async request => { calls++; return response(request); }, "pending");
  const task = await runtime.submitTask(typed(), { contextTrial: trial(), remoteNetworkApproved: true });
  await until(task, "waiting_for_approval");
  assert.equal(calls, 0);
  const approval = telemetry.listApprovals(task.id).find(item => item.status === "pending")!;
  await runtime.decideApproval(approval.id, "rejected");
  await until(task);
  assert.equal(task.status, "failed");
  assert.equal(calls, 0);
  assert.equal(reconcileContextUsage(runtime.getRunDetails(task.id))!.dispatchedCalls, 0);
});

test("raw input ceiling includes cached tokens and persists the over-limit charge", async t => {
  const { runtime, telemetry } = await fixture(t, async request => ({ ...response(request), usage: {
    ...response(request).usage, inputTokens: 250_001, cachedInputTokens: 249_999, uncachedInputTokens: 2 } }));
  const task = await runtime.submitTask(typed(), { contextTrial: trial() });
  await until(task);
  assert.equal(task.status, "failed");
  assert.match(task.error!, /raw input-token limit/);
  assert.equal(task.inputTokens, 250_001);
  assert.equal(telemetry.listRunModelCharges(task.id).length, 1);
});

test("retrieval and bounded recursion retain their actual execution strategies under trial controls", async t => {
  const retrieved = await fixture(t, async request => {
    const payload = JSON.parse(String(request.messages[2]!.content));
    assert.ok(payload.selectedSections.length > 0);
    assert.equal(payload.sourceManifest[0].sourceId, "records");
    return response(request);
  });
  const retrievalTask = await retrieved.runtime.submitTask(typed(), { contextTrial: trial("deterministic-retrieval") });
  await until(retrievalTask);
  assert.equal(retrievalTask.status, "completed", retrievalTask.error);
  assert.equal(retrievalTask.turns, 1);

  let calls = 0, programs = 0;
  const recursive = await fixture(t, async request => {
    calls++;
    assert.equal(request.maxTokens, 2000);
    return response(request, JSON.stringify({ program: `step-${calls}` }));
  });
  recursive.runtime.setContextProgramRunner(async input => {
    programs++;
    if (input.program === "step-1") return { content: JSON.stringify({ type: "questions", questions: [
      { question: "What total is approved?", ranges: [{ sourceId: "records", start: 0, end: 19 }] }
    ] }), receipt: {} };
    return { content: answer(), receipt: {} };
  }, { version: 1, imageDigest: `sha256:${"a".repeat(64)}`, verifierTreeSha256: "b".repeat(64),
    contract: "bounded_context_v1", limits: { maxOutputBytes: 64_000 } });
  const recursiveTask = await recursive.runtime.submitTask(typed(), { contextTrial: trial("bounded-recursive") });
  await until(recursiveTask);
  assert.equal(recursiveTask.status, "completed", recursiveTask.error);
  assert.equal(calls, 3); assert.equal(programs, 3);
  const approval = recursive.telemetry.listApprovals(recursiveTask.id)[0]!;
  assert.equal(approval.toolRequest.idempotencyKey, `${recursiveTask.id}:context:comparison:v1`);
  assert.equal((approval.toolRequest.args.capability as { contract: string }).contract, "bounded_context_v1");
  assert.equal(reconcileContextUsage(recursive.runtime.getRunDetails(recursiveTask.id))!.totals?.inputTokens, 300);
});

test("trial wall-time admission includes approval waiting from creation", async t => {
  let calls = 0;
  const { runtime, telemetry } = await fixture(t, async request => { calls++; return response(request); }, "pending");
  const task = await runtime.submitTask(typed(), { contextTrial: trial() });
  await until(task, "waiting_for_approval");
  // Simulate elapsed time in the isolated fixture; no five-minute blocking wait.
  task.createdAt = new Date(Date.now() - CONTEXT_TRIAL_BUDGET.maxWallTimeMs - 1000).toISOString();
  await runtime.decideApproval(telemetry.listApprovals(task.id)[0]!.id, "approved");
  await until(task);
  assert.equal(task.status, "failed");
  assert.match(task.error!, /wall-time limit/);
  assert.equal(calls, 0);
});

test("invalid trial controls fail admission without persisting a run or invoking a provider", async t => {
  let calls = 0;
  const { runtime, telemetry, registry, descriptor } = await fixture(t, async request => { calls++; return response(request); });
  await assert.rejects(runtime.submitTask("ordinary text", { contextTrial: trial() }), /complete typed source/);
  await assert.rejects(runtime.submitTask(typed(), { contextTrial: { ...trial(), algorithmSha256: "b".repeat(64) } }), /algorithm hash/);
  await assert.rejects(runtime.submitTask(typed(), { contextTrial: trial(), budget: { maxInputTokens: 300_000 } }), /conflicting controls/);
  await assert.rejects(runtime.submitTask(typed(), { contextTrial: trial(), adaptiveRouting: "catalog_exploration" }), /conflicting controls/);
  assert.throws(() => parseContextTrial({ ...trial(), unregisteredField: true }), /Invalid contextTrial/);
  registry.seedModels([{ ...descriptor, executionSettings: { reasoningEffort: "high" } }]);
  await assert.rejects(runtime.submitTask(typed(), { contextTrial: trial() }), /exact visible Codex/);
  assert.equal(calls, 0); assert.equal(telemetry.listTasks().length, 0);
});

test("an indeterminate trial failure has no automatic retry or fallback", async t => {
  let calls = 0;
  const { runtime } = await fixture(t, async () => { calls++; throw new Error("connection lost after dispatch"); });
  const task = await runtime.submitTask(typed(), { contextTrial: trial() });
  await until(task);
  assert.equal(task.status, "failed"); assert.equal(calls, 1);
  assert.equal(reconcileContextUsage(runtime.getRunDetails(task.id))!.accounting, "unresolved");
  await runtime.controlTask(task.id, "retry");
  await until(task);
  assert.equal(calls, 1);
  assert.match(task.error!, /indeterminate completion/);
});

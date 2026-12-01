import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import type { AgentTask, ApprovalRequest, ModelDescriptor, ProviderRequest, ProviderResponse, RouteCandidate, RoutePlan } from "@orchize/contracts";
import type { RouterConfig } from "../config.js";
import { RouterRuntime } from "./router-runtime.js";
import { TelemetryStore } from "../telemetry/telemetry-store.js";
import { ContextPlanner } from "../context/context-planner.js";
import { TaskCompiler } from "../agent/task-compiler.js";
import { ProviderRegistry } from "../providers/provider-registry.js";
import { createAdaptiveRoutingEnvelope, selectStepRoute } from "../execution/step-routing-policy.js";
import { reconcileContextUsage } from "../evidence/context-usage-evidence.js";

const instructions = "Extract the current approved total from the supplied source documents. Quote the supporting source text exactly.";
const capability = { version: 1 as const, imageDigest: `sha256:${"a".repeat(64)}`, verifierTreeSha256: "b".repeat(64),
  contract: "bounded_context_v1" as const, limits: { maxOutputBytes: 64_000 } };
function typed(content: string): string {
  return "```orchize-context-v1\n" + JSON.stringify({ version: 1, instructions, sources: [{ id: "dossier", content }] }) + "\n```";
}
function final(): string {
  return JSON.stringify({ type: "final", answer: "Approved total: 42.", citations: [{ sourceId: "dossier", start: 0, end: 19, quote: "Approved total: 42." }] });
}
function response(request: ProviderRequest, content: string): ProviderResponse {
  return { model: request.model, content, usage: { inputTokens: 100, outputTokens: 50, totalCostUsd: 0 }, latencyMs: 1, finishReason: "stop" };
}
async function fixture(
  complete: (request: ProviderRequest) => Promise<ProviderResponse>,
  approvalDecision: "approved" | "rejected" = "approved"
) {
  const directory = await mkdtemp(path.join(tmpdir(), "orchize-context-runtime-"));
  const config: RouterConfig = { host: "127.0.0.1", port: 43110, mobileToken: "test", defaultProvider: "mock",
    dataDir: directory, mobileRoot: directory, runtimeDir: directory, maxTaskBudgetUsd: 0.5,
    spendLimits: { dailyUsd: 5, monthlyUsd: 100 }, models: { cheap: "cheap", mid: "mid", frontier: "frontier", judge: "judge" } };
  const telemetry = await TelemetryStore.open(path.join(directory, "telemetry.sqlite"));
  const runtime = new RouterRuntime(config, { id: "mock", complete, isAvailable: () => true, listModels: async () => [] }, [], telemetry);
  const approved = new Set<string>();
  runtime.on("snapshot", snapshot => {
    for (const approval of snapshot.approvals) if (approval.status === "pending" && !approved.has(approval.id)) {
      approved.add(approval.id);
      queueMicrotask(() => void runtime.decideApproval(approval.id, approvalDecision));
    }
  });
  return { runtime, telemetry };
}
async function terminal(task: AgentTask): Promise<void> {
  const deadline = Date.now() + 10_000;
  while (!['completed', 'failed', 'cancelled', 'awaiting_spec_confirmation'].includes(task.status)) {
    if (Date.now() > deadline) throw new Error(`Task timed out at ${task.status}`);
    await new Promise(resolve => setTimeout(resolve, 10));
  }
}
const options = { forcedRoute: { kind: "model" as const, id: "cheap" }, remoteNetworkApproved: true,
  budget: { maxInputTokens: 100_000, maxOutputTokens: 20_000, maxTurns: 6 } };

test("short explicit corpus uses one accounted model call and no workspace or sandbox", async () => {
  const requests: ProviderRequest[] = [];
  const { runtime, telemetry } = await fixture(async request => { requests.push(request); return response(request, final()); });
  let programs = 0;
  runtime.setContextProgramRunner(async () => { programs++; throw new Error("Unexpected program"); }, capability);
  const prompt = typed("Approved total: 42.");
  const task = await runtime.submitTask(prompt, options);
  await terminal(task);
  assert.equal(task.status, "completed", task.error);
  assert.equal(task.originalPrompt, prompt);
  assert.equal(task.trustPreset, "read_only");
  assert.equal(programs, 0); assert.equal(requests.length, 1);
  assert.ok(requests[0]!.messages.some(message => message.content === instructions));
  assert.equal(requests[0]!.tools, undefined);
  assert.equal(telemetry.listToolInvocations(task.id).length, 0);
  assert.equal(telemetry.listRunModelCharges(task.id).length, 1);
  assert.equal(task.inputTokens, 100);
  assert.match(task.result!, /Draft: source scope/);
  telemetry.close();
});

test("recursive corpus uses the broker, exact capability approval, and attributed child slices", async () => {
  const requests: ProviderRequest[] = [];
  const { runtime, telemetry } = await fixture(async request => {
    requests.push(request); return response(request, JSON.stringify({ program: `stage-${requests.length}` }));
  });
  let programs = 0;
  runtime.setContextProgramRunner(async input => {
    programs++;
    if (input.program === "stage-1") {
      assert.ok(input.corpus[0]!.content.includes("UNSENT_DISTANT_SOURCE"));
      return { content: JSON.stringify({ type: "questions", questions: [{ question: "What is the approved total?", ranges: [{ sourceId: "dossier", start: 0, end: 19 }] }] }), receipt: {} };
    }
    if (input.program === "stage-2") assert.equal(input.corpus[0]!.content, "Approved total: 42.");
    else assert.equal(input.receipts[0]!.answer.answer, "Approved total: 42.");
    return { content: final(), receipt: { sandboxDurationMs: 1 } };
  }, capability);
  const task = await runtime.submitTask(typed("Approved total: 42." + "-".repeat(45_000) + "UNSENT_DISTANT_SOURCE"), options);
  await terminal(task);
  assert.equal(task.status, "completed", task.error);
  assert.equal(programs, 3); assert.equal(requests.length, 3);
  for (const request of requests) assert.ok(request.messages.some(message => message.content === instructions));
  assert.doesNotMatch(JSON.stringify(requests), /UNSENT_DISTANT_SOURCE/);
  assert.equal(telemetry.listRunModelCharges(task.id).length, 3);
  assert.equal(task.turns, 3);
  const approval = telemetry.listApprovals(task.id).find(item => item.toolRequest.args.contextScopeHash)!;
  assert.equal(approval.status, "approved");
  assert.equal(telemetry.listApprovals(task.id).length, 1, "route, network and sealed source scope share one concrete review");
  assert.match(approval.reason, /up to six analysis steps/);
  assert.equal(task.remoteNetworkApproved, true);
  assert.match(String(approval.toolRequest.args.corpusSha256), /^[a-f0-9]{64}$/);
  const completed = telemetry.listRunEvents(task.id).find(event => event.type === "context.execution_completed")!;
  assert.equal(completed.payload.recursive, true);
  assert.equal(completed.payload.tokenSavings, "unmeasured");
  const usage = reconcileContextUsage(runtime.getRunDetails(task.id))!;
  assert.equal(usage.accounting, "complete");
  assert.equal(usage.dispatchedCalls, 3);
  assert.equal(usage.receiptedCalls, 3);
  assert.deepEqual(usage.totals, {
    inputTokens: 300,
    outputTokens: 150,
    cachedInputTokens: null,
    uncachedInputTokens: null
  });
  assert.equal(usage.quality, "not_assessed");
  assert.deepEqual(usage.issues, []);
  assert.match(usage.semantics, /Missing cache counts stay unknown/);
  telemetry.close();
});

test("rejecting the combined context consent stops the run as an execution gate", async () => {
  let calls = 0, programs = 0;
  const { runtime, telemetry } = await fixture(async request => {
    calls++; return response(request, final());
  }, "rejected");
  runtime.setContextProgramRunner(async () => {
    programs++; return { content: final(), receipt: {} };
  }, capability);
  const task = await runtime.submitTask(typed("x".repeat(30_001)), options);
  await terminal(task);
  assert.equal(task.status, "failed");
  assert.equal(task.error, "Action rejected by user.");
  assert.match(task.currentStep!, /execution route was not authorized/i);
  assert.equal(calls, 0); assert.equal(programs, 0);
  assert.equal(telemetry.listRunEvents(task.id).some(event => event.type === "approval.revision_requested"), false);
  telemetry.close();
});

test("adaptive replay rejects a stored selection that differs from the approved envelope", async () => {
  const directory = await mkdtemp(path.join(tmpdir(), "orchize-context-adaptive-replay-"));
  const telemetry = await TelemetryStore.open(path.join(directory, "telemetry.sqlite"));
  const config: RouterConfig = { host: "127.0.0.1", port: 43111, mobileToken: "test", defaultProvider: "mock",
    dataDir: directory, mobileRoot: directory, runtimeDir: directory, maxTaskBudgetUsd: 0.5,
    spendLimits: { dailyUsd: 5, monthlyUsd: 100 }, models: { cheap: "cheap", mid: "mid", frontier: "frontier", judge: "judge" } };
  const selection = { id: "routine:reasoning-low", baseModelId: "routine", provider: "codex", role: "primary" as const,
    executionSettings: { reasoningEffort: "low" as const } };
  const descriptor: ModelDescriptor = {
    id: selection.id, baseModelId: selection.baseModelId, provider: "codex", displayName: "routine",
    executionSettings: selection.executionSettings, supportedReasoningEfforts: ["low"],
    capabilities: { chat: true, tools: true, reasoning: true, vision: false, embeddings: false, fim: false, structuredOutput: true },
    contextWindow: 128_000, maxOutputTokens: 16_000, privacyClass: "confidential",
    pricing: { inputPerMillionUsd: 0, outputPerMillionUsd: 0 }, enabled: true,
    health: { available: true, successRate: 1, p50LatencyMs: 0, p95LatencyMs: 0, consecutiveFailures: 0, checkedAt: new Date().toISOString() },
    metadata: { billingMode: "subscription", modelSelection: "explicit" }
  };
  const candidate: RouteCandidate = { id: "codex:routine-low", strategy: "single_model", models: [selection],
    expectedSuccess: 0.7, expectedCostUsd: 0, expectedLatencyMs: 1, approvalBurden: 0, eligible: false,
    rejectionReasons: ["quality_unproven", "measurement_unproven"], evidenceLevel: "catalog_estimate", utility: 0 };
  const route = { models: [selection], candidates: [candidate] } as RoutePlan;
  const envelope = createAdaptiveRoutingEnvelope(route, [descriptor], {
    routineModelId: selection.id, reviewModelId: selection.id
  });
  envelope.approvedAt = new Date().toISOString();
  const registry = new ProviderRegistry(); registry.seedModels([descriptor]);
  const runtime = new RouterRuntime(config, { id: "mock", complete: async request => response(request, final()),
    isAvailable: () => true, listModels: async () => [] }, [], telemetry, registry);
  const taskId = "adaptive-context-replay", now = new Date().toISOString();
  const task = { id: taskId, prompt: "bounded", originalPrompt: "bounded", status: "running",
    trustPreset: "read_only", environmentKind: "local_checkout", remoteNetworkApproved: true,
    budget: { maxCostUsd: 0.5, maxInputTokens: 100_000, maxOutputTokens: 20_000, maxTurns: 6,
      maxToolCalls: 1, maxWallTimeMs: 300_000 }, costUsd: 0, inputTokens: 0, outputTokens: 0,
    turns: 0, toolCalls: 0, retryCount: 0, controllerRole: "controller", activeRoles: ["controller"],
    createdAt: now, updatedAt: now,
    adaptiveRouting: { mode: "catalog_exploration", envelope }, routePlan: route, plan: route } as unknown as AgentTask;
  const contextScopeHash = "f".repeat(64), invocationId = "context-v1:root:0";
  const approval: ApprovalRequest = { id: "adaptive-context-approval", taskId, runId: taskId, status: "approved",
    reason: "combined context consent", createdAt: new Date().toISOString(),
    toolRequest: { id: "adaptive-context-request", taskId, runId: taskId,
      idempotencyKey: `${taskId}:context:sealed:v1`, requestedBy: "controller", tool: "inspect_terminal_output",
      args: { reviewOnly: true, contextScopeHash }, summary: "combined context consent", riskLevel: "high",
      trustPreset: "read_only", requiresApproval: true, createdAt: new Date().toISOString() } };
  await telemetry.saveTask(task);
  await telemetry.saveApproval(approval);
  await telemetry.appendRunEvent({ id: "context-approved", runId: taskId, sequence: 1,
    type: "execution.context_scope_approved", payload: { adaptiveEnvelopeHash: envelope.hash, scopeHash: contextScopeHash },
    timestamp: new Date().toISOString() });
  const valid = selectStepRoute({ envelope, candidates: route.candidates, descriptors: [descriptor], invocationId,
    intent: "routine", trigger: "routine_evidence_step", evidenceIds: [], verified: false, estimatedInputTokens: 100 });
  const tampered = { ...valid, selection: { ...valid.selection, provider: "openai" } };
  await telemetry.appendRunEvent({ id: "tampered-decision", runId: taskId, sequence: 2,
    type: "execution.step_route_selected", payload: { invocationId, envelopeHash: envelope.hash, decision: tampered },
    timestamp: new Date().toISOString() });
  const select = (runtime as unknown as { selectAdaptiveStep(
    task: AgentTask, request: ProviderRequest, invocationId: string, intent: "routine"
  ): Promise<unknown> }).selectAdaptiveStep.bind(runtime);
  await assert.rejects(select(task, { model: selection.id, messages: [{ role: "user", content: "bounded" }] }, invocationId, "routine"),
    /durable adaptive decision no longer matches its approved scope/);
  assert.equal(task.routePlan!.models[0]!.provider, "codex");
  telemetry.close();
});

test("a context call never hides a generation repair retry or redispatches ambiguous usage", async () => {
  let calls = 0;
  const { runtime, telemetry } = await fixture(async () => {
    calls++;
    throw new Error('local request failed: 500 llama-server returned invalid tool call arguments for "write_file": unexpected end of JSON input');
  });
  const task = await runtime.submitTask(typed("Approved total: 42."), options);
  await terminal(task);
  assert.equal(task.status, "failed"); assert.equal(calls, 1);
  assert.equal(telemetry.listRunEvents(task.id).some(event => event.type === "model.response_repair_retry"), false);
  await runtime.controlTask(task.id, "retry");
  await terminal(task);
  assert.equal(calls, 1);
  assert.match(task.error!, /indeterminate completion/);
  telemetry.close();
});

test("large explicit sources fail before dispatch if no sealed runner is configured", async () => {
  let calls = 0;
  const { runtime, telemetry } = await fixture(async request => { calls++; return response(request, final()); });
  await assert.rejects(runtime.submitTask(typed("x".repeat(30_001)), options), /requires the configured pinned sealed runner/);
  assert.equal(calls, 0); assert.equal(telemetry.listTasks().length, 0);
  telemetry.close();
});

test("context strategy labels require an actual executor boundary", () => {
  const spec = new TaskCompiler().compile(instructions);
  spec.taskType = "long_context_synthesis"; spec.preferredContext = ["rlm", "long_context"];
  const planner = new ContextPlanner();
  assert.equal(planner.plan(spec, undefined).strategies.includes("rlm"), false);
  assert.equal(planner.plan(spec, undefined, { decompositionAvailable: true }).strategies.includes("rlm"), true);
});

test("cancellation during final receipt persistence cannot mark a context run completed", async () => {
  const { runtime, telemetry } = await fixture(async request => response(request, final()));
  const save = telemetry.saveArtifact.bind(telemetry);
  telemetry.saveArtifact = async artifact => {
    if (artifact.label === "Bounded context execution receipt") await runtime.controlTask(artifact.runId, "cancel");
    return save(artifact);
  };
  const task = await runtime.submitTask(typed("Approved total: 42."), options);
  await terminal(task);
  await new Promise(resolve => setTimeout(resolve, 30));
  assert.equal(task.status, "cancelled");
  assert.equal(task.result, undefined);
  assert.equal(telemetry.listArtifacts(task.id).some(artifact => artifact.label === "Final report"), false);
  telemetry.close();
});

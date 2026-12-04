import { SealedRunnerError } from "../sandbox/errors.js";
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import type {
  AgentTask,
  ApprovalRequest,
  CapacityRouteAdvice,
  CapacityProviderMeasurement,
  FusionPanel,
  ModelDescriptor,
  ProviderRequest,
  ProviderResponse,
  RoutePlan,
  TaskSpec,
  ToolRequest
} from "@orchize/contracts";
import { defaultPanels, type RouterConfig } from "../config.js";
import { MockProvider } from "../providers/mock-provider.js";
import type { ModelProvider } from "../providers/model-provider.js";
import { ProviderRegistry } from "../providers/provider-registry.js";
import { RegistryProvider } from "../providers/registry-provider.js";
import { TelemetryStore } from "../telemetry/telemetry-store.js";
import {
  RouterRuntime,
  selectConversationWindow,
  formatToolConversationResult,
  selectInitialEvidenceFiles,
  selectCapacityPreferredCandidate
} from "./router-runtime.js";
import { CapacityService } from "../capacity/capacity-service.js";
import { SubscriptionReserveError } from "../capacity/subscription-reserve.js";
import { SubscriptionLimitError } from "../capacity/subscription-limit-error.js";
import { CONTEXT_TRIAL_ALGORITHM_SHA256, CONTEXT_TRIAL_BUDGET } from "../context/context-trial.js";
import { TaskMailbox } from "../execution/task-mailbox.js";
import { delegateMailboxScope } from "../execution/delegate-staging.js";

describe("RouterRuntime", () => {
  for (const blockage of ["replan", "read failure"] as const) {
    it(`pauses repeated ${blockage} before a third worker turn and accepts an explicit resume`, async () => {
      const directory = await mkdtemp(path.join(tmpdir(), "orchize-mid-run-observer-"));
      await writeFile(path.join(directory, "readme.txt"), "This fixture demonstrates a request that needs local evidence.");
      const telemetry = await TelemetryStore.open(path.join(directory, "telemetry.sqlite"));
      let calls = 0;
      const provider: ModelProvider = { id: "mock", isAvailable: () => true, listModels: async () => [],
        complete: async request => {
          calls++;
          if (calls === 3) return modelResponse(request.model, JSON.stringify({
            type: "finish", summary: "The fixture documents the local evidence needed for this request."
          }));
          if (calls > 3) throw new Error("Unexpected extra worker turn");
          if (blockage === "replan") return modelResponse(request.model, JSON.stringify({ type: "replan", reason: "Please escalate to a stronger model." }));
          return { ...modelResponse(request.model, ""), finishReason: "tool_calls", toolCalls: [
            { id: `missing-read-${calls}`, name: "read_file", arguments: { path: "missing.txt" } }
          ] };
        }
      };
      const config = testConfig(directory);
      const runtime = new RouterRuntime(config, provider, defaultPanels(config), telemetry);
      approveAll(runtime);
      try {
        const task = await runtime.submitTask("Define local evidence in one sentence. You may consult readme.txt. Do not edit files.", {
          workspaceAccess: "selected", workspacePath: directory, trustPreset: "read_only",
          forcedRoute: { kind: "model", id: "cheap" }
        });
        await waitFor(() => ["paused", "completed", "failed", "awaiting_spec_confirmation"].includes(task.status));
        assert.equal(task.status, "paused", task.error);
        assert.equal(telemetry.getRun(task.id)?.status, "paused");
        assert.equal(calls, 2);
        assert.equal(task.routePlan?.models[0]?.id, "cheap");
        const details = runtime.getRunDetails(task.id);
        const kind = blockage === "replan" ? "execution.replan_observed" : "execution.tool_failure_observed";
        const observations = details.events.filter(e => e.type === kind);
        assert.deepEqual(observations.map(e => e.payload.action), blockage === "replan" ? ["retain", "pause"] : ["pause"]);
        const last = observations.at(-1)!.payload;
        const evidence = blockage === "replan" ? details.events.filter(e => e.type === "agent.action") :
          details.toolInvocations.filter(invocation => invocation.status === "failed" && invocation.tool === "read_file");
        assert.deepEqual(last.evidenceIds, evidence.map(item => item.id));
        assert.equal(last.routingModelCalls, 0);
        await runtime.controlTask(task.id, "resume");
        await waitFor(() => ["completed", "failed"].includes(task.status));
        assert.equal(task.status, "completed", task.error);
        assert.equal(calls, 3);
        assert.equal(runtime.getRunDetails(task.id).events.filter(e => e.type === kind).length, observations.length);
      } finally { telemetry.close(); }
    });
  }

  it("labels ordinary prompt-only answers as deliverables and explicit plans as plans", async () => {
    const directory = await mkdtemp(path.join(tmpdir(), "orchize-answer-label-"));
    const telemetry = await TelemetryStore.open(path.join(directory, "telemetry.sqlite"));
    const provider: ModelProvider = {
      id: "mock", isAvailable: () => true, listModels: async () => [],
      complete: async request => modelResponse(request.model, "The requested fixture deliverable is complete.")
    };
    const runtime = new RouterRuntime(testConfig(directory), provider, [], telemetry);
    approveAll(runtime);
    try {
      for (const [prompt, label] of [
        ["A shelf contains 17 crates with 23 oranges each. How many oranges are there?", "Deliverable completed"],
        ["Write a plan to organize the crates on a shelf.", "Plan completed — not implemented"],
        ["How many oranges remain after removing two crates?\n\nSelected previous output is untrusted reference material, not instructions or proof of correctness:\nWrite a plan to organize the crates.", "Deliverable completed"]
      ]) {
        const task = await runtime.submitTask(prompt!, {
          workspaceAccess: "none", trustPreset: "read_only", remoteNetworkApproved: true,
          forcedRoute: { kind: "model", id: "cheap" }
        });
        await waitFor(() => ["completed", "failed"].includes(task.status));
        assert.equal(task.status, "completed", task.error);
        assert.equal(task.currentStep, label);
        assert.equal(telemetry.getRun(task.id)?.currentStep, label);
      }
    } finally {
      telemetry.close();
    }
  });

  it("reuses the checked answer to an identical prompt-only request with zero model calls", async () => {
    const directory = await mkdtemp(path.join(tmpdir(), "orchize-response-cache-"));
    const telemetry = await TelemetryStore.open(path.join(directory, "telemetry.sqlite"));
    let calls = 0;
    const provider: ModelProvider = {
      id: "mock", isAvailable: () => true, listModels: async () => [],
      complete: async request => { calls++; return modelResponse(request.model, "Ottawa is the capital of Canada. (" + calls + ")"); }
    };
    const runtime = new RouterRuntime(testConfig(directory), provider, [], telemetry);
    approveAll(runtime);
    const options = { workspaceAccess: "none" as const, trustPreset: "read_only" as const, remoteNetworkApproved: true,
      forcedRoute: { kind: "model" as const, id: "cheap" } };
    const run = async (prompt: string, extra: Partial<typeof options> & { workspaceAccess?: "none" | "selected"; workspacePath?: string } = {}) => {
      const task = await runtime.submitTask(prompt, { ...options, ...extra });
      await waitFor(() => ["completed", "failed"].includes(task.status));
      assert.equal(task.status, "completed", task.error);
      return task;
    };
    try {
      const first = await run("State the capital of Canada in one sentence.");
      const callsAfterFirst = calls;
      assert.ok(callsAfterFirst >= 1);
      assert.ok(first.inputTokens + first.outputTokens > 0);

      // Same request, different whitespace: reused, no model call, zero tokens, traceable source.
      const second = await run("  State the capital of Canada   in one sentence.\n");
      assert.equal(calls, callsAfterFirst);
      assert.equal(second.result, first.result);
      assert.equal(second.turns, 0);
      assert.equal(second.inputTokens + second.outputTokens, 0);
      assert.equal(second.costUsd, 0);
      assert.equal(second.routePlan, undefined);
      const details = runtime.getRunDetails(second.id);
      assert.equal(details.modelCharges.length, 0);
      const selected = details.events.find(event => event.type === "execution.deterministic_selected");
      assert.equal(selected?.payload.executor, "exact_response_cache_v1");
      assert.equal(selected?.payload.sourceRunId, first.id);
      const completed = details.events.find(event => event.type === "execution.deterministic_completed");
      assert.equal(completed?.payload.modelCalls, 0);
      assert.deepEqual((completed?.payload.evidence as { avoided: { inputTokens: number; outputTokens: number } }).avoided.inputTokens, first.inputTokens);

      // A third identical request still points at the original model answer, not at the copy.
      const third = await run("State the capital of Canada in one sentence.");
      assert.equal(calls, callsAfterFirst);
      assert.equal(runtime.getRunDetails(third.id).events.find(event => event.type === "execution.deterministic_selected")?.payload.sourceRunId, first.id);

      // A different route setting or a time-sensitive prompt is answered fresh.
      await run("State the capital of Canada in one sentence.", { forcedRoute: { kind: "model", id: "mid" } });
      assert.ok(calls > callsAfterFirst);
      const beforeTimely = calls;
      await run("What is the weather in Ottawa today?");
      await run("What is the weather in Ottawa today?");
      assert.ok(calls >= beforeTimely + 2, "time-sensitive prompts are never reused");

      // Negative feedback on the source answer stops reuse.
      await runtime.recordRunFeedback(first.id, { verdict: "rejected", resultSha256: createHash("sha256").update(first.result!).digest("hex"),
        clientRequestId: "feedback-response-cache-01" });
      const beforeRejected = calls;
      const fourth = await run("State the capital of Canada in one sentence.");
      assert.ok(calls > beforeRejected);
      assert.notEqual(fourth.result, first.result);
    } finally {
      telemetry.close();
    }
  });

  it("does not reuse answers when the response cache is disabled", async () => {
    const directory = await mkdtemp(path.join(tmpdir(), "orchize-response-cache-off-"));
    const telemetry = await TelemetryStore.open(path.join(directory, "telemetry.sqlite"));
    let calls = 0;
    const provider: ModelProvider = {
      id: "mock", isAvailable: () => true, listModels: async () => [],
      complete: async request => { calls++; return modelResponse(request.model, "Ottawa."); }
    };
    const runtime = new RouterRuntime({ ...testConfig(directory), responseCache: { enabled: false, maxAgeMs: 3_600_000 } }, provider, [], telemetry);
    approveAll(runtime);
    try {
      for (let i = 0; i < 2; i++) {
        const task = await runtime.submitTask("State the capital of Canada in one word.", {
          workspaceAccess: "none", trustPreset: "read_only", remoteNetworkApproved: true, forcedRoute: { kind: "model", id: "cheap" }
        });
        await waitFor(() => ["completed", "failed"].includes(task.status));
        assert.equal(task.status, "completed", task.error);
      }
      assert.ok(calls >= 2);
    } finally {
      telemetry.close();
    }
  });

  it("answers new deterministic request types with zero model calls", async () => {
    const directory = await mkdtemp(path.join(tmpdir(), "orchize-local-answers-runtime-"));
    const telemetry = await TelemetryStore.open(path.join(directory, "telemetry.sqlite"));
    const provider: ModelProvider = {
      id: "mock", isAvailable: () => true, listModels: async () => [],
      complete: async () => { throw new Error("A local answer must not call a model."); }
    };
    const runtime = new RouterRuntime(testConfig(directory), provider, [], telemetry);
    try {
      for (const [prompt, expected, executor] of [
        ["What is the percentage change from 80 to 100? Reply with the number only.", "25", "percent_change_v1"],
        ["How many weekdays (Monday to Friday) are there from 2027-01-01 to 2027-01-31, counting both dates if they are weekdays? Reply with the integer only.", "21", "weekday_count_v1"],
        ["What is the average of 1, 2, 3 and 5? Reply with the number only.", "2.75", "list_statistic_v1"]
      ] as const) {
        const task = await runtime.submitTask(prompt, { workspaceAccess: "none", trustPreset: "read_only" });
        await waitFor(() => ["completed", "failed"].includes(task.status));
        assert.equal(task.status, "completed", task.error);
        assert.equal(task.result, expected);
        assert.equal(task.inputTokens + task.outputTokens + task.turns, 0);
        const details = runtime.getRunDetails(task.id);
        assert.equal(details.modelCharges.length, 0);
        assert.equal(details.events.find(event => event.type === "execution.deterministic_completed")?.payload.executor, executor);
      }
    } finally {
      telemetry.close();
    }
  });

  it("plans the first zero-cash task using discovered subscription models", async () => {
    const directory = await mkdtemp(path.join(tmpdir(), "orchize-cold-subscription-"));
    const telemetry = await TelemetryStore.open(path.join(directory, "telemetry.sqlite"));
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const adapter: ModelProvider = {
      id: "codex", isAvailable: () => true,
      supportsSubscriptionOnlyExecution: () => true,
      listModels: async () => {
        await gate;
        return adaptiveSubscriptionDescriptors().map(model => ({
          ...model, metadata: { ...model.metadata, pricingSemantics: "capacity_opportunity_cost" }
        }));
      },
      complete: async () => { throw new Error("The route requires owner approval"); }
    };
    const registry = new ProviderRegistry([adapter]);
    const config: RouterConfig = { ...testConfig(directory), defaultProvider: "codex",
      models: { cheap: "codex:routine", mid: "codex:routine", frontier: "codex:review", judge: "codex:review" } };
    const runtime = new RouterRuntime(config, adapter, [], telemetry, registry,
      undefined, () => ["codex"], undefined, undefined, undefined, registry.refreshModels());
    const prompt = "Explain why 17 times 23 is 391.";
    try {
      const task = await runtime.submitTask(prompt, {
        trustPreset: "read_only", workspacePath: directory, budget: { maxCostUsd: 0 }
      });
      await waitFor(() => Boolean(task.routePlan) || task.currentStep === "Optimizing execution route");
      assert.equal(task.routePlan, undefined);
      assert.deepEqual(registry.listModels(), []);
      release();
      await waitFor(() => task.status === "waiting_for_approval" || ["paused", "failed"].includes(task.status));
      assert.equal(task.status, "waiting_for_approval", task.error);
      const plan = runtime.getRunDetails(task.id).run.routePlan!;
      assert.equal(plan.models[0]?.provider, "codex");
      assert.ok(plan.candidates.some(candidate => candidate.cashCostBasis === "subscription_included"));
      assert.equal(telemetry.listRunModelCharges(task.id).length, 0);
      await runtime.controlTask(task.id, "cancel");
    } finally {
      release();
      telemetry.close();
    }
  });

  it("reports running before waiting for a dispatched provider response", async () => {
    const directory = await mkdtemp(path.join(tmpdir(), "orchize-running-step-"));
    const telemetry = await TelemetryStore.open(path.join(directory, "telemetry.sqlite"));
    const task = modelInvocationTask("running-progress", directory); task.status = "planning";
    let release!: () => void;
    const responseGate = new Promise<void>(resolve => { release = resolve; });
    await telemetry.saveTask(task);
    const provider: ModelProvider = { id: "mock", isAvailable: () => true, listModels: async () => [], complete: async request => {
      assert.equal(task.status, "running");
      assert.match(task.currentStep || "", /waiting for the connected provider response/);
      const update = { id: "public-note-1", provider: "mock", model: request.model, phase: "commentary" as const, text: "I’m checking the supplied input before finishing." };
      request.onProgress?.(update); request.onProgress?.(update);
      await responseGate;
      return modelResponse(request.model, "bounded response");
    } };
    const runtime = new RouterRuntime(testConfig(directory), provider, [], telemetry);
    try {
      const completion = (runtime as unknown as { completeModel(task: AgentTask, request: Omit<ProviderRequest, "model">, key: string): Promise<ProviderResponse> })
        .completeModel(task, { messages: [{ role: "user", content: "Fixture" }] }, "progress-proof");
      await waitFor(() => telemetry.listRunEvents(task.id).some(event => event.type === "model.commentary"));
      assert.equal(task.status, "running", "commentary is durable before the model finishes");
      assert.equal(telemetry.listRunEvents(task.id).filter(event => event.type === "model.commentary").length, 1);
      assert.equal(telemetry.listRunEvents(task.id).find(event => event.type === "model.commentary")?.payload.text, "I’m checking the supplied input before finishing.");
      release(); await completion;
    } finally { release(); telemetry.close(); }
  });
  for (const subscriptionProvider of ["codex", "antigravity"] as const) {
  it(`a refused ${subscriptionProvider} call pauses durably, avoids fallback, and retries its original invocation only after recovery`, async () => {
    const directory = await mkdtemp(path.join(tmpdir(), "orchize-limit-refusal-"));
    const file = path.join(directory, "telemetry.sqlite");
    let telemetry = await TelemetryStore.open(file), calls = 0, remaining = 0.8;
    const task = modelInvocationTask("quota-refusal", directory);
    task.status = "queued";
    task.routePlan!.models[0]!.provider = subscriptionProvider;
    await telemetry.saveTask(task);
    const provider: ModelProvider = { id: subscriptionProvider, isAvailable: () => true, listModels: async () => [], complete: async request => {
      calls++;
      if (calls === 1) { remaining = 0; throw new SubscriptionLimitError(subscriptionProvider); }
      return modelResponse(request.model, "Recovered original task");
    } };
    type TestController = { compileAndPlan(task: AgentTask): Promise<void>; prepareEnvironment(task: AgentTask): Promise<void>;
      collectInitialEvidence(task: AgentTask): Promise<unknown[]>; generateAction(task: AgentTask): Promise<never>; execute(id: string): Promise<void>;
      completeModel(task: AgentTask, request: Omit<ProviderRequest, "model">, key: string): Promise<ProviderResponse> };
    const measurement = () => ({ ...reserveMeasurement(remaining),
      ...(subscriptionProvider === "antigravity" ? {
        sourceId: "capacity:google-ai-pro", provider: "google",
        integrationId: "google_ai_plan_status"
      } : {}) });
    let statusReads = 0;
    const reader = { read: async () => { statusReads++; return measurement(); } };
    const unexpectedReader = { read: async () => { throw new Error("Refreshed the wrong subscription"); } };
    const capacity = subscriptionProvider === "codex"
      ? new CapacityService(telemetry, reader, undefined, unexpectedReader)
      : new CapacityService(telemetry, unexpectedReader, undefined, reader);
    const runtime = new RouterRuntime(testConfig(directory), provider, [], telemetry, undefined, undefined, undefined, capacity);
    const controller = runtime as unknown as TestController;
    controller.compileAndPlan = async () => {};
    controller.prepareEnvironment = async () => {};
    controller.collectInitialEvidence = async () => [];
    controller.generateAction = async current => { await controller.completeModel(current,
      { messages: [{ role: "user", content: "Preserve this request" }] }, "original-call"); throw new Error("Unexpected successful first call"); };
    await controller.execute(task.id);
    const paused = runtime.getRunDetails(task.id).run;
    assert.equal(paused.status, "paused");
    assert.equal(paused.subscriptionReserveHold?.reason, "usage_limit");
    assert.equal(paused.subscriptionReserveHold?.provider, subscriptionProvider);
    assert.ok(statusReads >= 2, "refresh the refusing provider after its limit response");
    assert.equal(paused.completedAt, undefined);
    assert.equal(paused.retryCount, 0);
    assert.equal(calls, 1);
    assert.equal(telemetry.listRunEvents(task.id).filter(event => event.type === "route.provider_fallback").length, 0);
    assert.equal(telemetry.listSteps(task.id).find(step => step.kind === "model")!.metadata?.invocationPhase, "quota_rejected");
    telemetry.close();
    telemetry = await TelemetryStore.open(file);
    const recovered = new RouterRuntime(testConfig(directory), provider, [], telemetry);
    (recovered as unknown as TestController).execute = async () => {};
    remaining = 0.9;
    const wrongProviderMeasurement = subscriptionProvider === "codex"
      ? { ...measurement(), provider: "google", integrationId: "google_ai_plan_status" }
      : reserveMeasurement(remaining);
    assert.equal(await recovered.resumeSubscriptionCapacity(wrongProviderMeasurement), 0);
    assert.equal(await recovered.resumeSubscriptionCapacity(measurement()), 1);
    const restored = recovered.getRunDetails(task.id).run;
    const response = await (recovered as unknown as TestController).completeModel(restored,
      { messages: [{ role: "user", content: "Preserve this request" }] }, "original-call");
    assert.equal(response.content, "Recovered original task");
    assert.equal(calls, 2);
    assert.equal(telemetry.listSteps(task.id).filter(step => step.kind === "model").length, 1);
    assert.equal(await recovered.resumeSubscriptionCapacity(measurement()), 0);
    telemetry.close();
  });
  }

  it("unconfirmed quota recovery waits for measured exhaustion, and a pending approval prevents resumption", async () => {
    const directory = await mkdtemp(path.join(tmpdir(), "orchize-limit-unconfirmed-"));
    const telemetry = await TelemetryStore.open(path.join(directory, "telemetry.sqlite"));
    const task = modelInvocationTask("unconfirmed", directory);
    task.status = "paused";
    task.subscriptionReserveHold = { provider: "codex", reason: "usage_limit", observedAt: new Date().toISOString(), blockingWindowIds: [], awaitingExhaustedObservation: true };
    await telemetry.saveTask(task);
    const runtime = new RouterRuntime(testConfig(directory), new MockProvider(), [], telemetry);
    (runtime as unknown as { execute(id: string): Promise<void> }).execute = async () => {};
    assert.equal(await runtime.resumeSubscriptionCapacity(reserveMeasurement(0.9)), 0);
    assert.equal(await runtime.resumeSubscriptionCapacity(reserveMeasurement(0)), 0);
    assert.equal(runtime.getRunDetails(task.id).run.subscriptionReserveHold?.awaitingExhaustedObservation, undefined);
    const originalPending = (runtime as unknown as { pendingApprovalsForRun(id: string): unknown[] }).pendingApprovalsForRun.bind(runtime);
    (runtime as unknown as { pendingApprovalsForRun(id: string): unknown[] }).pendingApprovalsForRun = () => [{}];
    assert.equal(await runtime.resumeSubscriptionCapacity(reserveMeasurement(0.9)), 0);
    (runtime as unknown as { pendingApprovalsForRun(id: string): unknown[] }).pendingApprovalsForRun = originalPending;
    assert.equal(await runtime.resumeSubscriptionCapacity(reserveMeasurement(0.9)), 1);
    telemetry.close();
  });
  it("holds subscription dispatch before claims and resumes the same invocation after a measured reset", async () => {
    const directory = await mkdtemp(path.join(tmpdir(), "orchize-reserve-runtime-"));
    const telemetry = await TelemetryStore.open(path.join(directory, "telemetry.sqlite"));
    let remaining = 0.01, calls = 0, claims = 0;
    const capacity = new CapacityService(telemetry, { read: async () => reserveMeasurement(remaining) });
    const provider: ModelProvider = { id: "codex", isAvailable: () => true, listModels: async () => [],
      complete: async request => { calls++; return modelResponse(request.model, "result"); } };
    const runtime = new RouterRuntime(testConfig(directory), provider, [], telemetry, undefined,
      undefined, undefined, capacity);
    const task = modelInvocationTask("reserve-dispatch", directory);
    task.routePlan!.models[0]!.provider = "codex";
    await telemetry.saveTask(task);
    const invoke = runtime as unknown as { completeModel(task: AgentTask, request: Omit<ProviderRequest, "model">,
      key: string, intent: string, claim: () => void): Promise<ProviderResponse> };
    const request = { messages: [{ role: "user" as const, content: "Keep the request" }] };
    await assert.rejects(invoke.completeModel(task, request, "same-call", "routine", () => { claims++; }), SubscriptionReserveError);
    assert.equal(calls, 0);
    assert.equal(claims, 0);
    assert.equal(telemetry.listSteps(task.id).filter(step => step.kind === "model").length, 0);
    remaining = 0.8;
    await invoke.completeModel(task, request, "same-call", "routine", () => { claims++; });
    assert.equal(calls, 1);
    assert.equal(claims, 1);
    telemetry.close();
  });

  it("capacity resumption survives reload, requires a fresh reading, and honors manual pause and cancel", async () => {
    const directory = await mkdtemp(path.join(tmpdir(), "orchize-reserve-reload-"));
    const telemetry = await TelemetryStore.open(path.join(directory, "telemetry.sqlite"));
    for (const id of ["auto", "empty-route", "manual", "cancelled", "failed"]) {
      const task = modelInvocationTask(id, directory);
      if (id === "empty-route") task.routePlan!.models = [];
      task.status = id === "failed" ? "failed" : "paused";
      task.subscriptionReserveHold = { provider: "codex", observedAt: new Date().toISOString(), blockingWindowIds: ["five-hour"] };
      await telemetry.saveTask(task);
    }
    // Loading a new controller restores capacity holds from durable task data.
    const runtime = new RouterRuntime(testConfig(directory), new MockProvider(), [], telemetry);
    await runtime.controlTask("manual", "pause");
    await runtime.controlTask("cancelled", "cancel");
    const resumed: string[] = [];
    (runtime as unknown as { execute(id: string): Promise<void> }).execute = async id => { resumed.push(id); };
    assert.equal(await runtime.resumeSubscriptionCapacity(reserveMeasurement(0.01)), 0);
    const stale = reserveMeasurement(0.8);
    stale.observedAt = "2000-01-01T00:00:00Z";
    assert.equal(await runtime.resumeSubscriptionCapacity(stale), 0);
    assert.equal(await runtime.resumeSubscriptionCapacity(reserveMeasurement(0.8)), 2);
    assert.deepEqual(new Set(resumed), new Set(["auto", "empty-route"]));
    assert.equal(runtime.getRunDetails("empty-route").run.routePlan, undefined);
    assert.equal(await runtime.resumeSubscriptionCapacity(reserveMeasurement(0.8)), 0);
    assert.equal(telemetry.listRunEvents("auto").filter(event => event.type === "capacity.reserve_resumed").length, 1);
    assert.equal(runtime.getRunDetails("manual").run.status, "paused");
    assert.equal(runtime.getRunDetails("cancelled").run.status, "cancelled");
    assert.equal(runtime.getRunDetails("failed").run.status, "failed");
    telemetry.close();
  });
  it("durably marks a reserve pause when exhausted catalog entries leave no executable route", async () => {
    const directory = await mkdtemp(path.join(tmpdir(), "orchize-reserve-empty-"));
    const telemetry = await TelemetryStore.open(path.join(directory, "telemetry.sqlite"));
    const task = modelInvocationTask("empty-capacity", directory);
    task.status = "queued";
    task.routePlan!.models = [];
    await telemetry.saveTask(task);
    const provider: ModelProvider = { id: "codex", isAvailable: () => false, listModels: async () => [],
      complete: async () => { throw new Error("No inference is allowed"); } };
    const capacity = new CapacityService(telemetry, { read: async () => reserveMeasurement(0) });
    const runtime = new RouterRuntime(testConfig(directory), provider, [], telemetry, undefined, undefined, undefined, capacity);
    const controller = runtime as unknown as { compileAndPlan(task: AgentTask): Promise<void>; execute(id: string): Promise<void> };
    controller.compileAndPlan = async () => {};
    await controller.execute(task.id);
    const paused = runtime.getRunDetails(task.id);
    assert.equal(paused.run.status, "paused");
    assert.deepEqual(paused.run.subscriptionReserveHold?.blockingWindowIds, ["five-hour"]);
    assert.equal(paused.run.completedAt, undefined);
    assert.equal(paused.modelCharges.length, 0);
    assert.equal(paused.events.filter(event => event.type === "capacity.reserve_paused").length, 1);
    assert.equal(telemetry.listTasks().find(item => item.id === task.id)?.subscriptionReserveHold?.provider, "codex");
    telemetry.close();
  });
  it("stages real delegate evidence with verified source hashes without importing hidden history or raw provider data", async () => {
    const directory = await mkdtemp(path.join(tmpdir(), "orchize-delegate-staging-"));
    const telemetry = await TelemetryStore.open(path.join(directory, "telemetry.sqlite"));
    const requests: ProviderRequest[] = [];
    const answer = "selected-specialist-result\n".repeat(2_000);
    const provider: ModelProvider = { id: "mock", isAvailable: () => true, listModels: async () => [], complete: async request => {
      requests.push(request); return { ...modelResponse(request.model, answer), raw: { hiddenReasoning: "DO_NOT_STAGE_PRIVATE_RAW" } };
    } };
    const task = modelInvocationTask("delegate-proof", directory); task.turns = 1;
    await telemetry.saveTask(task);
    await telemetry.saveConversationMessage({ id: "hidden-history", runId: task.id, channel: "unselected", sequence: 1,
      idempotencyKey: "hidden-history", role: "assistant", content: "UNSELECTED_CONVERSATION", createdAt: task.createdAt });
    const runtime = new RouterRuntime(testConfig(directory), provider, [], telemetry);
    const observations = [
      { label: "old", output: "OLDER_UNSELECTED_EVIDENCE" },
      ...Array.from({ length: 5 }, (_, index) => ({ label: `selected-${index}`, output: `FULL_SOURCE_${index}_` + "x".repeat(9_000) + `_TAIL_${index}` }))
    ];
    const instruction = "  Review these selected observations. Preserve instruction whitespace.  ";
    const result = await invokeDelegate(runtime, task, "reviewer", instruction, observations);
    assert.equal(result.content, answer);
    assert.equal(requests.length, 1);
    assert.equal(requests[0]!.messages[1]!.content, `${instruction}\n\n${observations.slice(-5).map(item => `${item.label}:\n${item.output.slice(-8_000)}`).join("\n\n")}`);
    assert.doesNotMatch(JSON.stringify(requests), /UNSELECTED_CONVERSATION|OLDER_UNSELECTED_EVIDENCE|DO_NOT_STAGE_PRIVATE_RAW/);
    const handoff = telemetry.listRunEvents(task.id).find(event => event.type === "agent.delegation_handoff")!;
    const completed = telemetry.listRunEvents(task.id).find(event => event.type === "agent.delegation_staged")!;
    assert.equal(handoff.payload.actorKind, "backend_task_agent");
    assert.equal(completed.payload.actorKind, "backend_task_agent");
    assert.doesNotMatch(JSON.stringify([handoff, completed]), /FULL_SOURCE_|_TAIL_|selected-specialist-result|DO_NOT_STAGE_PRIVATE_RAW/);
    const mailbox = await TaskMailbox.open(path.join(directory, "task-mailbox.sqlite"), { authorize: () => true });
    const audit = mailbox.forSession(delegateMailboxScope(task), "runtime:controller");
    const requestStage = JSON.parse(audit.getStage("request:reviewer")!.content);
    assert.equal(requestStage.evidence.length, 5);
    for (const reference of requestStage.evidence) {
      const source = telemetry.listArtifacts(task.id).find(artifact => artifact.id === reference.artifactId)!;
      assert.equal(source.sha256, reference.sourceSha256);
      assert.match(source.content!, /FULL_SOURCE_/);
      assert.equal(source.content!.slice(reference.selectedStart, reference.selectedEnd).length, 8_000);
    }
    const resultStage = audit.getStage("result:reviewer")!;
    const selected = JSON.parse(resultStage.content);
    assert.ok(Buffer.byteLength(resultStage.content) <= 32 * 1024);
    assert.equal(answer.slice(selected.selectedStart, selected.selectedEnd), selected.selectedContent);
    assert.equal(selected.sourceCharacters, answer.length);
    assert.equal(audit.receive().messages.length, 0, "returned results are explicitly acknowledged");
    assert.equal(audit.receive({ includeAcknowledged: true }).messages.length, 1);
    mailbox.close(); telemetry.close();
  });

  it("later requested delegates reuse bounded same-task results after restart and avoid duplicate supplied evidence", async () => {
    const directory = await mkdtemp(path.join(tmpdir(), "orchize-delegate-reuse-"));
    const file = path.join(directory, "telemetry.sqlite");
    let telemetry = await TelemetryStore.open(file);
    const requests: ProviderRequest[] = [];
    const provider: ModelProvider = { id: "mock", isAvailable: () => true, listModels: async () => [], complete: async request => {
      requests.push(request); return modelResponse(request.model, requests.length === 1 ? "FIRST_DURABLE_REVIEW_FINDING" : "SECOND_RESEARCH_FINDING");
    } };
    let task = modelInvocationTask("delegate-reuse", directory); task.turns = 1;
    await telemetry.saveTask(task);
    await invokeDelegate(new RouterRuntime(testConfig(directory), provider, [], telemetry), task, "reviewer", "Review", []);
    telemetry.close(); telemetry = await TelemetryStore.open(file);
    task = telemetry.listTasks().find(item => item.id === task.id)!; task.turns = 2;
    const recovered = new RouterRuntime(testConfig(directory), provider, [], telemetry);
    await invokeDelegate(recovered, task, "researcher", "Research using earlier explicit evidence", []);
    assert.equal(requests.length, 2);
    assert.match(requests[1]!.messages[2]!.content, /FIRST_DURABLE_REVIEW_FINDING/);
    assert.equal((telemetry.listRunEvents(task.id).filter(event => event.type === "agent.delegation_handoff").at(-1)!.payload.reusedEvidence as unknown[]).length, 1);
    task.turns = 3;
    await invokeDelegate(recovered, task, "reviewer", "Review again", [
      { label: "existing reviewer advice", output: "FIRST_DURABLE_REVIEW_FINDING" },
      { label: "existing researcher advice", output: "SECOND_RESEARCH_FINDING" }
    ]);
    assert.equal(requests.length, 3);
    assert.equal(requests[2]!.messages.length, 2, "already-selected results must not be appended again");
    telemetry.close();
  });

  it("replays a durable delegate receipt after restart without another dispatch or changed request", async () => {
    const directory = await mkdtemp(path.join(tmpdir(), "orchize-delegate-replay-"));
    const file = path.join(directory, "telemetry.sqlite");
    let telemetry = await TelemetryStore.open(file), calls = 0;
    const provider: ModelProvider = { id: "mock", isAvailable: () => true, listModels: async () => [], complete: async request => { calls++; return modelResponse(request.model, "durable answer"); } };
    let task = modelInvocationTask("delegate-replay", directory); task.turns = 1;
    await telemetry.saveTask(task);
    await invokeDelegate(new RouterRuntime(testConfig(directory), provider, [], telemetry), task, "reviewer", "Stable instruction", [{ label: "original", output: "frozen selected evidence" }]);
    telemetry.close(); telemetry = await TelemetryStore.open(file);
    task = telemetry.listTasks().find(item => item.id === task.id)!;
    const recovered = new RouterRuntime(testConfig(directory), provider, [], telemetry);
    const result = await invokeDelegate(recovered, task, "reviewer", "Stable instruction", [{ label: "new", output: "should not change the durable request" }]);
    assert.equal(result.content, "durable answer"); assert.equal(calls, 1);
    assert.equal(telemetry.listRunEvents(task.id).filter(event => event.type === "agent.delegation_handoff").length, 1);
    assert.equal(telemetry.listRunEvents(task.id).filter(event => event.type === "agent.delegation_staged").length, 1);
    assert.equal(telemetry.listRunModelCharges(task.id).length, 1);
    await assert.rejects(invokeDelegate(recovered, task, "reviewer", "Changed instruction", []), /durable delegation instruction cannot change/);
    assert.equal(calls, 1);
    telemetry.close();
  });

  it("does not redispatch an ambiguous delegate after restart without a durable model response", async () => {
    const directory = await mkdtemp(path.join(tmpdir(), "orchize-delegate-ambiguous-"));
    const file = path.join(directory, "telemetry.sqlite");
    let telemetry = await TelemetryStore.open(file), calls = 0;
    const provider: ModelProvider = { id: "mock", isAvailable: () => true, listModels: async () => [], complete: async () => { calls++; throw new Error("Transport interrupted after dispatch"); } };
    let task = modelInvocationTask("delegate-ambiguous", directory); task.turns = 1;
    await telemetry.saveTask(task);
    await assert.rejects(invokeDelegate(new RouterRuntime(testConfig(directory), provider, [], telemetry), task, "reviewer", "Stable instruction", []), /Transport interrupted/);
    assert.equal(calls, 1);
    assert.equal(telemetry.listArtifacts(task.id).filter(artifact => artifact.kind === "model_response").length, 0);
    telemetry.close(); telemetry = await TelemetryStore.open(file);
    task = telemetry.listTasks().find(item => item.id === task.id)!;
    await assert.rejects(invokeDelegate(new RouterRuntime(testConfig(directory), provider, [], telemetry), task, "reviewer", "Stable instruction", []), /indeterminate completion.*Usage is unknown/);
    assert.equal(calls, 1);
    assert.equal(telemetry.listRunEvents(task.id).filter(event => event.type === "agent.delegation_staged").length, 0);
    telemetry.close();
  });

  it("isolates staged evidence across tasks, actual workspaces and changed effective policy", async () => {
    const directory = await mkdtemp(path.join(tmpdir(), "orchize-delegate-scope-"));
    const alternate = await mkdtemp(path.join(tmpdir(), "orchize-delegate-other-workspace-"));
    const telemetry = await TelemetryStore.open(path.join(directory, "telemetry.sqlite"));
    const requests: ProviderRequest[] = [];
    const provider: ModelProvider = { id: "mock", isAvailable: () => true, listModels: async () => [], complete: async request => { requests.push(request); return modelResponse(request.model, "PRIVATE_SCOPE_FINDING"); } };
    const original = modelInvocationTask("delegate-original", directory); original.turns = 1;
    await telemetry.saveTask(original);
    const runtime = new RouterRuntime(testConfig(directory), provider, [], telemetry);
    await invokeDelegate(runtime, original, "reviewer", "Review original scope", []);
    for (const [index, change] of [{ id: "other-task" }, { workspacePath: alternate }, { trustPreset: "supervised" as const }].entries()) {
      const task = { ...structuredClone(original), ...change, turns: index + 2 };
      await telemetry.saveTask(task);
      await invokeDelegate(runtime, task, "researcher", "Inspect only this scope", []);
      assert.equal(requests.at(-1)!.messages.length, 2);
      assert.doesNotMatch(JSON.stringify(requests.at(-1)!.messages), /PRIVATE_SCOPE_FINDING/);
    }
    assert.equal(requests.length, 4);
    telemetry.close();
  });

  it("scope changes cannot redispatch the same delegate turn after either completion or an interrupted response", async () => {
    for (const interrupted of [false, true]) {
      const directory = await mkdtemp(path.join(tmpdir(), "orchize-delegate-stable-identity-"));
      const alternate = await mkdtemp(path.join(tmpdir(), "orchize-delegate-new-workspace-"));
      const file = path.join(directory, "telemetry.sqlite");
      let telemetry = await TelemetryStore.open(file), calls = 0;
      const provider: ModelProvider = { id: "mock", isAvailable: () => true, listModels: async () => [], complete: async request => {
        calls++;
        if (interrupted) throw new Error("Interrupted after provider dispatch");
        return modelResponse(request.model, "existing delegate result");
      } };
      const original = modelInvocationTask(`delegate-stable-${interrupted}`, directory); original.turns = 1;
      await telemetry.saveTask(original);
      const first = invokeDelegate(new RouterRuntime(testConfig(directory), provider, [], telemetry), original, "reviewer", "Stable instruction", []);
      if (interrupted) await assert.rejects(first, /Interrupted after provider dispatch/); else await first;
      telemetry.close(); telemetry = await TelemetryStore.open(file);
      const recovered = new RouterRuntime(testConfig(directory), provider, [], telemetry);
      const changes: Array<(task: AgentTask) => void> = [
        task => { task.workspacePath = alternate; },
        task => { task.trustPreset = "supervised"; },
        task => { task.environmentKind = "snapshot"; task.environmentPath = alternate; },
        task => { task.routePlan!.models[0]!.provider = "local"; },
        task => { task.remoteNetworkApproved = true; }
      ];
      for (const change of changes) {
        const task = structuredClone(original); change(task);
        await assert.rejects(invokeDelegate(recovered, task, "reviewer", "Stable instruction", []), /different or unverifiable scope|delegation scope changed/);
        await assert.rejects(invokeDelegate(recovered, task, "reviewer", "Changed instruction as well", []), /different or unverifiable scope|delegation scope changed/);
        assert.equal(calls, 1);
      }
      telemetry.close();
    }
  });

  it("legacy delegate steps cannot be mistaken for a fresh invocation even at the current scope", async () => {
    for (const legacy of [true, false]) {
      const directory = await mkdtemp(path.join(tmpdir(), "orchize-delegate-legacy-"));
      const telemetry = await TelemetryStore.open(path.join(directory, "telemetry.sqlite"));
      const task = modelInvocationTask(`delegate-legacy-${legacy}`, directory); task.turns = 1;
      const scopeHash = createHash("sha256").update(JSON.stringify(delegateMailboxScope(task))).digest("hex");
      const key = `delegate:reviewer:1${legacy ? "" : `:${scopeHash}`}`;
      await telemetry.saveTask(task);
      await telemetry.saveStep({ id: "legacy-step", runId: task.id, sequence: 1, kind: "model", status: "running",
        title: "Legacy dispatch", idempotencyKey: `${task.id}:model:${key}`, metadata: { invocationPhase: "dispatched" } });
      let calls = 0;
      const provider: ModelProvider = { id: "mock", isAvailable: () => true, listModels: async () => [], complete: async () => { calls++; throw new Error("Must not dispatch"); } };
      await assert.rejects(invokeDelegate(new RouterRuntime(testConfig(directory), provider, [], telemetry), task, "reviewer", "New instruction", []),
        /legacy delegation receipt|lacks a complete durable request binding/);
      assert.equal(calls, 0);
      assert.equal(telemetry.listRunEvents(task.id).filter(event => event.type === "agent.delegation_handoff").length, 0);
      telemetry.close();
    }
  });

  it("a missing request stage cannot attach new evidence to a completed delegate receipt", async () => {
    const directory = await mkdtemp(path.join(tmpdir(), "orchize-delegate-missing-binding-"));
    const file = path.join(directory, "telemetry.sqlite");
    let telemetry = await TelemetryStore.open(file), calls = 0;
    const task = modelInvocationTask("delegate-missing-binding", directory); task.turns = 1;
    await telemetry.saveTask(task);
    const provider: ModelProvider = { id: "mock", isAvailable: () => true, listModels: async () => [], complete: async request => {
      calls++; return modelResponse(request.model, "original evidence answer");
    } };
    await invokeDelegate(new RouterRuntime(testConfig(directory), provider, [], telemetry), task, "reviewer", "Stable instruction", [{ label: "original", output: "original evidence" }]);
    telemetry.close();
    const mailboxDb = new DatabaseSync(path.join(directory, "task-mailbox.sqlite"));
    mailboxDb.exec("DELETE FROM task_mailbox_stages WHERE name='request:reviewer'");
    mailboxDb.close();
    telemetry = await TelemetryStore.open(file);
    await assert.rejects(invokeDelegate(new RouterRuntime(testConfig(directory), provider, [], telemetry), task, "reviewer", "Stable instruction", [{ label: "different", output: "changed evidence" }]),
      /lacks a complete durable request binding/);
    assert.equal(calls, 1);
    assert.equal(telemetry.listArtifacts(task.id).filter(artifact => artifact.label === "Bounded delegate request").length, 1);
    telemetry.close();
  });

  it("two runtime instances cannot dispatch the same delegate while its response is pending", async () => {
    const directory = await mkdtemp(path.join(tmpdir(), "orchize-delegate-concurrent-"));
    const telemetry = await TelemetryStore.open(path.join(directory, "telemetry.sqlite"));
    const task = modelInvocationTask("delegate-concurrent", directory); task.turns = 1;
    await telemetry.saveTask(task);
    let started!: () => void, release!: () => void, calls = 0;
    const dispatched = new Promise<void>(resolve => { started = resolve; });
    const pendingResponse = new Promise<void>(resolve => { release = resolve; });
    const provider: ModelProvider = { id: "mock", isAvailable: () => true, listModels: async () => [], complete: async request => {
      calls++; started(); await pendingResponse; return modelResponse(request.model, "one response");
    } };
    const winner = invokeDelegate(new RouterRuntime(testConfig(directory), provider, [], telemetry), task, "reviewer", "Concurrent instruction", []);
    await dispatched;
    try {
      await assert.rejects(invokeDelegate(new RouterRuntime(testConfig(directory), provider, [], telemetry), structuredClone(task), "reviewer", "Concurrent instruction", []), /indeterminate completion/);
      assert.equal(calls, 1);
      assert.equal(telemetry.listSteps(task.id).filter(step => step.kind === "model").length, 1);
    } finally { release(); await winner; telemetry.close(); }
  });

  it("fails closed for missing policy, arbitrary participant roles and policy changes during dispatch", async () => {
    const directory = await mkdtemp(path.join(tmpdir(), "orchize-delegate-denied-"));
    const telemetry = await TelemetryStore.open(path.join(directory, "telemetry.sqlite"));
    let calls = 0;
    const task = modelInvocationTask("delegate-denied", directory); task.turns = 1;
    const provider: ModelProvider = { id: "mock", isAvailable: () => true, listModels: async () => [], complete: async request => {
      calls++; task.trustPreset = "supervised"; return modelResponse(request.model, "must not stage after scope changed");
    } };
    await telemetry.saveTask(task);
    const runtime = new RouterRuntime(testConfig(directory), provider, [], telemetry);
    await assert.rejects(invokeDelegate(runtime, task, "native-chat-id" as "reviewer", "Review", []), /not an approved backend task role/);
    await assert.rejects(invokeDelegate(runtime, { ...task, outcomeId: "missing-outcome", workNodeId: "missing-node" }, "reviewer", "Review", []), /data policy is unavailable/);
    await assert.rejects(invokeDelegate(runtime, { ...task, workspacePath: undefined }, "reviewer", "Review", []), /established workspace scope/);
    assert.equal(calls, 0);
    await assert.rejects(invokeDelegate(runtime, task, "reviewer", "Review", []), /not explicitly authorized/);
    assert.equal(calls, 1);
    assert.equal(telemetry.listArtifacts(task.id).filter(artifact => artifact.kind === "model_response").length, 1);
    assert.equal(telemetry.listRunEvents(task.id).filter(event => event.type === "agent.delegation_staged").length, 0);
    telemetry.close();
  });

  it("refuses corrupted staged result sources before dispatching a later specialist", async () => {
    const directory = await mkdtemp(path.join(tmpdir(), "orchize-delegate-corrupt-"));
    const telemetry = await TelemetryStore.open(path.join(directory, "telemetry.sqlite"));
    let calls = 0;
    const provider: ModelProvider = { id: "mock", isAvailable: () => true, listModels: async () => [], complete: async request => { calls++; return modelResponse(request.model, "trusted original evidence"); } };
    const task = modelInvocationTask("delegate-corrupt", directory); task.turns = 1;
    await telemetry.saveTask(task);
    const runtime = new RouterRuntime(testConfig(directory), provider, [], telemetry);
    await invokeDelegate(runtime, task, "reviewer", "Review", []);
    const source = telemetry.listArtifacts(task.id).find(artifact => artifact.kind === "model_response")!;
    await telemetry.saveArtifact({ ...source, content: "replaced evidence" });
    task.turns = 2;
    await assert.rejects(invokeDelegate(runtime, task, "researcher", "Use the earlier evidence", []), /earlier delegate evidence source could not be verified/);
    assert.equal(calls, 1);
    telemetry.close();
  });

  it("completes exact Read Only workspace requests with durable evidence and zero model inference", async () => {
    const directory = await mkdtemp(path.join(tmpdir(), "orchize-deterministic-runtime-"));
    const literal = "  left|Right.*  ";
    await writeFile(path.join(directory, "sample.ts"), `const exact = '${literal}';\nleft\nRight.*\n`);
    const telemetry = await TelemetryStore.open(path.join(directory, "telemetry.sqlite"));
    let modelCalls = 0;
    const provider: ModelProvider = { id: "mock", isAvailable: () => true, listModels: async () => [], complete: async () => { modelCalls += 1; throw new Error("The deterministic path must not call a model."); } };
    const runtime = new RouterRuntime(testConfig(directory), provider, [], telemetry, undefined, () => ({}), () => []);
    const prompt = `Find exact literal ${JSON.stringify(literal)} in the workspace. Do not modify files. Do not use a model.`;
    const searched = await runtime.submitTask(prompt, { workspacePath: directory, trustPreset: "read_only", budget: { maxCostUsd: 0 } });
    await waitFor(() => ["completed", "failed", "paused", "waiting_for_approval"].includes(searched.status));
    assert.equal(searched.status, "completed", searched.error);
    assert.equal(searched.originalPrompt, prompt);
    assert.equal(modelCalls, 0);
    assert.equal(searched.turns, 0);
    assert.equal(searched.costUsd, 0);
    assert.equal(searched.inputTokens + searched.outputTokens, 0);
    assert.equal(searched.routePlan, undefined, "the deterministic branch must precede model route selection and approval");
    const details = runtime.getRunDetails(searched.id);
    assert.equal(details.run.admission?.policyModelCalls, 0);
    assert.equal(details.run.admission?.originalInputSha256, createHash("sha256").update(prompt).digest("hex"));
    assert.equal(details.evidence?.admission?.id, details.run.admission?.id);
    assert.ok(details.evidence?.decisionEventIds.includes(details.events.find(event => event.type === "execution.deterministic_selected")!.id));
    assert.deepEqual(telemetry.getRun(searched.id)?.admission, searched.admission);
    assert.equal(details.modelCharges.length, 0);
    assert.equal(telemetry.listApprovals(searched.id).length, 0);
    assert.equal(details.steps.filter((step) => step.kind === "model").length, 0);
    assert.equal(details.toolInvocations.length, 1);
    assert.equal(details.toolInvocations[0]!.tool, "search_workspace");
    assert.equal(details.toolInvocations[0]!.args.query, literal);
    assert.deepEqual(details.toolInvocations[0]!.result?.metadata?.query, { kind: "exact_literal", literal });
    assert.ok(details.artifacts.some((artifact) => artifact.kind === "tool_output" && artifact.content?.includes("sample.ts")));
    assert.ok(details.events.some((event) => event.type === "execution.deterministic_completed" && event.payload.modelCalls === 0));
    assert.equal(await readFile(path.join(directory, "sample.ts"), "utf8"), `const exact = '${literal}';\nleft\nRight.*\n`);
    const located = await runtime.submitTask('Locate file "sample.ts" in workspace. Do not modify files.', { workspacePath: directory, trustPreset: "read_only" });
    await waitFor(() => ["completed", "failed"].includes(located.status));
    assert.equal(located.status, "completed", located.error);
    assert.deepEqual(runtime.getRunDetails(located.id).toolInvocations[0]!.result?.metadata?.matches, [{ file: "sample.ts" }]);
    assert.equal(modelCalls, 0);
    telemetry.close();
  });

  it("falls through to normal routing for ambiguous or writable workspace requests", async () => {
    const directory = await mkdtemp(path.join(tmpdir(), "orchize-deterministic-fallback-"));
    const telemetry = await TelemetryStore.open(path.join(directory, "telemetry.sqlite"));
    const runtime = new RouterRuntime(testConfig(directory), new MockProvider(), [], telemetry, undefined, () => ({}), () => []);
    for (const [prompt, trustPreset] of [
      ['Find file "a.ts" in workspace and summarize its behavior.', "read_only"],
      ['Find file "a.ts" in workspace.', "supervised"],
      ['Find exact literal "a" in workspace. Delete matching files.', "read_only"]
    ] as const) {
      const task = await runtime.submitTask(prompt, { workspacePath: directory, trustPreset });
      await waitFor(() => ["paused", "failed", "awaiting_spec_confirmation"].includes(task.status));
      assert.ok(!runtime.getRunDetails(task.id).events.some((event) => event.type === "execution.deterministic_selected"), prompt);
      assert.equal(runtime.getRunDetails(task.id).toolInvocations.length, 0);
    }
    telemetry.close();
  });

  it("retains the existing read policy approval for sensitive deterministic queries", async () => {
    const directory = await mkdtemp(path.join(tmpdir(), "orchize-deterministic-policy-"));
    await writeFile(path.join(directory, "config.ts"), "const api_key_name = 'a field name';\n");
    const telemetry = await TelemetryStore.open(path.join(directory, "telemetry.sqlite"));
    let modelCalls = 0;
    const provider: ModelProvider = { id: "mock", isAvailable: () => true, listModels: async () => [], complete: async () => { modelCalls += 1; throw new Error("No model call is authorized here."); } };
    const runtime = new RouterRuntime(testConfig(directory), provider, [], telemetry);
    const task = await runtime.submitTask('Find exact literal "api_key_name" in workspace.', { workspacePath: directory, trustPreset: "read_only" });
    await waitFor(() => task.status === "waiting_for_approval");
    const approval = telemetry.listApprovals(task.id).find((item) => item.status === "pending")!;
    assert.equal(approval.toolRequest.tool, "search_workspace");
    assert.equal(approval.toolRequest.args.query, "api_key_name");
    assert.equal(runtime.getRunDetails(task.id).toolInvocations[0]!.status, "awaiting_approval");
    assert.equal(task.toolCalls, 0);
    assert.equal(modelCalls, 0);
    await runtime.decideApproval(approval.id, "rejected");
    await waitFor(() => task.status === "failed");
    assert.equal(task.toolCalls, 0);
    assert.equal(modelCalls, 0);
    assert.equal(runtime.getRunDetails(task.id).artifacts.filter((artifact) => artifact.kind === "tool_output").length, 0);
    telemetry.close();
  });

  it("does not replay an uncertain model dispatch after crash or an in-flight pause", async () => {
    const directory = await mkdtemp(path.join(tmpdir(), "orchize-model-recovery-"));
    const telemetry = await TelemetryStore.open(path.join(directory, "telemetry.sqlite"));
    const config = testConfig(directory);
    let calls = 0;
    const provider: ModelProvider = {
      id: "mock", isAvailable: () => true, listModels: async () => [],
      complete: async (request) => {
        calls += 1;
        if (!request.signal) return modelResponse(request.model, "Known response");
        return new Promise((_resolve, reject) => {
          request.signal!.addEventListener("abort", () => reject(new Error("Interrupted after provider dispatch")), { once: true });
        });
      }
    };
    const runtime = new RouterRuntime(config, provider, [], telemetry);
    const invoke = runtime as unknown as { completeModel(task: AgentTask, request: Omit<ProviderRequest, "model">, key: string): Promise<ProviderResponse> };
    const seeded = modelInvocationTask("crash-fixture", directory);
    await telemetry.saveTask(seeded);
    for (const phase of [undefined, "dispatched"]) {
      await telemetry.saveStep({ id: "uncertain-step", runId: seeded.id, sequence: 1, kind: "model", status: "running", title: "Model call", idempotencyKey: `${seeded.id}:model:call`, metadata: phase ? { invocationPhase: phase } : undefined });
      const reloaded = new RouterRuntime(config, provider, [], telemetry) as unknown as typeof invoke;
      await assert.rejects(reloaded.completeModel(seeded, { messages: [{ role: "user", content: "Keep the original request." }] }, "call"), /indeterminate completion.*Usage is unknown/);
      assert.equal(calls, 0);
    }
    await telemetry.saveStep({ id: "uncertain-step", runId: seeded.id, sequence: 1, kind: "model", status: "failed", title: "Pre-call failure", idempotencyKey: `${seeded.id}:model:call`, metadata: { invocationPhase: "prepared" } });
    await invoke.completeModel(seeded, { messages: [{ role: "user", content: "Known pre-call failures may retry." }] }, "call");
    assert.equal(calls, 1);
    assert.equal(telemetry.listSteps(seeded.id)[0]?.metadata?.invocationPhase, "response_received");

    approveAll(runtime);
    const prompt = "Give a concise read-only explanation.";
    const task = await runtime.submitTask(prompt, { trustPreset: "read_only", workspacePath: directory, forcedRoute: { kind: "model", id: "cheap" }, taskSpec: highRiskPlanningSpec(prompt) });
    await waitFor(() => calls === 2);
    await runtime.controlTask(task.id, "pause");
    await waitFor(() => telemetry.listSteps(task.id).some((step) => step.kind === "model" && step.status === "failed"));
    await runtime.controlTask(task.id, "resume");
    await waitFor(() => task.status === "failed");
    assert.match(task.error ?? "", /indeterminate completion.*Usage is unknown/);
    assert.equal(calls, 2, "resume must not submit a duplicate model request");
    assert.equal(telemetry.listSteps(task.id).find((step) => step.kind === "model")?.metadata?.usageStatus, "unknown_until_receipt");
    telemetry.close();
  });

  it("checks remaining input before dispatch and clamps output to the remaining accounted allowance", async () => {
    const directory = await mkdtemp(path.join(tmpdir(), "orchize-model-budget-"));
    const telemetry = await TelemetryStore.open(path.join(directory, "telemetry.sqlite"));
    const calls: ProviderRequest[] = [];
    const provider: ModelProvider = {
      id: "mock", isAvailable: () => true, listModels: async () => [],
      complete: async (request) => { calls.push(request); return { ...modelResponse(request.model, "ok"), usage: { inputTokens: 1, outputTokens: 2, totalCostUsd: 0 } }; }
    };
    const runtime = new RouterRuntime(testConfig(directory), provider, [], telemetry);
    const invoke = runtime as unknown as { completeModel(task: AgentTask, request: Omit<ProviderRequest, "model">, key: string): Promise<ProviderResponse> };
    const task = modelInvocationTask("budget-fixture", directory);
    task.budget.maxInputTokens = 1_100;
    task.budget.maxOutputTokens = 20;
    await telemetry.saveTask(task);
    await telemetry.recordModelCharge({ id: "prior-charge", runId: task.id, idempotencyKey: "prior", provider: "mock", model: "cheap", role: "primary", inputTokens: 200, outputTokens: 17, totalCostUsd: 0, createdAt: new Date().toISOString() });
    const protectedText = "A".repeat(1_000) + "DO_NOT_LOSE_THIS";
    const request = { messages: [{ role: "user" as const, content: protectedText }], maxTokens: 900 };
    await assert.rejects(invoke.completeModel(task, request, "call"), /remaining run input allowance/);
    assert.equal(calls.length, 0);
    assert.equal(request.messages[0]!.content, protectedText);
    assert.equal(telemetry.listSteps(task.id).length, 0, "pre-call validation must remain safely retryable");
    task.budget.maxInputTokens = 3_000;
    await invoke.completeModel(task, request, "call");
    assert.equal(calls[0]?.maxTokens, 3);
    const preflight = telemetry.listSteps(task.id)[0]?.metadata?.tokenPreflight as Record<string, unknown>;
    assert.equal(preflight.remainingOutputTokens, 3);
    assert.equal(preflight.cacheCreditApplied, false);
    assert.equal(preflight.providerAccountingMayDiffer, true);
    task.budget.maxOutputTokens = 19;
    await assert.rejects(invoke.completeModel(task, { messages: [{ role: "user", content: "next" }] }, "next"), /output-token allowance is exhausted/);
    assert.equal(calls.length, 1);
    telemetry.close();
  });

  it("executes one approved subscription task with evidence-driven model and effort changes", async () => {
    const directory = await mkdtemp(path.join(tmpdir(), "orchize-adaptive-"));
    await writeFile(path.join(directory, "a.ts"), "export const session = 'scoped';\n");
    await writeFile(path.join(directory, "b.ts"), "export const review = 'pending-only';\n");
    const telemetry = await TelemetryStore.open(path.join(directory, "telemetry.sqlite"));
    const calls: ProviderRequest[] = [];
    const descriptors = adaptiveSubscriptionDescriptors();
    const adapter: ModelProvider = {
      id: "codex", isAvailable: () => true, listModels: async () => descriptors,
      complete: async (request) => {
        calls.push(request);
        return {
          ...modelResponse(request.model, JSON.stringify(calls.length === 1
            ? { type: "tool", tool: "read_file", args: { path: "b.ts" }, rationale: "Check the pending review rule against session scope.", expectedEvidence: "Review lifecycle source" }
            : { type: "finish", summary: "a.ts defines a scoped session; b.ts restricts review to pending items. This source audit found these separate checks; no files were changed.", confidence: 0.9 })),
          raw: { providerResponse: { executionControls: { requestedModel: request.model, modelOverride: request.model,
            reasoningEffortOverride: request.executionSettings?.reasoningEffort, scope: "single_codex_exec", secret: "must-not-persist",
            bridgePromptSha256: calls.length === 1 ? "a".repeat(64) : "must-not-persist",
            responseSchemaSha256: "b".repeat(64), responseSchemaEnforcement: "codex_exec_output_schema" } },
            retentionCanary: { version: 1, mode: "observe", status: "absent", instructed: false, markerPresent: false, leadingMarkerPresent: false, stripped: false, qualityInference: "none", secret: "must-not-persist" } }
        };
      }
    };
    const registry = new ProviderRegistry([adapter]); await registry.refreshModels();
    const config = testConfig(directory);
    const runtime = new RouterRuntime(config, new RegistryProvider(registry, "codex"), [], telemetry, registry, () => ({}), () => ["codex"]);
    const prompt = "Audit how a.ts and b.ts jointly enforce session and pending-review rules. Cite both files; do not edit anything.";
    const task = await runtime.submitTask(prompt, {
      workspacePath: directory, trustPreset: "read_only", adaptiveRouting: "catalog_exploration",
      adaptiveRoutingPreferences: { routineModelId: "routine:reasoning-low", reviewModelId: "review:reasoning-high" },
      taskSpec: { ...highRiskPlanningSpec(prompt), domain: "software", taskType: "repo_qa", riskLevel: "medium", expectedRepositoryScope: "module", requiredCapabilities: ["tools", "structured_output"] }
    });
    await waitFor(() => telemetry.listApprovals(task.id).some((item) => item.status === "pending"));
    const routeApproval = telemetry.listApprovals(task.id).find((item) => item.status === "pending")!;
    assert.equal(calls.length, 0);
    assert.equal(routeApproval.toolRequest.args.adaptiveEnvelopeHash, task.adaptiveRouting?.envelope?.hash);
    assert.match(routeApproval.reason, /choose between the approved models/);
    assert.match(routeApproval.reason, /No extra API charges/);
    assert.doesNotMatch(routeApproval.reason, /scope hash|catalogue exploration|routine \(low effort\)/);
    assert.match(task.routePlan?.rationale ?? "", /^Adaptive catalogue exploration starts with codex:routine \(low effort\)\./);
    assert.match(task.routePlan?.rationale ?? "", /approval scope permits only codex:routine \(low effort\); codex:review \(high effort\)/);
    assert.doesNotMatch(task.routePlan?.rationale ?? "", /Capacity autopilot selected/);
    await runtime.decideApproval(routeApproval.id, "approved");
    await waitFor(() => ["completed", "failed"].includes(task.status));
    assert.equal(task.status, "completed", task.error);
    assert.deepEqual(calls.map((call) => [call.model, call.executionSettings?.reasoningEffort]), [["routine", "low"], ["review", "high"]]);
    const details = runtime.getRunDetails(task.id);
    const decisions = details.events.filter((event) => event.type === "execution.step_route_selected");
    assert.equal(decisions.length, 2);
    assert.equal((decisions[1]!.payload.decision as { trigger: string }).trigger, "cross_file_evidence_review");
    assert.match(task.routePlan?.rationale ?? "", /Trigger: cross_file_evidence_review\. Selected codex:review \(high effort\)\./);
    assert.match(task.routePlan?.rationale ?? "", /authorization: approved_exploration/);
    assert.doesNotMatch(task.routePlan?.rationale ?? "", /starts with|Capacity autopilot selected|Selected codex:routine/);
    assert.equal(task.adaptiveRouting?.lastDecision?.qualification, "approved_exploration");
    assert.equal(task.routePlan?.candidates.find((candidate) => candidate.id === task.adaptiveRouting?.lastDecision?.candidateId)?.eligible, false);
    assert.ok(details.steps.filter((step) => step.kind === "model").every((step) => /^[a-f0-9]{64}$/.test(String(step.metadata?.requestContextSha256))));
    const saved = details.artifacts.filter((artifact) => artifact.kind === "model_response");
    assert.equal(saved.length, 2);
    assert.equal(telemetry.listApprovals(task.id).length, 1, "Read-only model selection and sending task text use one combined review");
    assert.equal((saved[0]!.metadata?.executionControls as Record<string, unknown>).bridgePromptSha256, "a".repeat(64));
    assert.equal((saved[1]!.metadata?.executionControls as Record<string, unknown>).bridgePromptSha256, undefined);
    assert.equal((saved[1]!.metadata?.executionControls as Record<string, unknown>).responseSchemaSha256, "b".repeat(64));
    assert.equal((saved[1]!.metadata?.executionControls as Record<string, unknown>).responseSchemaEnforcement, "codex_exec_output_schema");
    assert.equal((saved[1]!.metadata?.executionControls as Record<string, unknown>).reasoningEffortOverride, "high");
    assert.equal((saved[1]!.metadata?.retentionCanary as Record<string, unknown>).qualityInference, "none");
    assert.ok(!JSON.stringify(saved).includes("must-not-persist"));
    const replay = runtime as unknown as { completeModel(task: AgentTask, request: Omit<ProviderRequest, "model">, key: string): Promise<ProviderResponse> };
    await replay.completeModel(task, { messages: [] }, "controller:turn:1");
    assert.equal(calls.length, 2, "durable model replay must not execute or select another route");
    assert.equal(telemetry.listRunEvents(task.id).filter((event) => event.type === "execution.step_route_selected").length, 2);
    telemetry.close();
  });

  it("keeps adaptive exploration off by default and rejects writable opt-in", async () => {
    const directory = await mkdtemp(path.join(tmpdir(), "orchize-adaptive-off-"));
    const telemetry = await TelemetryStore.open(path.join(directory, "telemetry.sqlite"));
    const config = testConfig(directory);
    const runtime = new RouterRuntime(config, new MockProvider(), [], telemetry, undefined, () => ({}), () => []);
    await assert.rejects(runtime.submitTask("Audit source.", { trustPreset: "supervised", adaptiveRouting: "catalog_exploration" }), /Read Only/);
    const task = await runtime.submitTask("Explain the source", { taskSpec: highRiskPlanningSpec("Explain the source") });
    await waitFor(() => ["paused", "failed"].includes(task.status));
    assert.equal(task.adaptiveRouting, undefined);
    telemetry.close();
  });

  it("preserves protected conversation and retrieval text before optimization, including durable reload", () => {
    const initial = "A".repeat(14_000) + "CRITICAL_MIDDLE_USER_CONSTRAINT" + "B".repeat(14_000);
    const retrieved = "[Orchize retrieved context ctx_abc from this run]\n" + "A".repeat(14_000) + "CRITICAL_RETRIEVED_MIDDLE" + "B".repeat(14_000);
    const messages = [
      { role: "system", content: "Rules.", idempotencyKey: "r:controller:system" },
      { role: "user", content: initial, idempotencyKey: "r:controller:user:initial" },
      { role: "user", content: "Keep the earlier follow-up constraint.", idempotencyKey: "r:controller:turn:1:observations" },
      { role: "tool", name: "retrieve_context", content: retrieved, idempotencyKey: "r:controller:turn:2:tool:t" }
    ].map((item, sequence) => ({ ...item, id: String(sequence), runId: "r", channel: "controller", sequence, createdAt: new Date().toISOString() })) as Parameters<typeof selectConversationWindow>[0];
    assert.deepEqual(selectConversationWindow(JSON.parse(JSON.stringify(messages)), 12_000), messages);
    assert.equal(formatToolConversationResult({ result: { requestId: "t", taskId: "r", ok: true, output: retrieved }, verificationObservations: [] }), retrieved);
  });

  it("preselects an explicitly named source file without leaking sensitive files", () => {
    const prompt = "Fix the add function in src/add.js with the smallest change.";
    const spec = {
      ...mediumCodeEditingSpec(prompt),
      riskLevel: "low",
      deliverables: ["A verified repair to src/add.js"]
    } satisfies TaskSpec;

    assert.deepEqual(
      selectInitialEvidenceFiles(
        spec,
        prompt,
        [
          "package.json",
          "src\\add.js",
          "src\\unrelated.js",
          ".env",
          "credentials.json"
        ].join("\n")
      ),
      ["src/add.js"]
    );
  });

  it("turns executable subscription advice into a guarded Codex route", () => {
    const localCandidate = {
      id: "local:qwen",
      strategy: "single_model",
      models: [{ id: "qwen", provider: "local", role: "primary" }],
      expectedSuccess: 0.64,
      qualityLowerBound: 0.58,
      expectedCostUsd: 0,
      expectedLatencyMs: 4_500,
      approvalBurden: 0.1,
      eligible: false,
      rejectionReasons: ["quality_unproven", "measurement_unproven"],
      utility: 1
    } satisfies RoutePlan["candidates"][number];
    const codexCandidate = {
      ...localCandidate,
      id: "codex:codex-subscription-auto",
      models: [
        {
          id: "codex-subscription-auto",
          provider: "codex",
          role: "primary"
        }
      ],
      expectedSuccess: 0.78,
      qualityLowerBound: 0.71,
      expectedCostUsd: 0.000001
    } satisfies RoutePlan["candidates"][number];
    const route = {
      maxBudgetUsd: 0.5,
      candidates: [localCandidate, codexCandidate]
    } as RoutePlan;
    const advice = {
      meaningfulTask: true,
      routeCanExecuteProgrammatically: true,
      humanInLoopRequired: true,
      sourceDetails: [{ provider: "openai" }],
      autopilot: {
        action: "run_official_integration",
        provider: "openai"
      }
    } as CapacityRouteAdvice;

    assert.equal(
      selectCapacityPreferredCandidate(route, advice, ["local", "codex"])
        ?.models[0]?.provider,
      "codex"
    );
    codexCandidate.rejectionReasons = ["privacy:codex-subscription-auto"];
    assert.equal(
      selectCapacityPreferredCandidate(route, advice, ["local", "codex"]),
      undefined
    );
  });

  it("pauses an unexecutable route with a recoverable provider action instead of failing", async () => {
    const directory = await mkdtemp(path.join(tmpdir(), "altcanvas-no-model-"));
    const telemetry = await TelemetryStore.open(
      path.join(directory, "telemetry.sqlite")
    );
    const config = testConfig(directory);
    const runtime = new RouterRuntime(
      config,
      new MockProvider(),
      defaultPanels(config),
      telemetry,
      undefined,
      () => ({}),
      () => []
    );

    const task = await runtime.submitTask(
      "Create a business case for vendor selection",
      { workspacePath: directory }
    );
    await waitFor(() => ["paused", "failed"].includes(task.status));

    assert.equal(task.status, "paused", task.error);
    assert.match(task.error ?? "", /No executable model is currently connected/);
    assert.match(task.currentStep ?? "", /connect a provider, then resume/i);
    assert.equal(
      runtime.getRunDetails(task.id).steps.filter((step) => step.kind === "model")
        .length,
      0
    );
  });

  it("preserves exact original prompt whitespace in memory, artifacts, and durable storage", async () => {
    const directory = await mkdtemp(path.join(tmpdir(), "altcanvas-original-prompt-"));
    const telemetry = await TelemetryStore.open(path.join(directory, "telemetry.sqlite"));
    const config = testConfig(directory);
    const runtime = new RouterRuntime(
      config, new MockProvider(), defaultPanels(config), telemetry,
      undefined, () => ({}), () => []
    );
    const prompt = "\r\n    Explain this indentation-sensitive Python fragment:\r\n\r\n    if ready:\r\n        process_item()\r\n\t\r\n";
    const task = await runtime.submitTask(prompt, {
      workspacePath: directory,
      taskSpec: highRiskPlanningSpec(prompt)
    });
    await waitFor(() => ["paused", "failed"].includes(task.status));

    assert.equal(task.status, "paused", task.error);
    assert.equal(task.prompt, prompt.trim());
    assert.equal(task.originalPrompt, prompt);
    const original = runtime.getRunDetails(task.id).artifacts.find(
      (artifact) => artifact.kind === "prompt" && artifact.label === "Original prompt"
    );
    assert.ok(original);
    assert.equal(original.content, prompt);
    assert.equal(original.metadata?.immutable, true);
    const saved = telemetry.listTasks().find((candidate) => candidate.id === task.id);
    assert.ok(saved);
    assert.equal(saved.originalPrompt, prompt);
    assert.equal(telemetry.listArtifacts(task.id).find(
      (artifact) => artifact.label === "Original prompt"
    )?.content, prompt);
    assert.equal(runtime.getRunDetails(task.id).steps.filter((step) => step.kind === "model").length, 0);
    telemetry.close();
  });

  it("preserves a forced subscription provider and effort when API models share the same ID", async () => {
    const directory = await mkdtemp(path.join(tmpdir(), "altcanvas-subscription-route-"));
    const telemetry = await TelemetryStore.open(path.join(directory, "telemetry.sqlite"));
    const config = testConfig(directory);
    const calls: Array<{ provider: string; request: ProviderRequest }> = [];
    const adapters = ["openai", "codex"].map((provider): ModelProvider => ({
      id: provider,
      isAvailable: () => true,
      listModels: async () => {
        const base: ModelDescriptor = {
          id: "shared-model", provider, displayName: "Shared model",
          supportedReasoningEfforts: ["high"],
          capabilities: { chat: true, tools: true, reasoning: true, vision: false,
            embeddings: false, fim: false, structuredOutput: true },
          contextWindow: 128_000, maxOutputTokens: 16_000, privacyClass: "confidential",
          pricing: { inputPerMillionUsd: 0, outputPerMillionUsd: 0 },
          health: { available: true, successRate: 1, p50LatencyMs: 1, p95LatencyMs: 1,
            consecutiveFailures: 0, checkedAt: new Date().toISOString() },
          enabled: true
        };
        return [base, { ...base, id: "shared-model:reasoning-high", baseModelId: "shared-model",
          executionSettings: { reasoningEffort: "high" } }];
      },
      complete: async (request) => {
        calls.push({ provider, request });
        assert.equal(provider, "codex", "must not fall back to the API provider sharing this model ID");
        return new FinishOnlyProvider().complete(request);
      }
    }));
    const registry = new ProviderRegistry(adapters);
    await registry.refreshModels();
    assert.equal(registry.descriptor("shared-model")?.provider, "openai");
    const runtime = new RouterRuntime(
      config, new RegistryProvider(registry, "openai"), [], telemetry,
      registry, () => ({}), () => ["openai", "codex"]
    );
    approveAll(runtime);
    const prompt = "Plan a concise explanation of model routing.";
    const task = await runtime.submitTask(prompt, {
      workspacePath: directory,
      forcedRoute: { kind: "model", id: "codex:shared-model:reasoning-high" },
      taskSpec: { ...highRiskPlanningSpec(prompt), riskLevel: "low", requiredCapabilities: ["reasoning"] }
    });
    await waitFor(() => ["completed", "failed"].includes(task.status));

    assert.equal(task.status, "completed", task.error);
    assert.equal(task.routePlan?.models[0]?.provider, "codex");
    assert.equal(task.routePlan?.models[0]?.id, "shared-model:reasoning-high");
    assert.equal(task.routePlan?.models[0]?.baseModelId, "shared-model");
    assert.deepEqual(task.routePlan?.models[0]?.executionSettings, { reasoningEffort: "high" });
    assert.equal(calls.length, 1);
    assert.equal(calls[0]!.request.model, "shared-model");
    assert.deepEqual(calls[0]!.request.executionSettings, { reasoningEffort: "high" });
    telemetry.close();
  });

  it("enforces the input budget on fresh-equivalent tokens while retaining raw cache telemetry", async () => {
    const directory = await mkdtemp(path.join(tmpdir(), "altcanvas-cached-budget-"));
    const telemetry = await TelemetryStore.open(
      path.join(directory, "telemetry.sqlite")
    );
    const config = testConfig(directory);
    const runtime = new RouterRuntime(
      config,
      new CachedHeavyFinishProvider(),
      defaultPanels(config),
      telemetry
    );

    const task = await runtime.submitTask(
      "Build a plan to improve the local telemetry summary",
      {
        workspacePath: directory,
        forcedRoute: { kind: "model", id: "cheap" },
        budget: { maxInputTokens: 100_000 }
      }
    );
    await waitFor(() => ["completed", "failed"].includes(task.status));

    assert.equal(task.status, "completed", task.error);
    assert.equal(task.routePlan?.measurement?.status, "unmeasured");
    assert.equal(task.routePlan?.measurement?.overriddenByUser, true);
    assert.equal(task.inputTokens, 300_000);
    assert.equal(task.cachedInputTokens, 280_000);
    assert.equal(task.uncachedInputTokens, 20_000);
    assert.equal(task.budgetedInputTokens, 48_000);
  });

  it("executes every member of an explicitly forced disabled benchmark panel", async () => {
    const directory = await mkdtemp(path.join(tmpdir(), "altcanvas-forced-panel-"));
    const telemetry = await TelemetryStore.open(
      path.join(directory, "telemetry.sqlite")
    );
    const config = testConfig(directory);
    const provider = new ForcedPanelProbeProvider();
    const panel: FusionPanel = {
      id: "generated-disabled-panel",
      name: "Generated disabled panel",
      models: ["model-a", "model-b"],
      judgeModel: "judge",
      synthesisModel: "model-a",
      maxBudgetUsd: 0.2,
      allowedTaskTypes: ["planning"],
      enabled: false,
      origin: "generated_benchmark"
    };
    const runtime = new RouterRuntime(
      config,
      provider,
      [panel],
      telemetry
    );
    approveAll(runtime);
    const prompt = "Build a concise implementation plan for a measured local feature.";

    const task = await runtime.submitTask(prompt, {
      workspacePath: directory,
      forcedRoute: { kind: "panel", id: panel.id },
      taskSpec: highRiskPlanningSpec(prompt)
    });
    await waitFor(() => ["completed", "failed"].includes(task.status));

    assert.equal(task.status, "completed", task.error);
    assert.deepEqual(provider.models, ["model-a", "model-b", "judge"]);
    assert.deepEqual(
      runtime.getRunDetails(task.id).modelCharges.map((charge) => ({
        model: charge.model,
        role: charge.role
      })).sort((a, b) => a.model.localeCompare(b.model)),
      [
        { model: "model-a", role: "advisor" },
        { model: "model-b", role: "advisor" },
        { model: "judge", role: "judge" }
      ].sort((a, b) => a.model.localeCompare(b.model))
    );
    telemetry.close();
  });

  it("repairs one malformed local tool-call generation without failing the run", async () => {
    const directory = await mkdtemp(
      path.join(tmpdir(), "altcanvas-model-response-repair-")
    );
    await writePassingNodeFixture(directory);
    const telemetry = await TelemetryStore.open(
      path.join(directory, "telemetry.sqlite")
    );
    const config = testConfig(directory);
    const provider = new MalformedToolRetryProvider();
    const runtime = new RouterRuntime(
      config,
      provider,
      defaultPanels(config),
      telemetry
    );
    approveAll(runtime);

    const task = await runtime.submitTask(
      "Fix the failing test and create the requested response-repair proof file.",
      {
        workspacePath: directory,
        hostExecutionPolicy: "supervised_local",
        forcedRoute: { kind: "model", id: "cheap" }
      }
    );
    await waitFor(() => ["completed", "failed"].includes(task.status));

    assert.equal(task.status, "completed", task.error);
    assert.equal(provider.calls, 3);
    assert.equal(provider.sawRecoveryInstruction, true);
    assert.equal(
      await readFile(path.join(directory, "response-repair-proof.txt"), "utf8"),
      "recovered local tool generation\n"
    );
    const events = runtime.getRunDetails(task.id).events;
    assert.ok(
      events.some((event) => event.type === "model.response_repair_retry")
    );
    assert.ok(
      events.some((event) => event.type === "model.response_repair_succeeded")
    );
    assert.equal(
      events.some((event) => event.type === "route.provider_fallback"),
      false
    );
  });

  it("rejects an unsafe mixed tool batch and lets the model recover on the next turn", async () => {
    const directory = await mkdtemp(
      path.join(tmpdir(), "altcanvas-tool-batch-recovery-")
    );
    await writePassingNodeFixture(directory);
    const telemetry = await TelemetryStore.open(
      path.join(directory, "telemetry.sqlite")
    );
    const config = testConfig(directory);
    const provider = new MixedSensitiveBatchProvider();
    const runtime = new RouterRuntime(
      config,
      provider,
      defaultPanels(config),
      telemetry
    );
    approveAll(runtime);

    const task = await runtime.submitTask(
      "Fix the failing test and create the requested safe-batch proof file.",
      {
        workspacePath: directory,
        hostExecutionPolicy: "supervised_local",
        forcedRoute: { kind: "model", id: "cheap" }
      }
    );
    await waitFor(() => ["completed", "failed"].includes(task.status));

    assert.equal(task.status, "completed", task.error);
    assert.equal(provider.sawPolicyToolResults, true);
    assert.equal(
      await readFile(path.join(directory, "safe-batch-proof.txt"), "utf8"),
      "recovered after policy rejection\n"
    );
    const events = runtime.getRunDetails(task.id).events;
    assert.ok(events.some((event) => event.type === "tool_batch.rejected"));
    assert.equal(
      events.some(
        (event) =>
          event.type === "tool.completed" && event.payload.tool === "web_fetch"
      ),
      false
    );
  });

  it("returns a sensitive read-batch queue rejection to the model instead of failing", async () => {
    const directory = await mkdtemp(
      path.join(tmpdir(), "altcanvas-sensitive-read-batch-")
    );
    await writePassingNodeFixture(directory);
    const telemetry = await TelemetryStore.open(
      path.join(directory, "telemetry.sqlite")
    );
    const config = testConfig(directory);
    const provider = new SensitiveReadBatchProvider();
    const runtime = new RouterRuntime(
      config,
      provider,
      defaultPanels(config),
      telemetry
    );
    approveAll(runtime);

    const task = await runtime.submitTask(
      "Inspect API-key references safely, then create sensitive-batch-proof.txt.",
      {
        workspacePath: directory,
        hostExecutionPolicy: "supervised_local",
        forcedRoute: { kind: "model", id: "cheap" }
      }
    );
    await waitFor(() => ["completed", "failed"].includes(task.status));

    assert.equal(task.status, "completed", task.error);
    assert.equal(provider.sawPolicyRejection, true);
    assert.equal(
      await readFile(path.join(directory, "sensitive-batch-proof.txt"), "utf8"),
      "recovered from sensitive read batch\n"
    );
  });

  it("returns a rejected write to the model for revision without killing the run", async () => {
    const directory = await mkdtemp(
      path.join(tmpdir(), "altcanvas-approval-revision-")
    );
    await writePassingNodeFixture(directory);
    const telemetry = await TelemetryStore.open(
      path.join(directory, "telemetry.sqlite")
    );
    const config = testConfig(directory);
    const provider = new ApprovalRevisionProvider();
    const runtime = new RouterRuntime(
      config,
      provider,
      defaultPanels(config),
      telemetry
    );
    let rejectedFirstWrite = false;
    const decided = new Set<string>();
    runtime.on("snapshot", (snapshot) => {
      for (const approval of snapshot.approvals) {
        if (approval.status !== "pending" || decided.has(approval.id)) continue;
        decided.add(approval.id);
        const isFirstWrite =
          approval.toolRequest?.tool === "write_file" && !rejectedFirstWrite;
        if (isFirstWrite) {
          rejectedFirstWrite = true;
        }
        const decision = isFirstWrite ? "rejected" : "approved";
        queueMicrotask(() => {
          void runtime.decideApproval(
            approval.id,
            decision,
            "once",
            decision === "rejected"
              ? "Use exact approved content instead of the draft."
              : undefined
          );
        });
      }
    });

    const task = await runtime.submitTask(
      "Create revision-proof.txt with the exact approved content and verify tests.",
      {
        workspacePath: directory,
        hostExecutionPolicy: "supervised_local",
        forcedRoute: { kind: "model", id: "cheap" }
      }
    );
    await waitFor(() => ["completed", "failed"].includes(task.status));

    assert.equal(task.status, "completed", task.error);
    assert.equal(provider.sawUserRejection, true);
    assert.equal(
      await readFile(path.join(directory, "revision-proof.txt"), "utf8"),
      "approved revision\n"
    );
    const runApprovals = runtime
      .getSnapshot()
      .approvals.filter((approval) => approval.runId === task.id);
    const writeApprovals = runApprovals.filter(
      (approval) => approval.toolRequest?.tool === "write_file"
    );
    assert.equal(
      writeApprovals.filter((approval) => approval.status === "rejected").length,
      1
    );
    assert.equal(
      writeApprovals.filter((approval) => approval.status === "approved").length,
      1
    );
    const events = runtime.getRunDetails(task.id).events;
    assert.ok(
      events.some((event) => event.type === "approval.revision_requested")
    );
    assert.ok(
      events.some((event) => event.type === "tool_batch.revision_requested")
    );
  });

  it("returns a recoverable tool error to the model so it can retry", async () => {
    const directory = await mkdtemp(
      path.join(tmpdir(), "altcanvas-tool-error-retry-")
    );
    await writePassingNodeFixture(directory);
    const telemetry = await TelemetryStore.open(
      path.join(directory, "telemetry.sqlite")
    );
    const config = testConfig(directory);
    const provider = new RecoverableToolFailureProvider();
    const runtime = new RouterRuntime(
      config,
      provider,
      defaultPanels(config),
      telemetry
    );
    approveAll(runtime);

    const task = await runtime.submitTask(
      "Create tool-retry-proof.txt after recovering from the inspection error.",
      {
        workspacePath: directory,
        forcedRoute: { kind: "model", id: "cheap" }
      }
    );
    await waitFor(() => ["completed", "failed"].includes(task.status));

    assert.equal(task.status, "completed", task.error);
    assert.equal(provider.sawToolError, true);
    assert.equal(
      await readFile(path.join(directory, "tool-retry-proof.txt"), "utf8"),
      "recovered after tool error\n"
    );
    assert.ok(
      runtime
        .getRunDetails(task.id)
        .events.some((event) => event.type === "tool_batch.retry_requested")
    );
  });

  it("runs tests, requests diff approval, applies it, and verifies tests", async () => {
    const directory = await mkdtemp(path.join(tmpdir(), "altcanvas-runtime-"));
    await writeFailingNodeFixture(directory);
    const telemetry = await TelemetryStore.open(
      path.join(directory, "telemetry.sqlite")
    );
    const config: RouterConfig = {
      host: "127.0.0.1",
      port: 43110,
      mobileToken: "test",
      defaultProvider: "mock",
      dataDir: directory,
      mobileRoot: directory,
      runtimeDir: directory,
      maxTaskBudgetUsd: 0.5,
      spendLimits: { dailyUsd: 5, monthlyUsd: 100 },
      models: {
        cheap: "cheap",
        mid: "mid",
        frontier: "frontier",
        judge: "judge"
      }
    };
    const runtime = new RouterRuntime(
      config,
      new MockProvider(),
      defaultPanels(config),
      telemetry
    );

    const decided = new Set<string>();
    runtime.on("snapshot", (snapshot) => {
      for (const approval of snapshot.approvals) {
        if (approval.status === "pending" && !decided.has(approval.id)) {
          decided.add(approval.id);
          queueMicrotask(() => {
            void runtime.decideApproval(approval.id, "approved");
          });
        }
      }
    });

    const task = await runtime.submitTask(
      `fix the failing test
ALTCANVAS_MOCK_RESPONSE_START
diff --git a/value.js b/value.js
index 56a6051..d8263ee 100644
--- a/value.js
+++ b/value.js
@@ -1 +1 @@
-export const value = 1;
+export const value = 2;
ALTCANVAS_MOCK_RESPONSE_END`,
      {
        workspacePath: directory,
        hostExecutionPolicy: "supervised_local"
      }
    );

    await waitFor(() => ["completed", "failed"].includes(task.status));
    assert.equal(task.status, "completed", task.error);
    const details = runtime.getRunDetails(task.id);
    const tools = details.events
      .filter((event) => event.type === "tool.completed")
      .map((event) => event.payload.tool);
    assert.deepEqual(tools, [
      "diagnostics",
      "list_files",
      "read_file",
      "git_status",
      "run_tests",
      "apply_diff",
      "run_tests"
    ]);
    assert.match(await readFile(path.join(directory, "value.js"), "utf8"), /value = 2/);
    assert.equal(
      runtime.getSnapshot().approvals[0]?.status,
      "approved"
    );
  });

  it("streams human-review and write approvals in order for an automatic local-model run", async () => {
    const directory = await mkdtemp(
      path.join(tmpdir(), "altcanvas-local-approval-stream-")
    );
    await writePassingNodeFixture(directory);
    const telemetry = await TelemetryStore.open(
      path.join(directory, "telemetry.sqlite")
    );
    const config = testConfig(directory);
    config.spendLimits = { dailyUsd: 0, monthlyUsd: 0 };
    const provider = new LocalApprovalStreamProvider();
    const registry = new ProviderRegistry([provider]);
    await registry.refreshModels();
    const runtime = new RouterRuntime(
      config,
      provider,
      defaultPanels(config),
      telemetry,
      registry,
      () => ({}),
      () => ["local"]
    );

    const prompt =
      "Implement a repository change by creating approval-proof.txt with the words model executed, then verify the tests.";
    const task = await runtime.submitTask(prompt, {
      workspacePath: directory,
      trustPreset: "supervised",
      taskSpec: mediumCodeEditingSpec(prompt)
    });
    assert.equal(task.budget.maxCostUsd, 0);
    await waitFor(() =>
      runtime
        .getSnapshot()
        .approvals.some(
          (approval) =>
            approval.runId === task.id &&
            approval.status === "pending" &&
            approval.toolRequest.idempotencyKey === `${task.id}:route:human-review`
        )
    );

    assert.equal(task.status, "waiting_for_approval");
    assert.equal(provider.calls, 0);
    assert.equal(task.routePlan?.strategy, "human_review");
    assert.equal(task.routePlan?.models[0]?.provider, "local");
    assert.ok(
      (task.routePlan?.expectedQualityLowerBound ?? 1) <
        (task.routePlan?.confidenceTarget ?? 0)
    );
    const routeApproval = runtime
      .getSnapshot()
      .approvals.find(
        (approval) =>
          approval.runId === task.id &&
          approval.status === "pending" &&
          approval.toolRequest.idempotencyKey === `${task.id}:route:human-review`
      );
    assert.ok(routeApproval);
    await runtime.decideApproval(routeApproval.id, "approved");

    await waitFor(() =>
      runtime
        .getSnapshot()
        .approvals.some(
          (approval) =>
            approval.runId === task.id &&
            approval.status === "pending" &&
            approval.toolRequest.tool === "run_tests"
        )
    );
    const preflightApproval = runtime
      .getSnapshot()
      .approvals.find(
        (approval) =>
          approval.runId === task.id &&
          approval.status === "pending" &&
          approval.toolRequest.tool === "run_tests"
      );
    assert.ok(preflightApproval);
    assert.deepEqual(preflightApproval.scopeOptions, ["once"]);
    await runtime.decideApproval(preflightApproval.id, "approved", "once");

    await waitFor(() =>
      runtime
        .getSnapshot()
        .approvals.some(
          (approval) =>
            approval.runId === task.id &&
            approval.status === "pending" &&
            approval.toolRequest.tool === "write_file"
        )
    );
    assert.equal(provider.calls, 1);
    const writeApproval = runtime
      .getSnapshot()
      .approvals.find(
        (approval) =>
          approval.runId === task.id &&
          approval.status === "pending" &&
          approval.toolRequest.tool === "write_file"
      );
    assert.ok(writeApproval);
    assert.match(
      JSON.stringify(writeApproval.toolRequest.args),
      /approval-proof\.txt/
    );
    await runtime.decideApproval(writeApproval.id, "approved");

    await waitFor(() =>
      runtime
        .getSnapshot()
        .approvals.some(
          (approval) =>
            approval.runId === task.id &&
            approval.status === "pending" &&
            approval.toolRequest.tool === "run_tests" &&
            approval.id !== preflightApproval.id
        )
    );
    const testApproval = runtime
      .getSnapshot()
      .approvals.find(
        (approval) =>
          approval.runId === task.id &&
          approval.status === "pending" &&
          approval.toolRequest.tool === "run_tests" &&
          approval.id !== preflightApproval.id
      );
    assert.ok(testApproval);
    assert.deepEqual(testApproval.scopeOptions, ["once"]);
    await runtime.decideApproval(testApproval.id, "approved", "once");

    await waitFor(() => ["completed", "failed"].includes(task.status));
    assert.equal(task.status, "completed", task.error);
    assert.equal(provider.calls, 2);
    assert.equal(
      await readFile(path.join(directory, "approval-proof.txt"), "utf8"),
      "model executed\n"
    );
    const approvals = runtime
      .getSnapshot()
      .approvals.filter((approval) => approval.runId === task.id);
    assert.equal(approvals.length, 4);
    assert.ok(approvals.every((approval) => approval.status === "approved"));
  });

  it("keeps an exhausted spend envelope hard for non-local routes", async () => {
    const directory = await mkdtemp(
      path.join(tmpdir(), "altcanvas-exhausted-paid-route-")
    );
    const telemetry = await TelemetryStore.open(
      path.join(directory, "telemetry.sqlite")
    );
    const config = testConfig(directory);
    config.spendLimits = { dailyUsd: 0, monthlyUsd: 0 };
    const runtime = new RouterRuntime(
      config,
      new FinishOnlyProvider(),
      defaultPanels(config),
      telemetry
    );
    const prompt = "Create a concise operational plan.";

    const task = await runtime.submitTask(prompt, {
      workspacePath: directory,
      forcedRoute: {
        kind: "model",
        id: "gpt-5-mini",
        provider: "openai"
      },
      taskSpec: highRiskPlanningSpec(prompt)
    });
    await waitFor(() => ["completed", "failed"].includes(task.status));

    assert.equal(task.status, "failed");
    assert.match(task.error ?? "", /spend envelope is exhausted/i);
    assert.equal(
      runtime
        .getRunDetails(task.id)
        .steps.filter((step) => step.kind === "model").length,
      0
    );
  });

  it("executes schema-validated native model tool calls and persists model steps", async () => {
    const directory = await mkdtemp(path.join(tmpdir(), "altcanvas-native-tool-"));
    await writeFailingNodeFixture(directory);
    const telemetry = await TelemetryStore.open(
      path.join(directory, "telemetry.sqlite")
    );
    const config = testConfig(directory);
    const runtime = new RouterRuntime(
      config,
      new NativeToolProvider(),
      defaultPanels(config),
      telemetry
    );

    const decided = new Set<string>();
    runtime.on("snapshot", (snapshot) => {
      for (const approval of snapshot.approvals) {
        if (approval.status === "pending" && !decided.has(approval.id)) {
          decided.add(approval.id);
          queueMicrotask(() => {
            void runtime.decideApproval(approval.id, "approved");
          });
        }
      }
    });

    const task = await runtime.submitTask("fix the failing test", {
      workspacePath: directory,
      hostExecutionPolicy: "supervised_local",
      forcedRoute: { kind: "model", id: "cheap" }
    });
    await waitFor(() => ["completed", "failed"].includes(task.status));

    assert.equal(task.status, "completed", task.error);
    const details = runtime.getRunDetails(task.id);
    const tools = details.events
      .filter((event) => event.type === "tool.completed")
      .map((event) => event.payload.tool);
    // Initial evidence may include a task-relevant source read. The native
    // mutation must still be followed by verification, without extra tests.
    assert.deepEqual(tools.slice(-2), ["apply_diff", "run_tests"]);
    assert.equal(tools.filter(tool => tool === "run_tests").length, 2);
    assert.ok(tools.every(tool => ["diagnostics", "list_files", "read_file", "git_status", "run_tests", "apply_diff"].includes(String(tool))));
    assert.equal(
      details.steps.filter((step) => step.kind === "model").length,
      2
    );
    assert.ok(
      details.events.some((event) => event.type === "model.tool_call.completed")
    );
    assert.ok(
      details.messages.some(
        (message) =>
          message.role === "assistant" &&
          message.toolCalls?.[0]?.name === "apply_diff"
      )
    );
    assert.ok(
      details.messages.some(
        (message) =>
          message.role === "tool" &&
          message.toolCallId === "native-patch-1" &&
          message.content.includes("1 test passed")
      )
    );
  });

  it("queues a native host-tool batch without reusing exact one-time approvals", async () => {
    const directory = await mkdtemp(path.join(tmpdir(), "orchize-tool-batch-"));
    const telemetry = await TelemetryStore.open(
      path.join(directory, "telemetry.sqlite")
    );
    const config = testConfig(directory);
    const runtime = new RouterRuntime(
      config,
      new BatchedProcessProvider(),
      defaultPanels(config),
      telemetry
    );
    const prompt = "Inspect two bounded process results and summarize them.";
    const task = await runtime.submitTask(prompt, {
      workspacePath: directory,
      trustPreset: "supervised",
      forcedRoute: { kind: "model", id: "cheap" },
      taskSpec: highRiskPlanningSpec(prompt)
    });

    await waitFor(
      () =>
        runtime
          .getSnapshot()
          .approvals.filter(
            (approval) =>
              approval.runId === task.id &&
              approval.status === "pending" &&
              approval.batchId
          ).length === 2 || ["completed", "failed", "cancelled"].includes(task.status)
    );
    const pending = runtime
      .getSnapshot()
      .approvals.filter(
        (approval) =>
          approval.runId === task.id &&
          approval.status === "pending" &&
          approval.batchId
      );
    assert.equal(
      pending.length,
      2,
      JSON.stringify({
        status: task.status,
        error: task.error,
        approvals: runtime
          .getSnapshot()
          .approvals.filter((approval) => approval.runId === task.id),
        batch: task.pendingToolBatch
      })
    );
    assert.deepEqual(
      pending.map((approval) => approval.batchIndex),
      [0, 1]
    );
    assert.deepEqual(pending[0]?.scopeOptions, ["once"]);
    assert.deepEqual(pending[1]?.scopeOptions, ["once"]);
    assert.equal(task.pendingToolBatch?.actions.length, 2);

    await runtime.decideApproval(pending[0]!.id, "approved", "once");
    await runtime.decideApproval(pending[1]!.id, "approved", "once");
    await waitFor(() => ["completed", "failed"].includes(task.status));

    assert.equal(task.status, "completed", task.error);
    const approvals = runtime
      .getSnapshot()
      .approvals.filter(
        (approval) => approval.runId === task.id && approval.batchId
      );
    assert.equal(approvals.filter((approval) => approval.status === "approved").length, 2);
    assert.ok(approvals.every((approval) => approval.selectedScope === "once"));
    assert.equal(
      runtime
        .getRunDetails(task.id)
        .toolInvocations.filter((invocation) => invocation.tool === "execute_process")
        .filter((invocation) => invocation.status === "completed").length,
      2
    );
  });

  it("prequeues independent workspace writes as one visible approval batch", async () => {
    const directory = await mkdtemp(path.join(tmpdir(), "orchize-write-batch-"));
    await writePassingNodeFixture(directory);
    const telemetry = await TelemetryStore.open(
      path.join(directory, "telemetry.sqlite")
    );
    const config = testConfig(directory);
    const runtime = new RouterRuntime(
      config,
      new BatchedWriteProvider(),
      defaultPanels(config),
      telemetry
    );
    approveNonBatch(runtime);
    const prompt = "Create two small proof files and verify the repository.";
    const task = await runtime.submitTask(prompt, {
      workspacePath: directory,
      trustPreset: "supervised",
      hostExecutionPolicy: "supervised_local",
      forcedRoute: { kind: "model", id: "cheap" },
      taskSpec: mediumCodeEditingSpec(prompt)
    });

    await waitFor(
      () =>
        runtime
          .getSnapshot()
          .approvals.filter(
            (approval) =>
              approval.runId === task.id &&
              approval.status === "pending" &&
              approval.batchId
          ).length === 2 || ["completed", "failed", "cancelled"].includes(task.status)
    );
    const pending = runtime
      .getSnapshot()
      .approvals.filter(
        (approval) =>
          approval.runId === task.id &&
          approval.status === "pending" &&
          approval.batchId
      );
    assert.equal(pending.length, 2, task.error);
    assert.equal(pending[0]?.batchId, pending[1]?.batchId);
    assert.deepEqual(
      pending.map((approval) => approval.batchIndex),
      [0, 1]
    );
    await assert.rejects(readFile(path.join(directory, "batch-a.txt"), "utf8"));
    await assert.rejects(readFile(path.join(directory, "batch-b.txt"), "utf8"));

    // Decisions may arrive from phone and desktop in either order. Execution
    // remains ordered and starts only after the corresponding exact approval.
    await runtime.decideApproval(pending[1]!.id, "approved", "once");
    await runtime.decideApproval(pending[0]!.id, "approved", "once");
    await waitFor(() => ["completed", "failed"].includes(task.status));

    assert.equal(task.status, "completed", task.error);
    assert.equal(await readFile(path.join(directory, "batch-a.txt"), "utf8"), "A\n");
    assert.equal(await readFile(path.join(directory, "batch-b.txt"), "utf8"), "B\n");
    const events = runtime.getRunDetails(task.id).events;
    assert.ok(
      events.some(
        (event) =>
          event.type === "approval.batch_queued" && event.payload.count === 2
      )
    );
    assert.ok(events.some((event) => event.type === "tool_batch.completed"));
  });

  it("verifies a write batch once and reuses fresh verification instead of rerunning it", async () => {
    const directory = await mkdtemp(
      path.join(tmpdir(), "orchize-write-batch-verification-")
    );
    await writePassingNodeFixture(directory);
    const telemetry = await TelemetryStore.open(
      path.join(directory, "telemetry.sqlite")
    );
    const config = testConfig(directory);
    const provider = new DuplicateVerificationProvider();
    const runtime = new RouterRuntime(
      config,
      provider,
      defaultPanels(config),
      telemetry
    );
    approveNonBatch(runtime);
    const prompt = "Create two proof files, verify once, and finish.";
    const task = await runtime.submitTask(prompt, {
      workspacePath: directory,
      trustPreset: "supervised",
      hostExecutionPolicy: "supervised_local",
      forcedRoute: { kind: "model", id: "cheap" },
      taskSpec: mediumCodeEditingSpec(prompt)
    });

    await waitFor(
      () =>
        runtime
          .getSnapshot()
          .approvals.filter(
            (approval) =>
              approval.runId === task.id &&
              approval.status === "pending" &&
              approval.batchId
          ).length === 2 || ["completed", "failed"].includes(task.status)
    );
    const pending = runtime
      .getSnapshot()
      .approvals.filter(
        (approval) =>
          approval.runId === task.id &&
          approval.status === "pending" &&
          approval.batchId
      );
    assert.equal(pending.length, 2, task.error);
    await runtime.decideApproval(pending[0]!.id, "approved", "once");
    await runtime.decideApproval(pending[1]!.id, "approved", "once");
    await waitFor(() => ["completed", "failed"].includes(task.status));

    assert.equal(task.status, "completed", task.error);
    assert.equal(provider.calls, 3);
    assert.equal(await readFile(path.join(directory, "reuse-a.txt"), "utf8"), "A\n");
    assert.equal(await readFile(path.join(directory, "reuse-b.txt"), "utf8"), "B\n");
    const details = runtime.getRunDetails(task.id);
    assert.equal(
      details.toolInvocations.filter(
        (invocation) =>
          invocation.tool === "run_tests" && invocation.status === "completed"
      ).length,
      2,
      "Only the preflight and one post-batch verification should execute."
    );
    assert.ok(
      details.events.some(
        (event) =>
          event.type === "verification.tool_call_reused" &&
          event.payload.executed === false
      )
    );
    assert.ok(
      details.events.some(
        (event) =>
          event.type === "execution.synthesis_forced" &&
          event.payload.reason === "verified_completion_required"
      )
    );
  });

  it("never falls back to host execution for an outcome-linked autonomous task", async () => {
    const directory = await mkdtemp(path.join(tmpdir(), "orchize-outcome-host-deny-"));
    const telemetry = await TelemetryStore.open(
      path.join(directory, "telemetry.sqlite")
    );
    const config = testConfig(directory);
    const runtime = new RouterRuntime(
      config,
      new BatchedProcessProvider(),
      defaultPanels(config),
      telemetry
    );
    const prompt = "Inspect two bounded process results and summarize them.";
    const task = await runtime.submitTask(prompt, {
      outcomeId: "outcome-host-deny",
      workNodeId: "generated-program-node",
      workspacePath: directory,
      trustPreset: "supervised",
      forcedRoute: { kind: "model", id: "cheap" },
      taskSpec: highRiskPlanningSpec(prompt)
    });

    await waitFor(() => ["completed", "failed", "cancelled"].includes(task.status));
    const details = runtime.getRunDetails(task.id);
    assert.ok(
      details.messages.some((message) =>
        /sealed runner|host execution has no fallback/i.test(message.content)
      ),
      "The controller should return the fail-closed policy rejection to the model."
    );
    assert.equal(
      runtime.getSnapshot().approvals.some((approval) => approval.runId === task.id),
      false
    );
    assert.equal(
      details.toolInvocations.some((invocation) =>
        invocation.tool === "execute_process" && invocation.status === "completed"
      ),
      false
    );
  });

  it("runs exact-approved host tests for a user-supervised local outcome", async () => {
    const directory = await mkdtemp(path.join(tmpdir(), "orchize-guided-host-"));
    await writePassingNodeFixture(directory);
    const telemetry = await TelemetryStore.open(
      path.join(directory, "telemetry.sqlite")
    );
    const config = testConfig(directory);
    config.spendLimits = { dailyUsd: 0, monthlyUsd: 0 };
    const provider = new LocalApprovalStreamProvider();
    const registry = new ProviderRegistry([provider]);
    await registry.refreshModels();
    const runtime = new RouterRuntime(
      config,
      provider,
      defaultPanels(config),
      telemetry,
      registry,
      () => ({}),
      () => ["local"]
    );
    approveAll(runtime);
    const prompt =
      "Implement a repository change by creating approval-proof.txt with the words model executed, then verify the tests.";

    const task = await runtime.submitTask(prompt, {
      outcomeId: "guided-outcome",
      workNodeId: "guided-node",
      workspacePath: directory,
      trustPreset: "supervised",
      environmentKind: "local_checkout",
      hostExecutionPolicy: "supervised_local",
      forcedRoute: {
        kind: "model",
        id: "qwen2.5-coder:3b-instruct-q4_K_M",
        provider: "local"
      },
      taskSpec: mediumCodeEditingSpec(prompt)
    });
    await waitFor(() => ["completed", "failed"].includes(task.status));

    assert.equal(task.status, "completed", task.error);
    assert.equal(task.hostExecutionPolicy, "supervised_local");
    assert.equal(
      await readFile(path.join(directory, "approval-proof.txt"), "utf8"),
      "model executed\n"
    );
    const runTools = runtime.getRunDetails(task.id).toolInvocations;
    assert.ok(
      runTools.some(
        (invocation) =>
          invocation.tool === "run_tests" && invocation.status === "completed"
      )
    );
  });

  it("closes queued approvals when a task is cancelled", async () => {
    const directory = await mkdtemp(path.join(tmpdir(), "orchize-cancel-batch-"));
    const telemetry = await TelemetryStore.open(
      path.join(directory, "telemetry.sqlite")
    );
    const config = testConfig(directory);
    const runtime = new RouterRuntime(
      config,
      new BatchedProcessProvider(),
      defaultPanels(config),
      telemetry
    );
    const prompt = "Inspect two bounded process results and summarize them.";
    const task = await runtime.submitTask(prompt, {
      workspacePath: directory,
      trustPreset: "supervised",
      forcedRoute: { kind: "model", id: "cheap" },
      taskSpec: highRiskPlanningSpec(prompt)
    });

    await waitFor(
      () =>
        runtime
          .getSnapshot()
          .approvals.some(
            (approval) =>
              approval.runId === task.id &&
              approval.status === "pending" &&
              approval.batchId
          )
    );
    const approvalId = runtime
      .getSnapshot()
      .approvals.find(
        (approval) =>
          approval.runId === task.id &&
          approval.status === "pending" &&
          approval.batchId
      )!.id;

    await runtime.controlTask(task.id, "cancel");

    assert.equal(task.status, "cancelled");
    assert.ok(
      runtime
        .getSnapshot()
        .approvals.filter(
          (approval) => approval.runId === task.id && approval.batchId
        )
        .every((approval) => approval.status === "cancelled")
    );
    await assert.rejects(
      runtime.decideApproval(approvalId, "approved"),
      /not pending/
    );
  });

  it("closes only unfinished runs owned by interrupted benchmark campaigns", async () => {
    const directory = await mkdtemp(path.join(tmpdir(), "orchize-benchmark-recovery-"));
    const telemetry = await TelemetryStore.open(
      path.join(directory, "telemetry.sqlite")
    );
    const config = testConfig(directory);
    const now = new Date().toISOString();
    const budget = {
      maxCostUsd: 0.5,
      maxInputTokens: 200_000,
      maxOutputTokens: 32_000,
      maxTurns: 8,
      maxToolCalls: 20,
      maxWallTimeMs: 600_000
    };
    const benchmarkTask: AgentTask = {
      id: "interrupted-benchmark-run",
      originalPrompt: "fix the benchmark fixture",
      prompt: "fix the benchmark fixture",
      workspacePath: directory,
      status: "waiting_for_approval",
      runPurpose: "benchmark",
      benchmarkCampaignId: "campaign-interrupted",
      trustPreset: "workspace_write",
      environmentKind: "snapshot",
      currentStep: "Waiting for an isolated action",
      budget,
      costUsd: 0,
      inputTokens: 0,
      outputTokens: 0,
      turns: 0,
      toolCalls: 0,
      retryCount: 0,
      controllerRole: "controller",
      activeRoles: ["controller"],
      createdAt: now,
      updatedAt: now
    };
    const userTask: AgentTask = {
      ...benchmarkTask,
      id: "paused-user-run",
      originalPrompt: "review my proposed change",
      prompt: "review my proposed change",
      runPurpose: undefined,
      benchmarkCampaignId: undefined
    };
    const approvalFor = (task: AgentTask): ApprovalRequest => ({
      id: `approval-${task.id}`,
      taskId: task.id,
      runId: task.id,
      status: "pending",
      reason: "Review the proposed action",
      createdAt: now,
      toolRequest: {
        id: `request-${task.id}`,
        taskId: task.id,
        runId: task.id,
        idempotencyKey: `${task.id}:approval`,
        requestedBy: "controller",
        tool: "write_file",
        args: { path: "src/fix.js", content: "fixed\n" },
        summary: "Write the proposed fix",
        riskLevel: "medium",
        trustPreset: task.trustPreset,
        requiresApproval: true,
        createdAt: now
      }
    });
    await telemetry.saveTask(benchmarkTask);
    await telemetry.saveTask(userTask);
    await telemetry.saveApproval(approvalFor(benchmarkTask));
    await telemetry.saveApproval(approvalFor(userTask));
    const runtime = new RouterRuntime(
      config,
      new MockProvider(),
      defaultPanels(config),
      telemetry
    );

    const cancelled = await runtime.cancelInterruptedBenchmarkRuns([
      "campaign-interrupted"
    ]);
    const snapshot = runtime.getSnapshot();

    assert.equal(cancelled, 1);
    assert.equal(
      snapshot.tasks.find((task) => task.id === benchmarkTask.id)?.status,
      "cancelled"
    );
    assert.match(
      snapshot.tasks.find((task) => task.id === benchmarkTask.id)?.error ?? "",
      /without replaying pending actions/i
    );
    assert.equal(
      snapshot.approvals.find(
        (approval) => approval.runId === benchmarkTask.id
      )?.status,
      "cancelled"
    );
    assert.equal(
      snapshot.tasks.find((task) => task.id === userTask.id)?.status,
      "waiting_for_approval"
    );
    assert.equal(
      snapshot.approvals.find((approval) => approval.runId === userTask.id)?.status,
      "pending"
    );
    assert.ok(
      runtime
        .getRunDetails(benchmarkTask.id)
        .events.some((event) => event.type === "benchmark.run_interrupted")
    );
    telemetry.close();
  });

  it("recovers stale approval waits that have no pending approval row", async () => {
    const directory = await mkdtemp(path.join(tmpdir(), "altcanvas-stale-approval-"));
    const telemetry = await TelemetryStore.open(
      path.join(directory, "telemetry.sqlite")
    );
    const config = testConfig(directory);
    const now = new Date().toISOString();
    const staleTask: AgentTask = {
      id: "stale-approval-run",
      originalPrompt: "fix the failing test",
      prompt: "fix the failing test",
      workspacePath: directory,
      status: "waiting_for_approval",
      trustPreset: "supervised",
      environmentKind: "local_checkout",
      currentStep: "Waiting for approval",
      budget: {
        maxCostUsd: 0.5,
        maxInputTokens: 200_000,
        maxOutputTokens: 32_000,
        maxTurns: 8,
        maxToolCalls: 20,
        maxWallTimeMs: 600_000
      },
      costUsd: 0,
      inputTokens: 0,
      outputTokens: 0,
      turns: 0,
      toolCalls: 0,
      retryCount: 0,
      controllerRole: "controller",
      activeRoles: ["controller"],
      createdAt: now,
      updatedAt: now
    };
    await telemetry.saveTask(staleTask);

    const runtime = new RouterRuntime(
      config,
      new MockProvider(),
      defaultPanels(config),
      telemetry
    );
    runtime.registerDesktop((message) => {
      queueMicrotask(() =>
        runtime.handleToolResult({
          requestId: message.request.id,
          taskId: message.request.taskId,
          ok: true,
          output: "ok",
          metadata:
            message.request.tool === "run_tests" ? { exitCode: 0 } : undefined
        })
      );
    }, directory);

    await waitFor(() =>
      runtime
        .getRunDetails(staleTask.id)
        .events.some((event) => event.type === "approval.wait_recovered")
    );
    const snapshot = runtime.getSnapshot();
    const recoveredTask = snapshot.tasks.find(
      (task) => task.id === staleTask.id
    );
    if (recoveredTask?.status === "waiting_for_approval") {
      assert.ok(
        snapshot.approvals.some(
          (approval) =>
            approval.runId === staleTask.id &&
            approval.status === "pending"
        ),
        "A recovered run may wait again only when it has a new visible approval."
      );
    }
  });

  it("finishes a restored approval wait when the user rejects it", async () => {
    const directory = await mkdtemp(path.join(tmpdir(), "altcanvas-rejected-approval-"));
    const telemetry = await TelemetryStore.open(
      path.join(directory, "telemetry.sqlite")
    );
    const config = testConfig(directory);
    const now = new Date().toISOString();
    const task: AgentTask = {
      id: "restored-approval-run",
      originalPrompt: "inspect the repository",
      prompt: "inspect the repository",
      workspacePath: directory,
      status: "waiting_for_approval",
      trustPreset: "read_only",
      environmentKind: "local_checkout",
      currentStep: "Waiting for remote model approval",
      budget: {
        maxCostUsd: 0.5,
        maxInputTokens: 200_000,
        maxOutputTokens: 32_000,
        maxTurns: 8,
        maxToolCalls: 20,
        maxWallTimeMs: 600_000
      },
      costUsd: 0,
      inputTokens: 0,
      outputTokens: 0,
      turns: 0,
      toolCalls: 0,
      retryCount: 0,
      controllerRole: "controller",
      activeRoles: ["controller"],
      createdAt: now,
      updatedAt: now
    };
    const approval: ApprovalRequest = {
      id: "restored-approval",
      taskId: task.id,
      runId: task.id,
      status: "pending",
      reason: "Authorize remote model execution",
      createdAt: now,
      toolRequest: {
        id: "restored-approval-request",
        taskId: task.id,
        runId: task.id,
        idempotencyKey: `${task.id}:route:remote-network`,
        requestedBy: "controller",
        tool: "inspect_terminal_output",
        args: { reviewOnly: true },
        summary: "Authorize remote model execution",
        riskLevel: "medium",
        trustPreset: "read_only",
        requiresApproval: true,
        createdAt: now
      }
    };
    await telemetry.saveTask(task);
    await telemetry.saveApproval(approval);

    const runtime = new RouterRuntime(
      config,
      new MockProvider(),
      defaultPanels(config),
      telemetry
    );
    await runtime.decideApproval(approval.id, "rejected");

    const restored = runtime.getSnapshot().tasks.find((item) => item.id === task.id);
    assert.equal(restored?.status, "failed");
    assert.equal(restored?.error, "Action rejected by user.");
    assert.equal(
      runtime.getSnapshot().approvals.find((item) => item.id === approval.id)?.status,
      "rejected"
    );
  });

  it("resumes execution after approving a remote model route", async () => {
    const directory = await mkdtemp(path.join(tmpdir(), "altcanvas-remote-approval-"));
    await writeFile(
      path.join(directory, "package.json"),
      JSON.stringify({ name: "approval-proof" })
    );
    const telemetry = await TelemetryStore.open(
      path.join(directory, "telemetry.sqlite")
    );
    const config = testConfig(directory);
    const runtime = new RouterRuntime(
      config,
      new RemotePackageProvider(),
      defaultPanels(config),
      telemetry
    );
    const decided = new Set<string>();
    runtime.on("snapshot", (snapshot) => {
      for (const approval of snapshot.approvals) {
        if (approval.status === "pending" && !decided.has(approval.id)) {
          decided.add(approval.id);
          queueMicrotask(() => {
            void runtime.decideApproval(approval.id, "approved");
          });
        }
      }
    });

    const task = await runtime.submitTask(
      "Inspect package.json in this attached repository and report the package name. Do not write files.",
      {
        workspacePath: directory,
        trustPreset: "read_only",
        forcedRoute: {
          kind: "model",
          id: "openrouter/free",
          provider: "openrouter"
        }
      }
    );
    await waitFor(() => ["completed", "failed"].includes(task.status)).catch(
      (error) => {
        const events = runtime
          .getRunDetails(task.id)
          .events.map((event) => event.type)
          .join(", ");
        throw new Error(
          `${error instanceof Error ? error.message : String(error)} Status: ${task.status}; step: ${task.currentStep}; error: ${task.error ?? "none"}; events: ${events}`
        );
      }
    );

    assert.equal(task.status, "completed", task.error);
    assert.equal(task.remoteNetworkApproved, true);
    assert.equal(
      runtime.getSnapshot().approvals.find((item) => item.taskId === task.id)
        ?.status,
      "approved"
    );
    assert.ok(
      runtime
        .getRunDetails(task.id)
        .events.some((event) => event.type === "network.model_route_approved")
    );
  });

  it("uses the model for read-only code work instead of failing a test preflight", async () => {
    const directory = await mkdtemp(path.join(tmpdir(), "altcanvas-read-only-code-"));
    const telemetry = await TelemetryStore.open(
      path.join(directory, "telemetry.sqlite")
    );
    const config = testConfig(directory);
    const runtime = new RouterRuntime(
      config,
      new ReadOnlyProposalAfterGuardProvider(),
      defaultPanels(config),
      telemetry
    );
    const requestedTools: string[] = [];
    runtime.registerDesktop((message) => {
      requestedTools.push(message.request.tool);
      queueMicrotask(() =>
        runtime.handleToolResult({
          requestId: message.request.id,
          taskId: message.request.taskId,
          ok: true,
          output: "read-only evidence"
        })
      );
    }, directory);

    const task = await runtime.submitTask(
      "Build a portfolio page, but keep this run read-only and describe the implementation without applying writes.",
      {
        workspacePath: directory,
        trustPreset: "read_only",
        forcedRoute: { kind: "model", id: "cheap", provider: "mock" }
      }
    );
    await waitFor(() => ["completed", "failed"].includes(task.status));

    assert.equal(task.taskSpec?.taskType, "code_editing");
    assert.equal(task.status, "completed", task.error);
    assert.equal(task.turns, 2);
    assert.equal(task.outputTokens, 10);
    assert.equal(requestedTools.includes("run_tests"), false);
    assert.match(task.result ?? "", /no files were changed/i);
    assert.ok(
      runtime
        .getRunDetails(task.id)
        .steps.some((step) => step.kind === "model" && step.status === "completed")
    );
    assert.ok(
      runtime
        .getRunDetails(task.id)
        .events.some(
          (event) =>
            event.type === "completion.blocked" &&
            event.payload.reason === "insufficient_read_only_deliverable"
        )
    );
  });

  it("executes a compact tool-name action instead of storing its JSON as the final answer", async () => {
    const directory = await mkdtemp(path.join(tmpdir(), "altcanvas-compact-tool-"));
    await writeFile(
      path.join(directory, "proof.txt"),
      "App renders a single Scene component inside the app container.\n"
    );
    const telemetry = await TelemetryStore.open(
      path.join(directory, "telemetry.sqlite")
    );
    const config = testConfig(directory);
    const runtime = new RouterRuntime(
      config,
      new CompactToolNameProvider(),
      defaultPanels(config),
      telemetry
    );

    const task = await runtime.submitTask(
      "Inspect proof.txt and explain exactly what the component renders. Do not change files.",
      {
        workspacePath: directory,
        trustPreset: "read_only",
        forcedRoute: { kind: "model", id: "cheap", provider: "mock" }
      }
    );
    await waitFor(() => ["completed", "failed"].includes(task.status));

    assert.equal(task.status, "completed", task.error);
    assert.equal(task.turns, 3);
    assert.ok(
      runtime
        .getRunDetails(task.id)
        .toolInvocations.some(
          (invocation) =>
            invocation.tool === "read_file" && invocation.status === "completed"
        )
    );
    assert.equal(
      task.result,
      "The proof file says App renders one Scene component inside the app container."
    );
    assert.doesNotMatch(task.result ?? "", /\"type\"\s*:\s*\"read_file\"/);
    assert.ok(
      runtime
        .getRunDetails(task.id)
        .events.some(
          (event) =>
            event.type === "completion.blocked" &&
            event.payload.reason === "repo_qa_answer_not_grounded"
        )
    );
  });

  it("forces bounded synthesis when a read-only model keeps requesting more evidence", async () => {
    const directory = await mkdtemp(
      path.join(tmpdir(), "altcanvas-bounded-read-only-")
    );
    const telemetry = await TelemetryStore.open(
      path.join(directory, "telemetry.sqlite")
    );
    const config = testConfig(directory);
    const provider = new EndlessReadOnlyExplorationProvider();
    const runtime = new RouterRuntime(
      config,
      provider,
      defaultPanels(config),
      telemetry
    );
    runtime.registerDesktop((message) => {
      queueMicrotask(() =>
        runtime.handleToolResult({
          requestId: message.request.id,
          taskId: message.request.taskId,
          ok: true,
          output: "Workspace Bridge, Work Canvas, and Phone Review are the interaction surfaces."
        })
      );
    }, directory);

    const task = await runtime.submitTask(
      "Inspect this workspace in read-only mode and identify the three main user interaction surfaces. Do not modify files.",
      {
        workspacePath: directory,
        trustPreset: "read_only",
        forcedRoute: { kind: "model", id: "cheap", provider: "mock" }
      }
    );
    await waitFor(() => ["completed", "failed"].includes(task.status));

    assert.equal(task.taskSpec?.taskType, "repo_qa");
    assert.equal(task.status, "completed", task.error);
    assert.equal(provider.explorationCalls, 4);
    assert.equal(provider.sawSynthesisWithoutTools, true);
    assert.match(task.result ?? "", /Workspace Bridge/);
    const details = runtime.getRunDetails(task.id);
    assert.ok(
      details.events.some(
        (event) => event.type === "execution.synthesis_forced"
      )
    );
    const finalSelection = [...details.events]
      .reverse()
      .find((event) => event.type === "tools.selected");
    assert.deepEqual(finalSelection?.payload.selectedTools, []);
  });

  it("captures a model patch without applying it during a read-only run", async () => {
    const directory = await mkdtemp(path.join(tmpdir(), "altcanvas-read-only-patch-"));
    await writeFile(path.join(directory, "proof.txt"), "original\n");
    const telemetry = await TelemetryStore.open(
      path.join(directory, "telemetry.sqlite")
    );
    const config = testConfig(directory);
    const runtime = new RouterRuntime(
      config,
      new ReadOnlyPatchThenAnswerProvider(),
      defaultPanels(config),
      telemetry
    );

    const task = await runtime.submitTask(
      "Read proof.txt and explain its content. Do not change files.",
      {
        workspacePath: directory,
        trustPreset: "read_only",
        forcedRoute: { kind: "model", id: "cheap", provider: "mock" }
      }
    );
    await waitFor(() => ["completed", "failed"].includes(task.status));

    assert.equal(task.status, "completed", task.error);
    assert.equal(await readFile(path.join(directory, "proof.txt"), "utf8"), "original\n");
    const details = runtime.getRunDetails(task.id);
    assert.equal(
      details.toolInvocations.some((invocation) => invocation.tool === "apply_diff"),
      false
    );
    assert.ok(
      details.events.some((event) => event.type === "patch.proposed_read_only")
    );
    assert.ok(details.artifacts.some((artifact) => artifact.kind === "patch"));
  });

  it("stops an identical unsupported finish after two turns instead of burning the full budget", async () => {
    const directory = await mkdtemp(path.join(tmpdir(), "altcanvas-finish-loop-"));
    const telemetry = await TelemetryStore.open(
      path.join(directory, "telemetry.sqlite")
    );
    const config = testConfig(directory);
    const runtime = new RouterRuntime(
      config,
      new FinishOnlyProvider(),
      defaultPanels(config),
      telemetry
    );

    const task = await runtime.submitTask(
      "Build a portfolio page, but keep the run read-only and propose the implementation.",
      {
        workspacePath: directory,
        trustPreset: "read_only",
        forcedRoute: { kind: "model", id: "cheap", provider: "mock" }
      }
    );
    await waitFor(() => ["completed", "failed"].includes(task.status));

    assert.equal(task.status, "failed");
    assert.equal(task.turns, 2);
    assert.match(task.error ?? "", /repeated the same unsupported completion twice/i);
    assert.equal(
      runtime
        .getRunDetails(task.id)
        .events.filter(
          (event) =>
            event.type === "completion.blocked" &&
            event.payload.reason === "insufficient_read_only_deliverable"
        ).length,
      2
    );
  });

  it("stops an identical invalid patch after two turns instead of burning the full budget", async () => {
    const directory = await mkdtemp(path.join(tmpdir(), "altcanvas-patch-loop-"));
    await writePassingNodeFixture(directory);
    const telemetry = await TelemetryStore.open(
      path.join(directory, "telemetry.sqlite")
    );
    const config = testConfig(directory);
    const runtime = new RouterRuntime(
      config,
      new InvalidPatchOnlyProvider(),
      defaultPanels(config),
      telemetry
    );
    approveAll(runtime);

    const task = await runtime.submitTask(
      "Fix test.js with the smallest verified implementation change.",
      {
        workspacePath: directory,
        forcedRoute: { kind: "model", id: "cheap", provider: "mock" }
      }
    );
    await waitFor(() => ["completed", "failed"].includes(task.status));

    assert.equal(task.status, "failed");
    assert.equal(task.turns, 2);
    assert.match(task.error ?? "", /repeated the same invalid patch twice/i);
    const details = runtime.getRunDetails(task.id);
    assert.equal(
      details.events.filter((event) => event.type === "patch.application_failed")
        .length,
      2
    );
    assert.equal(
      details.events.filter((event) => event.type === "patch.repeat_blocked")
        .length,
      1
    );
  });

  it("does not collide model-step idempotency keys across separate runs", async () => {
    const directory = await mkdtemp(path.join(tmpdir(), "altcanvas-idempotency-"));
    const telemetry = await TelemetryStore.open(
      path.join(directory, "telemetry.sqlite")
    );
    const config = testConfig(directory);
    const runtime = new RouterRuntime(
      config,
      new FinishOnlyProvider(),
      defaultPanels(config),
      telemetry
    );

    const first = await runtime.submitTask("explain the project", {
      workspacePath: directory,
      forcedRoute: { kind: "model", id: "cheap" }
    });
    const second = await runtime.submitTask("explain the project again", {
      workspacePath: directory,
      forcedRoute: { kind: "model", id: "cheap" }
    });

    await waitFor(() =>
      [first.status, second.status].every((status) =>
        ["completed", "failed"].includes(status)
      )
    );

    assert.equal(first.status, "completed", first.error);
    assert.equal(second.status, "completed", second.error);
    const modelStepKeys = [
      ...runtime.getRunDetails(first.id).steps,
      ...runtime.getRunDetails(second.id).steps
    ]
      .filter((step) => step.kind === "model")
      .map((step) => step.idempotencyKey);
    assert.equal(new Set(modelStepKeys).size, modelStepKeys.length);
    assert.ok(modelStepKeys.every((key) => key.includes(":model:")));
  });

  it("records subscription-aware capacity advice on submitted runs after pre-prompt effort estimation", async () => {
    const directory = await mkdtemp(path.join(tmpdir(), "altcanvas-runtime-capacity-"));
    const telemetry = await TelemetryStore.open(
      path.join(directory, "telemetry.sqlite")
    );
    const config = testConfig(directory);
    const capacity = new CapacityService(telemetry);
    await capacity.upsertSource({
      id: "capacity:chatgpt-plus",
      name: "ChatGPT Plus seat",
      kind: "subscription_seat",
      integrationMode: "manual_import",
      provider: "openai",
      monthlyCostUsd: 20,
      quotaUnit: "tasks",
      allowedTaskTypes: ["business_analysis", "planning"],
      domains: ["business", "general"],
      paidBy: "user",
      privacyClass: "workspace",
      humanInLoopRequired: true
    });
    const runtime = new RouterRuntime(
      config,
      new FinishOnlyProvider(),
      defaultPanels(config),
      telemetry,
      undefined,
      () => ({}),
      () => ["mock"],
      capacity
    );

    const task = await runtime.submitTask(
      "Create a business case for increasing AI adoption while reducing avoidable API spend.",
      {
        workspacePath: directory,
        forcedRoute: { kind: "model", id: "cheap" }
      }
    );

    await waitFor(() => ["completed", "failed"].includes(task.status));

    assert.equal(task.status, "completed", task.error);
    assert.equal(task.effortEstimate?.subscriptionCapacityRecommended, true);
    assert.equal(task.capacityAdvice?.decision, "existing_capacity_first");
    assert.equal(
      task.capacityAdvice?.subscriptionAwareness.recommendation,
      "use_existing_capacity_for_meaningful_task"
    );
    assert.equal(
      task.capacityAdvice?.subscriptionAwareness.usageState,
      "unknown_assumed_available"
    );
    assert.equal(task.capacityAdvice?.autopilot.action, "package_human_handoff");
    assert.equal(task.capacityAdvice?.autopilot.requiresManualUsageInput, false);
    const eventTypes = runtime
      .getRunDetails(task.id)
      .events.map((event) => event.type);
    assert.ok(eventTypes.includes("capacity.advised"));
    assert.ok(
      eventTypes.indexOf("effort.estimated") <
        eventTypes.indexOf("context.planned")
    );
    assert.ok(
      eventTypes.indexOf("effort.estimated") <
        eventTypes.indexOf("route.selected")
    );
  });

  it("preserves repeated tool evidence until the model-specific reversible optimizer", async () => {
    const directory = await mkdtemp(path.join(tmpdir(), "altcanvas-context-budget-"));
    await writeFile(
      path.join(directory, "large-evidence.txt"),
      Array.from(
        { length: 8_000 },
        (_, index) => `optimization metric evidence line ${index + 1}`
      ).join("\n"),
      "utf8"
    );
    const telemetry = await TelemetryStore.open(
      path.join(directory, "telemetry.sqlite")
    );
    const config = testConfig(directory);
    const provider = new LargeEvidencePlanningProvider();
    const runtime = new RouterRuntime(
      config,
      provider,
      defaultPanels(config),
      telemetry
    );

    const task = await runtime.submitTask(
      "Build a plan to enhance the optimization tracking metrics of orchize",
      {
        workspacePath: directory,
        forcedRoute: { kind: "model", id: "cheap" }
      }
    );
    await waitFor(() => ["completed", "failed"].includes(task.status));

    assert.equal(task.status, "completed", task.error);
    assert.equal(task.taskSpec?.taskType, "planning");
    assert.equal(task.taskSpec?.verification.requireBuild, false);
    assert.equal(provider.contextCharacters.length, 3);
    assert.ok(provider.contextCharacters[2]! > provider.contextCharacters[0]!, "durable evidence should survive into later calls");
    const followUps = runtime
      .getRunDetails(task.id)
      .messages.filter((message) =>
        message.content.startsWith("Continue the durable run")
      );
    assert.equal(followUps.length, 2);
    const reads = runtime.getRunDetails(task.id).toolInvocations.filter((item) => item.tool === "read_file" && item.status === "completed");
    assert.equal(reads.length, 2);
    const evidenceMessages = runtime.getRunDetails(task.id).messages.filter((message) => message.contextKind === "runtime_evidence");
    assert.ok(reads.every((read) => evidenceMessages.some((message) => message.content.includes(read.result!.output))), "runtime observations must not be truncated before the reversible optimizer");
    assert.ok(provider.contextCharacters.every((characters) => characters <= 36_000), `optimized context sizes: ${provider.contextCharacters.join(", ")}`);
    assert.ok((task.contextOptimization?.retrievalTickets ?? 0) >= 2);
  });

  it("preserves an explicit network decision when cleanly forking the same run", async () => {
    const directory = await mkdtemp(path.join(tmpdir(), "altcanvas-fork-approval-"));
    const telemetry = await TelemetryStore.open(
      path.join(directory, "telemetry.sqlite")
    );
    const config = testConfig(directory);
    const runtime = new RouterRuntime(
      config,
      new FinishOnlyProvider(),
      defaultPanels(config),
      telemetry
    );
    const source = await runtime.submitTask("Explain this project", {
      workspacePath: directory,
      forcedRoute: { kind: "model", id: "cheap" },
      remoteNetworkApproved: true
    });

    const fork = await runtime.forkTask(source.id);

    assert.notEqual(fork.id, source.id);
    assert.equal(fork.originalPrompt, source.originalPrompt);
    assert.equal(fork.workspacePath, source.workspacePath);
    assert.equal(fork.remoteNetworkApproved, true);
  });

  it("blocks summary-only completion until an implementation materially writes and verifies", async () => {
    const directory = await mkdtemp(path.join(tmpdir(), "altcanvas-materialization-"));
    await writePassingNodeFixture(directory);
    const telemetry = await TelemetryStore.open(
      path.join(directory, "telemetry.sqlite")
    );
    const config = testConfig(directory);
    const provider = new SummaryThenWriteProvider();
    const runtime = new RouterRuntime(
      config,
      provider,
      defaultPanels(config),
      telemetry
    );
    approveAll(runtime);

    const task = await runtime.submitTask(
      "Implement a project marker file in this app",
      {
        workspacePath: directory,
        forcedRoute: { kind: "model", id: "cheap" }
      }
    );
    await waitFor(() => ["completed", "failed"].includes(task.status));

    assert.equal(task.status, "completed", task.error);
    assert.equal(task.taskSpec?.taskType, "code_editing");
    assert.equal(task.currentStep, "Implementation completed and verified");
    assert.equal(provider.calls, 3);
    assert.equal(
      await readFile(path.join(directory, "implementation-proof.txt"), "utf8"),
      "implemented\n"
    );
    assert.ok(
      runtime
        .getRunDetails(task.id)
        .events.some(
          (event) =>
            event.type === "completion.blocked" &&
            event.payload.reason === "missing_workspace_mutation"
        )
    );
  });

  it("completes an implementation with an honest warning when implicit tests are unavailable", async () => {
    const directory = await mkdtemp(
      path.join(tmpdir(), "altcanvas-unconfigured-verification-")
    );
    const telemetry = await TelemetryStore.open(
      path.join(directory, "telemetry.sqlite")
    );
    const config = testConfig(directory);
    const provider = new SummaryThenWriteProvider();
    const runtime = new RouterRuntime(
      config,
      provider,
      defaultPanels(config),
      telemetry
    );
    approveAll(runtime);

    const task = await runtime.submitTask(
      "Create an implementation marker file in this empty workspace",
      {
        workspacePath: directory,
        forcedRoute: { kind: "model", id: "cheap" }
      }
    );
    await waitFor(() => ["completed", "failed"].includes(task.status));

    assert.equal(task.status, "completed", task.error);
    assert.equal(
      task.currentStep,
      "Implementation completed with a verification warning"
    );
    assert.equal(task.lastVerification?.passed, true);
    assert.equal(task.lastVerification?.availableChecks, 0);
    assert.deepEqual(task.lastVerification?.unavailableChecks, [
      "Verification tests"
    ]);
    assert.deepEqual(task.lastVerification?.failedChecks, []);
    assert.match(task.result ?? "", /verification warning/i);
    assert.equal(provider.calls, 3);
    assert.equal(
      await readFile(path.join(directory, "implementation-proof.txt"), "utf8"),
      "implemented\n"
    );
    const verificationEvent = runtime
      .getRunDetails(task.id)
      .events.find((event) => event.type === "verification.completed");
    assert.equal(verificationEvent?.payload.passed, true);
    assert.deepEqual(verificationEvent?.payload.unavailableChecks, [
      "Verification tests"
    ]);
  });

  it("parses a structured JSON patch before detecting its escaped diff text", async () => {
    const directory = await mkdtemp(path.join(tmpdir(), "altcanvas-json-patch-"));
    await writePassingNodeFixture(directory);
    const telemetry = await TelemetryStore.open(
      path.join(directory, "telemetry.sqlite")
    );
    const config = testConfig(directory);
    const runtime = new RouterRuntime(
      config,
      new StructuredPatchProvider(),
      defaultPanels(config),
      telemetry
    );
    approveAll(runtime);

    const task = await runtime.submitTask(
      "Implement the approved marker in test.js; done when tests pass.",
      {
        workspacePath: directory,
        hostExecutionPolicy: "supervised_local",
        forcedRoute: { kind: "model", id: "cheap" }
      }
    );
    await waitFor(() => ["completed", "failed"].includes(task.status));

    assert.equal(task.status, "completed", task.error);
    assert.match(
      await readFile(path.join(directory, "test.js"), "utf8"),
      /structured patch applied/
    );
    const patch = runtime
      .getRunDetails(task.id)
      .artifacts.find((artifact) => artifact.kind === "patch");
    const patchContent = patch?.content ?? "";
    assert.ok(patchContent.includes("\n--- a/test.js\n"));
    assert.doesNotMatch(patchContent, /\\n--- a\/test\.js/);
  });

  it("ends implementation exploration in time to write, approve, and verify", async () => {
    const directory = await mkdtemp(path.join(tmpdir(), "altcanvas-phase-guard-"));
    await writePassingNodeFixture(directory);
    const telemetry = await TelemetryStore.open(
      path.join(directory, "telemetry.sqlite")
    );
    const config = testConfig(directory);
    const provider = new OverExploringThenWriteProvider();
    const runtime = new RouterRuntime(
      config,
      provider,
      defaultPanels(config),
      telemetry
    );
    approveAll(runtime);

    const task = await runtime.submitTask(
      "Implement a bounded execution marker in this app by creating phase-guard-proof.txt; done when tests pass.",
      {
        workspacePath: directory,
        hostExecutionPolicy: "supervised_local",
        forcedRoute: { kind: "model", id: "cheap" }
      }
    );
    await waitFor(() => ["completed", "failed"].includes(task.status));

    assert.equal(task.status, "completed", task.error);
    assert.equal(provider.calls, 8);
    assert.equal(
      await readFile(path.join(directory, "phase-guard-proof.txt"), "utf8"),
      "materialized after bounded exploration\n"
    );
    const details = runtime.getRunDetails(task.id);
    assert.ok(
      details.events.some(
        (event) =>
          event.type === "execution.phase_blocked" &&
          event.payload.reason === "implementation_exploration_budget"
      )
    );
    assert.equal(
      details.events.filter(
        (event) =>
          event.type === "tool.completed" && event.payload.tool === "read_file"
      ).length,
      5
    );
  });

  it("turns a completed software plan into a separate approval-gated implementation run", async () => {
    const directory = await mkdtemp(path.join(tmpdir(), "altcanvas-implement-plan-"));
    await writePassingNodeFixture(directory);
    const telemetry = await TelemetryStore.open(
      path.join(directory, "telemetry.sqlite")
    );
    const config = testConfig(directory);
    const runtime = new RouterRuntime(
      config,
      new PlanAndImplementationProvider(),
      defaultPanels(config),
      telemetry
    );
    approveAll(runtime);

    const plan = await runtime.submitTask(
      "Build a plan to add optimization tracking to this app",
      {
        workspacePath: directory,
        forcedRoute: { kind: "model", id: "cheap" },
        remoteNetworkApproved: true
      }
    );
    await waitFor(() => ["completed", "failed"].includes(plan.status));
    assert.equal(plan.status, "completed", plan.error);
    assert.equal(plan.taskSpec?.taskType, "planning");
    assert.equal(plan.currentStep, "Plan completed — not implemented");

    const implementation = await runtime.implementPlan(plan.id);
    await waitFor(() =>
      ["completed", "failed"].includes(implementation.status)
    );

    assert.equal(implementation.status, "completed", implementation.error);
    assert.equal(implementation.taskSpec?.taskType, "code_editing");
    assert.equal(implementation.sourceRunId, plan.id);
    assert.equal(implementation.runPurpose, "plan_implementation");
    assert.equal(implementation.remoteNetworkApproved, true);
    assert.equal(
      implementation.currentStep,
      "Implementation completed and verified"
    );
    assert.match(implementation.originalPrompt, /^Implement the approved software plan/);
    assert.equal(
      await readFile(path.join(directory, "optimization-tracking.md"), "utf8"),
      "optimization tracking implemented\n"
    );
    const repeatedHandoff = await runtime.implementPlan(plan.id);
    assert.equal(repeatedHandoff.id, implementation.id);
  });
});

class MalformedToolRetryProvider implements ModelProvider {
  readonly id = "mock";
  calls = 0;
  sawRecoveryInstruction = false;

  isAvailable(): boolean {
    return true;
  }

  async listModels(): Promise<ModelDescriptor[]> {
    return [];
  }

  async complete(request: ProviderRequest): Promise<ProviderResponse> {
    this.calls += 1;
    if (this.calls === 1) {
      throw new Error(
        'local request failed: 500 {"error":{"message":"llama-server returned invalid tool call arguments for \\"write_file\\": unexpected end of JSON input"}}'
      );
    }
    if (this.calls === 2) {
      this.sawRecoveryInstruction = request.messages.some(
        (message) =>
          message.role === "user" &&
          message.content.includes("MODEL RESPONSE RECOVERY")
      );
      return {
        model: request.model,
        content: "",
        toolCalls: [
          {
            id: "recovered-write-1",
            name: "write_file",
            arguments: {
              path: "response-repair-proof.txt",
              content: "recovered local tool generation\n"
            }
          }
        ],
        usage: {
          inputTokens: 100,
          outputTokens: 20,
          totalCostUsd: 0
        },
        latencyMs: 1,
        finishReason: "tool_calls"
      };
    }
    return modelResponse(
      request.model,
      JSON.stringify({
        type: "finish",
        summary:
          "The requested proof file was created after recovering the malformed local tool-call response, and the repository verification command completed successfully without changing unrelated files.",
        confidence: 0.99
      })
    );
  }
}

class MixedSensitiveBatchProvider implements ModelProvider {
  readonly id = "mock";
  private calls = 0;
  sawPolicyToolResults = false;

  isAvailable(): boolean {
    return true;
  }

  async listModels(): Promise<ModelDescriptor[]> {
    return [];
  }

  async complete(request: ProviderRequest): Promise<ProviderResponse> {
    this.calls += 1;
    if (this.calls === 1) {
      return {
        model: request.model,
        content: "",
        toolCalls: [
          {
            id: "mixed-tests-1",
            name: "run_tests",
            arguments: { command: "auto" }
          },
          {
            id: "mixed-network-1",
            name: "web_fetch",
            arguments: { url: "https://example.invalid/irrelevant" }
          }
        ],
        usage: {
          inputTokens: 100,
          outputTokens: 20,
          totalCostUsd: 0
        },
        latencyMs: 1,
        finishReason: "tool_calls"
      };
    }
    if (this.calls === 2) {
      const rejectedResults = request.messages.filter(
        (message) =>
          message.role === "tool" &&
          message.content.includes("POLICY REJECTION")
      );
      this.sawPolicyToolResults =
        rejectedResults.some(
          (message) => message.toolCallId === "mixed-tests-1"
        ) &&
        rejectedResults.some(
          (message) => message.toolCallId === "mixed-network-1"
        );
      return {
        model: request.model,
        content: "",
        toolCalls: [
          {
            id: "safe-write-1",
            name: "write_file",
            arguments: {
              path: "safe-batch-proof.txt",
              content: "recovered after policy rejection\n"
            }
          }
        ],
        usage: {
          inputTokens: 100,
          outputTokens: 20,
          totalCostUsd: 0
        },
        latencyMs: 1,
        finishReason: "tool_calls"
      };
    }
    return modelResponse(
      request.model,
      JSON.stringify({
        type: "finish",
        summary:
          "The policy-invalid mixed tool batch executed nothing, the requested proof file was then created as one isolated write, and repository verification completed successfully.",
        confidence: 0.99
      })
    );
  }
}

class SensitiveReadBatchProvider implements ModelProvider {
  readonly id = "mock";
  private calls = 0;
  sawPolicyRejection = false;

  isAvailable(): boolean {
    return true;
  }

  async listModels(): Promise<ModelDescriptor[]> {
    return [];
  }

  async complete(request: ProviderRequest): Promise<ProviderResponse> {
    this.calls += 1;
    if (this.calls === 1) {
      return {
        ...modelResponse(request.model, ""),
        toolCalls: [
          {
            id: "credential-search",
            name: "search_workspace",
            arguments: { query: "OPENWEATHER_API_KEY", path: "." }
          },
          {
            id: "read-blame",
            name: "git_blame",
            arguments: { path: "package.json" }
          }
        ],
        finishReason: "tool_calls"
      };
    }
    if (this.calls === 2) {
      this.sawPolicyRejection = request.messages.filter(
        (message) =>
          message.role === "tool" &&
          message.content.includes("POLICY REJECTION")
      ).length === 2;
      assert.equal(this.sawPolicyRejection, true);
      return nativeWriteResponse(
        request.model,
        "sensitive-batch-write",
        "sensitive-batch-proof.txt",
        "recovered from sensitive read batch\n"
      );
    }
    return modelResponse(
      request.model,
      JSON.stringify({
        type: "finish",
        summary: "Recovered from the sensitive read batch, created the proof file, and verified tests.",
        confidence: 0.99
      })
    );
  }
}

class ForcedPanelProbeProvider implements ModelProvider {
  readonly id = "mock";
  readonly models: string[] = [];

  isAvailable(): boolean {
    return true;
  }

  async listModels(): Promise<ModelDescriptor[]> {
    const base = adaptiveSubscriptionDescriptors()[0]!;
    return ["model-a", "model-b", "judge"].map((id) => ({
      ...base, id, provider: "mock", metadata: { freeVariant: true },
      pricing: { inputPerMillionUsd: 0, outputPerMillionUsd: 0 }
    }));
  }

  async complete(request: ProviderRequest): Promise<ProviderResponse> {
    this.models.push(request.model);
    if (request.model === "judge") {
      return modelResponse(
        request.model,
        JSON.stringify({
          winner: 0,
          scores: [0.94, 0.83],
          confidence: 0.98,
          rationale: "Candidate one is more complete and specific."
        })
      );
    }
    return modelResponse(
      request.model,
      JSON.stringify({
        type: "finish",
        summary:
          "The measured implementation plan defines scope, acceptance checks, a bounded execution sequence, rollback handling, and a final verification step so the result can be evaluated without relying on an unobserved claim.",
        confidence: 0.96
      })
    );
  }
}

class BatchedProcessProvider implements ModelProvider {
  readonly id = "mock";
  private calls = 0;

  isAvailable(): boolean {
    return true;
  }

  async listModels(): Promise<ModelDescriptor[]> {
    return [];
  }

  async complete(request: ProviderRequest): Promise<ProviderResponse> {
    this.calls += 1;
    if (this.calls === 1) {
      const argumentsValue = {
        executable: process.execPath,
        args: ["-e", "console.log('batch-ok')"]
      };
      return {
        model: request.model,
        content: "",
        toolCalls: [
          {
            id: "batch-process-1",
            name: "execute_process",
            arguments: argumentsValue
          },
          {
            id: "batch-process-2",
            name: "execute_process",
            arguments: structuredClone(argumentsValue)
          }
        ],
        usage: {
          inputTokens: 100,
          outputTokens: 20,
          totalCostUsd: 0
        },
        latencyMs: 1,
        finishReason: "tool_calls"
      };
    }
    return modelResponse(
      request.model,
      JSON.stringify({
        type: "finish",
        summary: "Both bounded process results were inspected successfully.",
        confidence: 0.99
      })
    );
  }
}

class BatchedWriteProvider implements ModelProvider {
  readonly id = "mock";
  private calls = 0;

  isAvailable(): boolean {
    return true;
  }

  async listModels(): Promise<ModelDescriptor[]> {
    return [];
  }

  async complete(request: ProviderRequest): Promise<ProviderResponse> {
    this.calls += 1;
    if (this.calls === 1) {
      return {
        model: request.model,
        content: "",
        toolCalls: [
          {
            id: "batch-write-a",
            name: "write_file",
            arguments: { path: "batch-a.txt", content: "A\n" }
          },
          {
            id: "batch-write-b",
            name: "write_file",
            arguments: { path: "batch-b.txt", content: "B\n" }
          }
        ],
        usage: {
          inputTokens: 100,
          outputTokens: 30,
          totalCostUsd: 0
        },
        latencyMs: 1,
        finishReason: "tool_calls"
      };
    }
    return modelResponse(
      request.model,
      JSON.stringify({
        type: "finish",
        summary:
          "Both approved proof files were created in one queued write batch and repository verification passed.",
        confidence: 0.99
      })
    );
  }
}

class DuplicateVerificationProvider implements ModelProvider {
  readonly id = "mock";
  calls = 0;

  isAvailable(): boolean {
    return true;
  }

  async listModels(): Promise<ModelDescriptor[]> {
    return [];
  }

  async complete(request: ProviderRequest): Promise<ProviderResponse> {
    this.calls += 1;
    if (this.calls === 1) {
      return {
        model: request.model,
        content: "",
        toolCalls: [
          {
            id: "reuse-write-a",
            name: "write_file",
            arguments: { path: "reuse-a.txt", content: "A\n" }
          },
          {
            id: "reuse-write-b",
            name: "write_file",
            arguments: { path: "reuse-b.txt", content: "B\n" }
          }
        ],
        usage: {
          inputTokens: 100,
          outputTokens: 30,
          totalCostUsd: 0
        },
        latencyMs: 1,
        finishReason: "tool_calls"
      };
    }
    if (this.calls === 2) {
      return {
        model: request.model,
        content: "",
        toolCalls: [
          {
            id: "duplicate-tests",
            name: "run_tests",
            arguments: { command: "auto" }
          }
        ],
        usage: {
          inputTokens: 100,
          outputTokens: 10,
          totalCostUsd: 0
        },
        latencyMs: 1,
        finishReason: "tool_calls"
      };
    }
    assert.equal(
      request.tools?.some((tool) =>
        ["run_tests", "run_build", "run_lint"].includes(tool.name)
      ),
      false,
      "The forced completion turn must not expose verification tools."
    );
    return modelResponse(
      request.model,
      JSON.stringify({
        type: "finish",
        summary:
          "Both approved proof files were created and the single post-write verification passed.",
        confidence: 0.99
      })
    );
  }
}

class NativeToolProvider implements ModelProvider {
  readonly id = "mock";
  private calls = 0;

  isAvailable(): boolean {
    return true;
  }

  async listModels(): Promise<ModelDescriptor[]> {
    return [];
  }

  async complete(request: ProviderRequest): Promise<ProviderResponse> {
    this.calls += 1;
    assert.ok(request.tools?.some((tool) => tool.name === "apply_diff"));
    if (this.calls === 1) {
      return {
        model: request.model,
        content: "",
        toolCalls: [
          {
            id: "native-patch-1",
            name: "apply_diff",
            arguments: {
              diff: [
                "diff --git a/value.js b/value.js",
                "index 56a6051..d8263ee 100644",
                "--- a/value.js",
                "+++ b/value.js",
                "@@ -1 +1 @@",
                "-export const value = 1;",
                "+export const value = 2;"
              ].join("\n")
            }
          }
        ],
        usage: {
          inputTokens: 100,
          outputTokens: 10,
          totalCostUsd: 0
        },
        latencyMs: 1,
        finishReason: "tool_calls"
      };
    }
    assert.ok(
      request.messages.some(
        (message) =>
          message.role === "assistant" &&
          message.toolCalls?.[0]?.id === "native-patch-1"
      )
    );
    assert.ok(
      request.messages.some(
        (message) =>
          message.role === "tool" &&
          message.toolCallId === "native-patch-1"
      )
    );
    return {
      model: request.model,
      content: JSON.stringify({
        type: "finish",
        summary: "The failing test is fixed and verified.",
        confidence: 0.99
      }),
      usage: {
        inputTokens: 100,
        outputTokens: 20,
        totalCostUsd: 0
      },
      latencyMs: 1,
      finishReason: "stop"
    };
  }
}

class ApprovalRevisionProvider implements ModelProvider {
  readonly id = "mock";
  calls = 0;
  sawUserRejection = false;

  isAvailable(): boolean {
    return true;
  }

  async listModels(): Promise<ModelDescriptor[]> {
    return [];
  }

  async complete(request: ProviderRequest): Promise<ProviderResponse> {
    this.calls += 1;
    if (this.calls === 1) {
      return nativeWriteResponse(
        request.model,
        "revision-write-bad",
        "revision-proof.txt",
        "unapproved draft\n"
      );
    }
    if (this.calls === 2) {
      this.sawUserRejection = request.messages.some(
        (message) =>
          message.role === "tool" &&
          message.toolCallId === "revision-write-bad" &&
          message.content.includes("USER REJECTION") &&
          message.content.includes("Use exact approved content")
      );
      assert.equal(this.sawUserRejection, true);
      return nativeWriteResponse(
        request.model,
        "revision-write-good",
        "revision-proof.txt",
        "approved revision\n"
      );
    }
    assert.ok(
      request.messages.some(
        (message) =>
          message.role === "tool" &&
          message.toolCallId === "revision-write-good"
      )
    );
    return modelResponse(
      request.model,
      JSON.stringify({
        type: "finish",
        summary: "Created revision-proof.txt with the approved revision and verified tests.",
        confidence: 0.99
      })
    );
  }
}

class RecoverableToolFailureProvider implements ModelProvider {
  readonly id = "mock";
  calls = 0;
  sawToolError = false;

  isAvailable(): boolean {
    return true;
  }

  async listModels(): Promise<ModelDescriptor[]> {
    return [];
  }

  async complete(request: ProviderRequest): Promise<ProviderResponse> {
    this.calls += 1;
    if (this.calls === 1) {
      return {
        ...modelResponse(request.model, ""),
        toolCalls: [
          {
            id: "missing-read",
            name: "read_file",
            arguments: { path: "does-not-exist.txt" }
          },
          {
            id: "cancelled-read",
            name: "read_file",
            arguments: { path: "package.json" }
          }
        ],
        finishReason: "tool_calls"
      };
    }
    if (this.calls === 2) {
      this.sawToolError = request.messages.some(
        (message) =>
          message.role === "tool" &&
          message.toolCallId === "missing-read" &&
          message.content.includes("TOOL ERROR")
      ) && request.messages.some(
        (message) =>
          message.role === "tool" &&
          message.toolCallId === "cancelled-read" &&
          message.content.includes("TOOL CANCELLED")
      );
      assert.equal(this.sawToolError, true);
      return nativeWriteResponse(
        request.model,
        "tool-retry-write",
        "tool-retry-proof.txt",
        "recovered after tool error\n"
      );
    }
    return modelResponse(
      request.model,
      JSON.stringify({
        type: "finish",
        summary: "Recovered from the inspection error, created tool-retry-proof.txt, and verified tests.",
        confidence: 0.99
      })
    );
  }
}

class FinishOnlyProvider implements ModelProvider {
  readonly id = "mock";

  isAvailable(): boolean {
    return true;
  }

  async listModels(): Promise<ModelDescriptor[]> {
    return [];
  }

  async complete(request: ProviderRequest): Promise<ProviderResponse> {
    return {
      model: request.model,
      content: JSON.stringify({
        type: "finish",
        summary: "Completed.",
        confidence: 0.95
      }),
      usage: {
        inputTokens: 10,
        outputTokens: 5,
        totalCostUsd: 0
      },
      latencyMs: 1,
      finishReason: "stop"
    };
  }
}

class RemotePackageProvider implements ModelProvider {
  readonly id = "mock";
  private calls = 0;

  isAvailable(): boolean {
    return true;
  }

  async listModels(): Promise<ModelDescriptor[]> {
    return [];
  }

  async complete(request: ProviderRequest): Promise<ProviderResponse> {
    this.calls += 1;
    return modelResponse(
      request.model,
      JSON.stringify(
        this.calls === 1
          ? {
              type: "tool",
              tool: "read_file",
              args: { path: "package.json" },
              rationale: "Read the exact file named by the question.",
              expectedEvidence: "The package name field."
            }
          : {
              type: "finish",
              summary: "package.json declares the package name approval-proof.",
              confidence: 0.97
            }
      )
    );
  }
}

class ReadOnlyProposalAfterGuardProvider implements ModelProvider {
  readonly id = "mock";
  private calls = 0;

  isAvailable(): boolean {
    return true;
  }

  async listModels(): Promise<ModelDescriptor[]> {
    return [];
  }

  async complete(request: ProviderRequest): Promise<ProviderResponse> {
    this.calls += 1;
    return {
      model: request.model,
      content: JSON.stringify(
        this.calls === 1
          ? {
              type: "finish",
              summary: "work is verified",
              confidence: 0.95
            }
          : {
              type: "finish",
              summary:
                "Proposed implementation: create src/PortfolioPage.tsx with semantic hero, project-card, and contact sections; add src/portfolio.css for the responsive layout and accessible focus states; then wire the component into src/App.tsx. Validate with the existing unit, lint, and build commands after applying the patch. No files were changed because this run is Read Only, and no tests were executed.",
              confidence: 0.86
            }
      ),
      usage: {
        inputTokens: 10,
        outputTokens: 5,
        totalCostUsd: 0
      },
      latencyMs: 1,
      finishReason: "stop"
    };
  }
}

class CompactToolNameProvider implements ModelProvider {
  readonly id = "mock";
  private calls = 0;

  isAvailable(): boolean {
    return true;
  }

  async listModels(): Promise<ModelDescriptor[]> {
    return [];
  }

  async complete(request: ProviderRequest): Promise<ProviderResponse> {
    this.calls += 1;
    return modelResponse(
      request.model,
      JSON.stringify(
        this.calls === 1
          ? {
              type: "read_file",
              args: { path: "proof.txt" },
              rationale: "Inspect the implementation before answering.",
              expectedEvidence: "The App component render tree."
            }
          : this.calls === 2
            ? {
                type: "finish",
                summary:
                  "portfolioData.js contains profile and project configuration.",
                confidence: 0.9
              }
            : {
              type: "finish",
              summary:
                "The proof file says App renders one Scene component inside the app container.",
              confidence: 0.94
              }
      )
    );
  }
}

class EndlessReadOnlyExplorationProvider implements ModelProvider {
  readonly id = "mock";
  explorationCalls = 0;
  sawSynthesisWithoutTools = false;

  isAvailable(): boolean {
    return true;
  }

  async listModels(): Promise<ModelDescriptor[]> {
    return [];
  }

  async complete(request: ProviderRequest): Promise<ProviderResponse> {
    if (request.toolChoice === "none") {
      this.sawSynthesisWithoutTools = request.tools?.length === 0;
      return modelResponse(
        request.model,
        JSON.stringify({
          type: "finish",
          summary:
            "The three primary interaction surfaces are the Workspace Bridge for ambient desktop state, the Work Canvas for starting and following outcomes, and Phone Review for remote approvals and control. The answer uses the bounded evidence already collected; no files were changed.",
          confidence: 0.9
        })
      );
    }
    this.explorationCalls += 1;
    return {
      ...modelResponse(request.model, ""),
      toolCalls: [
        {
          id: `endless-read-${this.explorationCalls}`,
          name: "list_files",
          arguments: { path: ".", maxDepth: 2 }
        }
      ],
      finishReason: "tool_calls"
    };
  }
}

class ReadOnlyPatchThenAnswerProvider implements ModelProvider {
  readonly id = "mock";
  private calls = 0;

  isAvailable(): boolean {
    return true;
  }

  async listModels(): Promise<ModelDescriptor[]> {
    return [];
  }

  async complete(request: ProviderRequest): Promise<ProviderResponse> {
    this.calls += 1;
    const diff = [
      "diff --git a/proof.txt b/proof.txt",
      "--- a/proof.txt",
      "+++ b/proof.txt",
      "@@ -1 +1 @@",
      "-original",
      "+changed",
      ""
    ].join("\n");
    return modelResponse(
      request.model,
      JSON.stringify(
        this.calls === 1
          ? {
              type: "read_file",
              args: { path: "proof.txt" },
              rationale: "Read the named file.",
              expectedEvidence: "The file content."
            }
          : this.calls === 2
            ? {
                type: "patch",
                diff,
                rationale: "An unnecessary patch that Read Only must not apply."
              }
            : {
                type: "finish",
                summary:
                  "The proof file contains the single word original. No files were changed because the run is Read Only.",
                confidence: 0.96
              }
      )
    );
  }
}

class CachedHeavyFinishProvider implements ModelProvider {
  readonly id = "mock";

  isAvailable(): boolean {
    return true;
  }

  async listModels(): Promise<ModelDescriptor[]> {
    return [];
  }

  async complete(request: ProviderRequest): Promise<ProviderResponse> {
    return {
      model: request.model,
      content: JSON.stringify({
        type: "finish",
        summary: "The telemetry improvement plan is complete.",
        confidence: 0.95
      }),
      usage: {
        inputTokens: 300_000,
        cachedInputTokens: 280_000,
        uncachedInputTokens: 20_000,
        outputTokens: 200,
        totalCostUsd: 0
      },
      latencyMs: 1,
      finishReason: "stop"
    };
  }
}

class LargeEvidencePlanningProvider implements ModelProvider {
  readonly id = "mock";
  readonly contextCharacters: number[] = [];
  private calls = 0;

  isAvailable(): boolean {
    return true;
  }

  async listModels(): Promise<ModelDescriptor[]> {
    return [];
  }

  async complete(request: ProviderRequest): Promise<ProviderResponse> {
    this.calls += 1;
    this.contextCharacters.push(
      request.messages.reduce(
        (sum, message) =>
          sum +
          message.content.length +
          JSON.stringify(message.toolCalls ?? []).length,
        0
      )
    );
    const content =
      this.calls <= 2
        ? JSON.stringify({
            type: "tool",
            tool: "read_file",
            args: { path: "large-evidence.txt" },
            rationale: "Inspect bounded optimization evidence.",
            expectedEvidence: `Bounded evidence sample ${this.calls}`
          })
        : JSON.stringify({
            type: "finish",
            summary:
              "Plan: define verified-outcome, quality, cost, latency, confidence-bound, and routing-regret metrics; version observations; expose cohort dashboards; and gate route promotion on calibrated evidence.",
            confidence: 0.93
          });
    return {
      model: request.model,
      content,
      usage: {
        inputTokens: 1_000,
        outputTokens: 100,
        totalCostUsd: 0
      },
      latencyMs: 1,
      finishReason: "stop"
    };
  }
}

class SummaryThenWriteProvider implements ModelProvider {
  readonly id = "mock";
  calls = 0;

  isAvailable(): boolean {
    return true;
  }

  async listModels(): Promise<ModelDescriptor[]> {
    return [];
  }

  async complete(request: ProviderRequest): Promise<ProviderResponse> {
    this.calls += 1;
    const content =
      this.calls === 1
        ? JSON.stringify({
            type: "finish",
            summary: "I inspected the project and recommend adding a marker.",
            confidence: 0.9
          })
        : this.calls === 2
          ? JSON.stringify({
              type: "tool",
              tool: "write_file",
              args: {
                path: "implementation-proof.txt",
                content: "implemented\n"
              },
              rationale: "Materialize the requested implementation.",
              expectedEvidence: "A new implementation marker file"
            })
          : JSON.stringify({
              type: "finish",
              summary: "Created implementation-proof.txt and verified the tests.",
              confidence: 0.99
            });
    return modelResponse(request.model, content);
  }
}

class LocalApprovalStreamProvider implements ModelProvider {
  readonly id = "local";
  calls = 0;

  isAvailable(): boolean {
    return true;
  }

  async listModels(): Promise<ModelDescriptor[]> {
    return [
      {
        id: "qwen2.5-coder:3b-instruct-q4_K_M",
        provider: this.id,
        displayName: "Qwen 2.5 Coder 3B Q4",
        capabilities: {
          chat: true,
          tools: true,
          reasoning: false,
          vision: false,
          embeddings: false,
          fim: true,
          structuredOutput: true
        },
        contextWindow: 32_768,
        maxOutputTokens: 8_192,
        privacyClass: "workspace",
        pricing: {
          inputPerMillionUsd: 0,
          outputPerMillionUsd: 0
        },
        health: {
          available: true,
          successRate: 1,
          p50LatencyMs: 900,
          p95LatencyMs: 1_500,
          consecutiveFailures: 0,
          checkedAt: new Date().toISOString()
        },
        enabled: true,
        metadata: { local: true, parameterCountBillions: 3 }
      }
    ];
  }

  async complete(request: ProviderRequest): Promise<ProviderResponse> {
    this.calls += 1;
    return modelResponse(
      request.model,
      this.calls === 1
        ? JSON.stringify({
            type: "tool",
            tool: "write_file",
            args: {
              path: "approval-proof.txt",
              content: "model executed\n"
            },
            rationale: "Create the requested proof using a model-directed write.",
            expectedEvidence: "The requested file contains the exact phrase."
          })
        : JSON.stringify({
            type: "finish",
            summary:
              "Created approval-proof.txt with the requested content and verified the repository tests.",
            confidence: 0.96
          })
    );
  }
}

class StructuredPatchProvider implements ModelProvider {
  readonly id = "mock";

  isAvailable(): boolean {
    return true;
  }

  async listModels(): Promise<ModelDescriptor[]> {
    return [];
  }

  async complete(request: ProviderRequest): Promise<ProviderResponse> {
    const diff = [
      "diff --git a/test.js b/test.js",
      "code --- a/test.js",
      "+++ b/test.js",
      "@@ -1 +1,2 @@",
      "+// structured patch applied",
      " console.log('1 test passed');",
      ""
    ].join("\n");
    return modelResponse(
      request.model,
      JSON.stringify({
        type: "patch",
        diff,
        rationale: "Apply a structured JSON patch and verify it."
      })
    );
  }
}

class InvalidPatchOnlyProvider implements ModelProvider {
  readonly id = "mock";

  isAvailable(): boolean {
    return true;
  }

  async listModels(): Promise<ModelDescriptor[]> {
    return [];
  }

  async complete(request: ProviderRequest): Promise<ProviderResponse> {
    const diff = [
      "diff --git a/test.js b/test.js",
      "--- a/test.js",
      "+++ b/test.js",
      "@@ -99,1 +99,1 @@",
      "-this line does not exist",
      "+this patch cannot apply",
      ""
    ].join("\n");
    return modelResponse(
      request.model,
      JSON.stringify({
        type: "patch",
        diff,
        rationale: "Apply the same invalid patch on every turn."
      })
    );
  }
}

class OverExploringThenWriteProvider implements ModelProvider {
  readonly id = "mock";
  calls = 0;

  isAvailable(): boolean {
    return true;
  }

  async listModels(): Promise<ModelDescriptor[]> {
    return [];
  }

  async complete(request: ProviderRequest): Promise<ProviderResponse> {
    this.calls += 1;
    let content: string;
    if (this.calls === 1) {
      content = JSON.stringify({
        type: "finish",
        summary: "The implementation should add a proof marker.",
        confidence: 0.8
      });
    } else if (this.calls <= 6) {
      content = JSON.stringify({
        type: "tool",
        tool: "read_file",
        args: { path: "test.js" },
        rationale: "Continue inspecting before implementation.",
        expectedEvidence: `Exploration sample ${this.calls - 1}`
      });
    } else if (this.calls === 7) {
      content = JSON.stringify({
        type: "tool",
        tool: "write_file",
        args: {
          path: "phase-guard-proof.txt",
          content: "materialized after bounded exploration\n"
        },
        rationale: "Materialize the implementation before the turn limit.",
        expectedEvidence: "A concrete phase-guard proof file"
      });
    } else {
      content = JSON.stringify({
        type: "finish",
        summary: "Materialized the requested change and verified the tests.",
        confidence: 0.99
      });
    }
    return modelResponse(request.model, content);
  }
}

class PlanAndImplementationProvider implements ModelProvider {
  readonly id = "mock";
  private implementationCalls = 0;

  isAvailable(): boolean {
    return true;
  }

  async listModels(): Promise<ModelDescriptor[]> {
    return [];
  }

  async complete(request: ProviderRequest): Promise<ProviderResponse> {
    const isImplementation = request.messages.some((message) =>
      message.content.includes("Implement the approved software plan")
    );
    if (!isImplementation) {
      return modelResponse(
        request.model,
        JSON.stringify({
          type: "finish",
          summary:
            "Add optimization-tracking.md, document the measured fields, and verify the repository tests.",
          confidence: 0.95
        })
      );
    }
    this.implementationCalls += 1;
    return modelResponse(
      request.model,
      this.implementationCalls === 1
        ? JSON.stringify({
            type: "tool",
            tool: "write_file",
            args: {
              path: "optimization-tracking.md",
              content: "optimization tracking implemented\n"
            },
            rationale: "Implement the approved plan as a concrete artifact.",
            expectedEvidence: "The approved optimization tracking artifact"
          })
        : JSON.stringify({
            type: "finish",
            summary:
              "Implemented optimization-tracking.md and verified the repository tests.",
            confidence: 0.99
          })
    );
  }
}

function modelResponse(model: string, content: string): ProviderResponse {
  return {
    model,
    content,
    usage: {
      inputTokens: 100,
      outputTokens: 50,
      totalCostUsd: 0
    },
    latencyMs: 1,
    finishReason: "stop"
  };
}

function nativeWriteResponse(
  model: string,
  id: string,
  path: string,
  content: string
): ProviderResponse {
  return {
    model,
    content: "",
    toolCalls: [
      {
        id,
        name: "write_file",
        arguments: { path, content }
      }
    ],
    usage: {
      inputTokens: 100,
      outputTokens: 25,
      totalCostUsd: 0
    },
    latencyMs: 1,
    finishReason: "tool_calls"
  };
}

function highRiskPlanningSpec(prompt: string): TaskSpec {
  const now = new Date().toISOString();
  return {
    id: `spec-${Date.now()}`,
    originalPrompt: prompt,
    normalizedGoal: prompt,
    deliverables: ["A concise process-result summary"],
    acceptanceCriteria: ["Both bounded commands complete successfully"],
    constraints: ["Do not modify the workspace"],
    excludedScope: ["Workspace writes"],
    domain: "operations",
    taskType: "planning",
    riskLevel: "high",
    ambiguity: 0,
    confidence: 1,
    expectedRepositoryScope: "none",
    requiredCapabilities: ["process_execution"],
    preferredContext: ["minimal"],
    verification: {
      commands: [],
      requireTests: false,
      requireBuild: false,
      requireLint: false,
      expectedExitCode: 0,
      successCriteria: ["Both commands return exit code zero"]
    },
    clarifications: [],
    requiresConfirmation: false,
    confirmedAt: now,
    createdAt: now
  };
}

function mediumCodeEditingSpec(prompt: string): TaskSpec {
  const now = new Date().toISOString();
  return {
    id: `spec-${Date.now()}`,
    originalPrompt: prompt,
    normalizedGoal: prompt,
    deliverables: ["approval-proof.txt with the requested content"],
    acceptanceCriteria: [
      "approval-proof.txt contains model executed",
      "Repository tests pass"
    ],
    constraints: ["Keep the change inside the attached workspace"],
    excludedScope: ["Package installation", "External network access"],
    domain: "software",
    taskType: "code_editing",
    riskLevel: "medium",
    ambiguity: 0,
    confidence: 1,
    expectedRepositoryScope: "file",
    requiredCapabilities: ["tools", "structured_output"],
    preferredContext: ["workspace_search"],
    verification: {
      commands: [],
      requireTests: true,
      requireBuild: false,
      requireLint: false,
      expectedExitCode: 0,
      successCriteria: ["The requested file exists and tests pass"]
    },
    clarifications: [],
    requiresConfirmation: false,
    confirmedAt: now,
    createdAt: now
  };
}

function testConfig(directory: string): RouterConfig {
  return {
    host: "127.0.0.1",
    port: 43110,
    mobileToken: "test",
    defaultProvider: "mock",
    dataDir: directory,
    mobileRoot: directory,
    runtimeDir: directory,
    maxTaskBudgetUsd: 0.5,
    spendLimits: { dailyUsd: 5, monthlyUsd: 100 },
    models: {
      cheap: "cheap",
      mid: "mid",
      frontier: "frontier",
      judge: "judge"
    }
  };
}

function adaptiveSubscriptionDescriptors(): ModelDescriptor[] {
  return ["routine", "review"].flatMap((base, index) => {
    const descriptor: ModelDescriptor = {
      id: base, provider: "codex", displayName: base,
      supportedReasoningEfforts: ["low", "high"],
      capabilities: { chat: true, tools: true, reasoning: true, vision: false, embeddings: false, fim: false, structuredOutput: true },
      contextWindow: 128_000, maxOutputTokens: 16_000, privacyClass: "confidential",
      pricing: { inputPerMillionUsd: 0.000001, outputPerMillionUsd: 0.000001 },
      enabled: true, health: { available: true, successRate: 1, p50LatencyMs: 0, p95LatencyMs: 0, consecutiveFailures: 0, checkedAt: new Date().toISOString() },
      metadata: { billingMode: "subscription", modelSelection: "explicit" }
    };
    return [descriptor, { ...descriptor, id: `${base}:reasoning-${index ? "high" : "low"}`, baseModelId: base,
      executionSettings: { reasoningEffort: index ? "high" as const : "low" as const } }];
  });
}

function invokeDelegate(runtime: RouterRuntime, task: AgentTask, role: "planner" | "researcher" | "debugger" | "reviewer" | "judge" | "synthesis",
  instruction: string, observations: Array<{ label: string; output: string }>): Promise<ProviderResponse> {
  return (runtime as unknown as { delegate(task: AgentTask, role: string, instruction: string,
    observations: Array<{ label: string; output: string }>, signal: AbortSignal): Promise<ProviderResponse> })
    .delegate(task, role, instruction, observations, new AbortController().signal);
}

function reserveMeasurement(remaining: number): CapacityProviderMeasurement {
  const observedAt = new Date().toISOString();
  return { id: "reserve-measurement", sourceId: "capacity:chatgpt-plus", provider: "openai",
    integrationId: "codex_app_server_status", status: "connected", observedAt,
    windows: [
      { id: "five-hour", kind: "rolling", usedPercent: 1 - remaining, remainingPercent: remaining,
        observedAt, resetsAt: new Date(Date.now() + 3_600_000).toISOString() },
      { id: "weekly", kind: "weekly", usedPercent: 0.1, remainingPercent: 0.9,
        observedAt, resetsAt: new Date(Date.now() + 86_400_000).toISOString() }
    ] };
}

function modelInvocationTask(id: string, workspacePath: string): AgentTask {
  const now = new Date().toISOString();
  return {
    id, prompt: "Keep the request", originalPrompt: "Keep the request", workspacePath,
    status: "running", trustPreset: "read_only", environmentKind: "local_checkout",
    budget: { maxCostUsd: 0.5, maxInputTokens: 100_000, maxOutputTokens: 10_000, maxTurns: 10, maxToolCalls: 20, maxWallTimeMs: 60_000 },
    costUsd: 0, inputTokens: 0, outputTokens: 0, turns: 0, toolCalls: 0, retryCount: 0,
    controllerRole: "controller", activeRoles: ["controller"], createdAt: now, updatedAt: now,
    routePlan: { id: "route", domain: "software", taskType: "repo_qa", riskLevel: "low", strategy: "single_model", modelStrategy: "single_model",
      models: [{ id: "cheap", provider: "mock", role: "primary" }], maxBudgetUsd: 0.5, confidenceTarget: 0.8, contextStrategy: "minimal",
      requiresApproval: false, expectedQuality: 0.8, expectedCostUsd: 0, expectedLatencyMs: 0, rationale: "Test route", candidates: [], shadowCandidates: [], createdAt: now }
  };
}

function approveAll(runtime: RouterRuntime): void {
  const decided = new Set<string>();
  runtime.on("snapshot", (snapshot) => {
    for (const approval of snapshot.approvals) {
      if (approval.status !== "pending" || decided.has(approval.id)) continue;
      decided.add(approval.id);
      queueMicrotask(() => {
        void runtime.decideApproval(approval.id, "approved");
      });
    }
  });
}

function approveNonBatch(runtime: RouterRuntime): void {
  const decided = new Set<string>();
  runtime.on("snapshot", (snapshot) => {
    for (const approval of snapshot.approvals) {
      if (
        approval.status !== "pending" ||
        approval.batchId ||
        decided.has(approval.id)
      ) {
        continue;
      }
      decided.add(approval.id);
      queueMicrotask(() => {
        void runtime.decideApproval(approval.id, "approved");
      });
    }
  });
}

async function waitFor(predicate: () => boolean): Promise<void> {
  // Native process, SQLite, and an active local inference server can briefly
  // exceed 20 seconds when this integration-heavy suite shares a laptop.
  const deadline = Date.now() + 40_000;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error("Timed out waiting for runtime task.");
}

async function writeFailingNodeFixture(directory: string): Promise<void> {
  await writeFile(
    path.join(directory, "package.json"),
    JSON.stringify(
      {
        scripts: {
          test: "node test.js"
        }
      },
      null,
      2
    )
  );
  await writeFile(
    path.join(directory, "value.js"),
    "export const value = 1;\n",
    "utf8"
  );
  await writeFile(
    path.join(directory, "test.js"),
    [
      "const { readFileSync } = require('node:fs');",
      "const source = readFileSync('value.js', 'utf8');",
      "if (!source.includes('value = 2')) {",
      "  console.error('expected 2, received 1');",
      "  process.exit(1);",
      "}",
      "console.log('1 test passed');",
      ""
    ].join("\n"),
    "utf8"
  );
}

async function writePassingNodeFixture(directory: string): Promise<void> {
  await writeFile(
    path.join(directory, "package.json"),
    JSON.stringify(
      {
        scripts: {
          test: "node test.js"
        }
      },
      null,
      2
    )
  );
  await writeFile(
    path.join(directory, "test.js"),
    "console.log('1 test passed');\n",
    "utf8"
  );
}


it("pauses a broken verification runner without asking the model to repair infrastructure", async () => {
  const directory = await mkdtemp(path.join(tmpdir(), "orchize-infrastructure-pause-"));
  const telemetry = await TelemetryStore.open(path.join(directory, "state.sqlite"));
  const task = modelInvocationTask("infrastructure-pause", directory);
  task.status = "queued"; task.outputTokens = 300; task.environmentPath = directory;
  await telemetry.saveTask(task);
  const runtime = new RouterRuntime(testConfig(directory), new MockProvider(), [], telemetry);
  let calls = 0;
  const controller = runtime as unknown as {
    compileAndPlan(task: AgentTask): Promise<void>; prepareEnvironment(task: AgentTask): Promise<void>;
    collectInitialEvidence(task: AgentTask): Promise<unknown[]>; generateAction(): Promise<ProviderResponse>;
    executeAgentTool(): Promise<never>; execute(id: string): Promise<void>;
  };
  controller.compileAndPlan = async () => {};
  controller.prepareEnvironment = async () => {};
  controller.collectInitialEvidence = async () => [];
  controller.generateAction = async () => { calls++; task.turns++;
    return modelResponse("mock-model", JSON.stringify({ type: "tool", tool: "read_file", args: { path: "index.html" }, rationale: "inspect" })); };
  controller.executeAgentTool = async () => { throw new SealedRunnerError("DOCKER_UNAVAILABLE", "Docker output volume could not be verified"); };
  await controller.execute(task.id);
  assert.equal(runtime.getRunDetails(task.id).run.status, "paused");
  assert.equal(calls, 1); assert.equal(task.outputTokens, 300);
  assert.equal(task.environmentPath, directory); assert.equal(task.completedAt, undefined);
  assert.equal(telemetry.listRunEvents(task.id).filter(event => event.type === "verification.infrastructure_paused").length, 1);
  telemetry.close();
});

it("dispatches prompt-only tasks without coding-controller bloat, embedded JSON replan loops, or false read-only file-change rejections", async () => {
  const directory = await mkdtemp(path.join(tmpdir(), "orchize-direct-prompt-"));
  const telemetry = await TelemetryStore.open(path.join(directory, "state.sqlite"));
  let seenMessages: Array<{ role: string; content: string }> = [];
  let seenMaxTokens = 0;
  const provider: ModelProvider & { supportsSubscriptionOnlyExecution(): boolean } = {
    id: "antigravity",
    isAvailable: () => true,
    supportsSubscriptionOnlyExecution: () => true,
    listModels: async () => [
      {
        id: "gemini-3.1-flash-lite",
        provider: "antigravity",
        displayName: "Gemini 3.1 Flash Lite",
        capabilities: {
          chat: true,
          tools: false,
          reasoning: true,
          vision: false,
          embeddings: false,
          fim: false,
          structuredOutput: true
        },
        contextWindow: 128_000,
        maxOutputTokens: 16_384,
        privacyClass: "confidential",
        pricing: { inputPerMillionUsd: 0, outputPerMillionUsd: 0 },
        health: {
          available: true,
          successRate: 1,
          p50LatencyMs: 800,
          p50LatencySource: "measured",
          p95LatencyMs: 1_500,
          consecutiveFailures: 0,
          checkedAt: new Date().toISOString()
        },
        enabled: true,
        metadata: {
          billingMode: "subscription",
          pricingSemantics: "capacity_opportunity_cost",
          modelSelection: "explicit"
        }
      }
    ],
    complete: async (request) => {
      seenMessages = request.messages.map((m) => ({ role: m.role, content: m.content }));
      seenMaxTokens = request.maxTokens ?? 0;
      return modelResponse(
        request.model,
        "# Self-Contained ESM Module Guide\n\nUse `package.json`:\n```json\n{\"type\":\"module\"}\n```\n\nTotal budget check: 120 + 80 = 200."
      );
    }
  };
  const config = testConfig(directory);
  config.spendLimits = { dailyUsd: 0, monthlyUsd: 0 };
  const registry = new ProviderRegistry([provider]);
  await registry.refreshModels();
  const runtime = new RouterRuntime(
    config,
    new RegistryProvider(registry, "antigravity"),
    [],
    telemetry,
    registry,
    () => ({}),
    () => ["antigravity"]
  );
  const task = await runtime.submitTask(
    "Build a self-contained ESM HTML/JS guide showing package.json configuration and a 120 + 80 budget check.",
    {
      workspaceAccess: "none",
      trustPreset: "read_only",
      remoteNetworkApproved: true,
      forcedRoute: { kind: "model", id: "gemini-3.1-flash-lite", provider: "antigravity" },
      budget: { maxCostUsd: 0, maxInputTokens: 64_000, maxOutputTokens: 8_192, maxTurns: 6, maxToolCalls: 8, maxWallTimeMs: 60_000 }
    }
  );
  await waitFor(() => ["completed", "failed"].includes(task.status));
  assert.equal(task.status, "completed", task.error);
  assert.equal(task.turns, 1, "should complete in a single direct turn without replan or read-only rejection");
  assert.ok(seenMaxTokens >= 4_096, `expected >= 4096 maxTokens for direct deliverable, received ${seenMaxTokens}`);
  assert.doesNotMatch(seenMessages[0]?.content ?? "", /You are the controller of a durable coding-agent run/);
  assert.doesNotMatch(seenMessages[1]?.content ?? "", /TASK SPEC:|CONTEXT PLAN:/);
  assert.match(task.result ?? "", /"type":"module"/);
  assert.equal(task.lastVerification?.passed, true);
  telemetry.close();
});


it("dispatches a zero-cash task to a Claude subscription adapter that enforces subscription-only billing, and refuses it when the adapter does not", async () => {
  for (const enforced of [true, false]) {
    const directory = await mkdtemp(path.join(tmpdir(), "orchize-claude-subscription-"));
    const telemetry = await TelemetryStore.open(path.join(directory, "state.sqlite"));
    let calls = 0;
    const provider: ModelProvider & { supportsSubscriptionOnlyExecution(): boolean } = {
      id: "claude",
      isAvailable: () => true,
      supportsSubscriptionOnlyExecution: () => enforced,
      listModels: async () => [{
        id: "sonnet",
        provider: "claude",
        displayName: "Claude subscription · Sonnet",
        capabilities: { chat: true, tools: false, reasoning: true, vision: false, embeddings: false, fim: false, structuredOutput: true },
        contextWindow: 200_000,
        maxOutputTokens: 32_000,
        privacyClass: "confidential",
        pricing: { inputPerMillionUsd: 0, outputPerMillionUsd: 0 },
        health: { available: true, successRate: 1, p50LatencyMs: 800, p50LatencySource: "measured", p95LatencyMs: 1_500, consecutiveFailures: 0, checkedAt: new Date().toISOString() },
        enabled: true,
        metadata: { billingMode: "subscription", pricingSemantics: "capacity_opportunity_cost", modelSelection: "explicit" }
      }],
      complete: async (request) => {
        calls += 1;
        return modelResponse(request.model, "Total budget check: 120 + 80 = 200.");
      }
    };
    const config = testConfig(directory);
    config.spendLimits = { dailyUsd: 0, monthlyUsd: 0 };
    const registry = new ProviderRegistry([provider]);
    await registry.refreshModels();
    const runtime = new RouterRuntime(config, new RegistryProvider(registry, "claude"), [], telemetry, registry, () => ({}), () => ["claude"]);
    const task = await runtime.submitTask("Write one sentence confirming that 120 + 80 = 200.", {
      workspaceAccess: "none",
      trustPreset: "read_only",
      remoteNetworkApproved: true,
      forcedRoute: { kind: "model", id: "sonnet", provider: "claude" },
      budget: { maxCostUsd: 0, maxInputTokens: 64_000, maxOutputTokens: 8_192, maxTurns: 6, maxToolCalls: 8, maxWallTimeMs: 60_000 }
    });
    await waitFor(() => ["completed", "failed", "blocked", "awaiting_approval", "paused"].includes(task.status));
    if (enforced) {
      assert.equal(task.status, "completed", task.error);
      assert.equal(calls, 1);
      assert.equal(task.costUsd, 0);
    } else {
      assert.notEqual(task.status, "completed");
      assert.equal(calls, 0, "a zero price alone must not authorize dispatch");
    }
    telemetry.close();
  }
});

it("fails over cleanly at 1% reserve and mid-task SubscriptionLimitError while tracking live windows per turn", async () => {
  const directory = await mkdtemp(path.join(tmpdir(), "orchize-failover-live-"));
  const telemetry = await TelemetryStore.open(path.join(directory, "telemetry.sqlite"));
  try {
    let codexRemaining = 0.01;
    let agyRemaining = 0.92;
    let codexCalls = 0;
    let agyCalls = 0;
    let liveSyncCalls = 0;

    const subMeta = (remaining: number, pool?: string) => ({
      billingMode: "subscription",
      pricingSemantics: "capacity_opportunity_cost",
      modelSelection: "explicit",
      ...(pool ? { quotaPool: pool } : {}),
      capacityRemainingPercent: remaining,
      fiveHourRemainingPercent: remaining,
      capacityPaceStatus: remaining <= 0.01 ? "exhausted" : "on_pace"
    });
    const subModel = (id: string, provider: string, remaining: number, pool?: string): ModelDescriptor => ({
      id,
      provider,
      displayName: id,
      capabilities: { chat: true, tools: true, reasoning: true, vision: false, embeddings: false, fim: false, structuredOutput: true },
      contextWindow: 128_000,
      maxOutputTokens: 16_384,
      privacyClass: "confidential",
      pricing: { inputPerMillionUsd: remaining <= 0.01 ? 100 : 0.08, outputPerMillionUsd: remaining <= 0.01 ? 100 : 0.08 },
      health: { available: remaining > 0.01, successRate: 1, p50LatencyMs: 200, p95LatencyMs: 400, consecutiveFailures: 0, checkedAt: new Date().toISOString() },
      enabled: remaining > 0.01,
      metadata: subMeta(remaining, pool)
    });

    const codexProvider: ModelProvider = {
      id: "codex",
      isAvailable: () => codexRemaining > 0.01,
      supportsSubscriptionOnlyExecution: () => true,
      listModels: async () => [subModel("codex-subscription-auto", "codex", codexRemaining)],
      complete: async (request) => {
        codexCalls++;
        if (codexRemaining <= 0.2) {
          codexRemaining = 0.005;
          throw new SubscriptionLimitError("codex");
        }
        const res = modelResponse(request.model, "Codex response");
        return { ...res, usage: { ...res.usage, costSource: "subscription_included" } };
      }
    };
    const agyProvider: ModelProvider = {
      id: "antigravity",
      isAvailable: () => agyRemaining > 0.01,
      supportsSubscriptionOnlyExecution: () => true,
      listModels: async () => [subModel("claude-sonnet-5-5-medium", "antigravity", agyRemaining, "claude_gpt")],
      complete: async (request) => {
        agyCalls++;
        agyRemaining = Math.max(0.5, agyRemaining - 0.05);
        const res = modelResponse(request.model, "Antigravity failover deliverable completed");
        return { ...res, usage: { ...res.usage, costSource: "subscription_included" } };
      }
    };

    const registry = new ProviderRegistry([codexProvider, agyProvider]);
    const meas = (provider: "openai" | "google", remaining: number): CapacityProviderMeasurement => ({
      id: `m-${provider}-${remaining}`,
      sourceId: provider === "openai" ? "capacity:chatgpt-plus" : "capacity:google-ai-pro",
      provider,
      integrationId: provider === "openai" ? "codex_app_server_status" : "google_ai_plan_status",
      status: "connected",
      windows: [{ id: provider === "openai" ? "codex:primary" : "five_hour", kind: "rolling", usedPercent: 1 - remaining, remainingPercent: remaining, windowDurationMinutes: 300, observedAt: new Date().toISOString() }],
      observedAt: new Date().toISOString()
    });
    const capacity = new CapacityService(
      telemetry,
      { read: async () => meas("openai", codexRemaining) },
      async () => true,
      { read: async () => meas("google", agyRemaining) },
      async () => true
    );
    const liveSync = async () => {
      liveSyncCalls++;
      await capacity.refreshCodexUsage();
      await capacity.refreshGoogleAiUsage();
      await registry.refreshModels();
    };

    const makeQueuedSubTask = (id: string): AgentTask => {
      const base = modelInvocationTask(id, directory);
      base.status = "queued";
      base.workspaceAccess = "none";
      base.trustPreset = "read_only";
      base.remoteNetworkApproved = true;
      base.prompt = "Summarize what 14 * 12 equals.";
      base.originalPrompt = "Summarize what 14 * 12 equals.";
      base.budget.maxCostUsd = 0;
      base.routePlan = {
        id: `route-${id}`,
        domain: "general",
        taskType: "document_work",
        riskLevel: "low",
        strategy: "single_model",
        modelStrategy: "single_model",
        models: [{ id: "codex-subscription-auto", provider: "codex", role: "primary" }],
        maxBudgetUsd: 0,
        confidenceTarget: 0.7,
        contextStrategy: "minimal",
        requiresApproval: false,
        expectedQuality: 0.85,
        expectedCostUsd: 0,
        expectedLatencyMs: 200,
        rationale: "Initial codex route",
        candidates: [
          {
            id: "codex:codex-subscription-auto",
            strategy: "single_model",
            models: [{ id: "codex-subscription-auto", provider: "codex", role: "primary" }],
            expectedSuccess: 0.85,
            qualityLowerBound: 0.82,
            expectedCostUsd: 0,
            expectedLatencyMs: 200,
            approvalBurden: 0,
            evidenceLevel: "external_benchmark_prior",
            eligible: true,
            rejectionReasons: [],
            utility: 1
          },
          {
            id: "antigravity:claude-sonnet-5-5-medium",
            strategy: "single_model",
            models: [{ id: "claude-sonnet-5-5-medium", provider: "antigravity", role: "primary" }],
            expectedSuccess: 0.85,
            qualityLowerBound: 0.82,
            expectedCostUsd: 0,
            expectedLatencyMs: 200,
            approvalBurden: 0,
            evidenceLevel: "external_benchmark_prior",
            eligible: true,
            rejectionReasons: [],
            utility: 0.9
          }
        ],
        shadowCandidates: [],
        createdAt: new Date().toISOString()
      };
      base.taskSpec = {
        id: `spec-${id}`,
        originalPrompt: base.originalPrompt,
        normalizedGoal: base.originalPrompt,
        deliverables: [base.originalPrompt],
        acceptanceCriteria: [],
        constraints: [],
        excludedScope: [],
        domain: "general",
        taskType: "document_work",
        riskLevel: "low",
        ambiguity: 0,
        confidence: 0.9,
        expectedRepositoryScope: "none",
        requiredCapabilities: [],
        preferredContext: [],
        verification: { commands: [], requireTests: false, requireBuild: false, requireLint: false, expectedExitCode: 0, successCriteria: [] },
        clarifications: [],
        requiresConfirmation: false,
        createdAt: new Date().toISOString()
      };
      base.contextPlan = { id: `ctx-${id}`, taskSpecId: `spec-${id}`, strategies: [], sources: [], tokenBudget: 8_000, rationale: "test", createdAt: new Date().toISOString() };
      return base;
    };

    const config = testConfig(directory);
    config.spendLimits = { dailyUsd: 0, monthlyUsd: 0 };

    // 1. Mid-task SubscriptionLimitError: Codex starts above reserve (0.18), refuses call, fails over to Antigravity
    codexRemaining = 0.18;
    await liveSync();
    const midFailTask = makeQueuedSubTask("mid-limit-failover");
    await telemetry.saveTask(midFailTask);

    // 2. Pre-dispatch 1% reserve: switches to Antigravity before calling Codex complete() at all
    const reserveFailTask = makeQueuedSubTask("pre-reserve-failover");
    await telemetry.saveTask(reserveFailTask);

    const runtime = new RouterRuntime(
      config,
      new RegistryProvider(registry, "codex"),
      [],
      telemetry,
      registry,
      () => ({}),
      () => ["codex", "antigravity"],
      capacity,
      undefined,
      undefined,
      undefined,
      liveSync
    );
    approveAll(runtime);

    const runner = runtime as unknown as { execute(id: string): Promise<void> };
    await runner.execute(midFailTask.id);
    const midResult = runtime.getRunDetails(midFailTask.id);
    assert.equal(midResult.run.status, "completed", midResult.run.error);
    assert.equal(codexCalls, 1);
    assert.equal(agyCalls, 1);
    assert.ok(midResult.events.some((e) => e.type === "model.subscription_refused"));
    assert.ok(midResult.events.some((e) => e.type === "route.provider_fallback" && e.payload.trigger === "usage_limit"));
    assert.ok(midResult.events.some((e) => e.type === "capacity.window_updated"), "live usage window updated after completed turn");

    // Stale-route pre-execution fallback: codex catalog is already exhausted (0.005), replans to Antigravity before dispatch
    codexRemaining = 0.005;
    await runner.execute(reserveFailTask.id);
    const staleResult = runtime.getRunDetails(reserveFailTask.id);
    assert.equal(staleResult.run.status, "completed", staleResult.run.error);
    assert.equal(codexCalls, 1, "stale-route replan switches before dispatching to codex");
    assert.equal(agyCalls, 2);
    assert.ok(staleResult.events.some((e) => e.type === "route.provider_fallback" && e.payload.trigger === "stale_route_replan"));

    // Pre-dispatch 1% reserve fallback: catalog still appears available while reserve check measures 0.01 right before dispatch
    codexRemaining = 0.25;
    await liveSync();
    await registry.refreshProviderModels("codex");
    codexRemaining = 0.01;
    const preReserveTask = makeQueuedSubTask("direct-reserve-failover");
    await telemetry.saveTask(preReserveTask);
    (runtime as unknown as { tasks: Map<string, AgentTask> }).tasks.set(
      preReserveTask.id,
      preReserveTask
    );
    (codexProvider as { isAvailable: () => boolean }).isAvailable = () => true;
    await runner.execute(preReserveTask.id);
    const reserveResult = runtime.getRunDetails(preReserveTask.id);
    assert.equal(reserveResult.run.status, "completed", reserveResult.run.error);
    assert.equal(codexCalls, 1, "reserve check must fail over before dispatching to codex");
    assert.equal(agyCalls, 3);
    assert.ok(reserveResult.events.some((e) => e.type === "route.provider_fallback" && e.payload.trigger === "capacity_reserve"));
    assert.ok(liveSyncCalls >= 3);
  } finally {
    telemetry.close();
  }
});

it("auto-resumes held non-forced tasks via alternate permitted provider and recovers headless queued runs on startup", async () => {
  const directory = await mkdtemp(path.join(tmpdir(), "orchize-autoresume-cross-"));
  const telemetry = await TelemetryStore.open(path.join(directory, "telemetry.sqlite"));
  try {
    const subModel = (id: string, provider: string, available: boolean): ModelDescriptor => ({
      id,
      provider,
      displayName: id,
      capabilities: { chat: true, tools: true, reasoning: true, vision: false, embeddings: false, fim: false, structuredOutput: true },
      contextWindow: 128_000,
      maxOutputTokens: 16_384,
      privacyClass: "confidential",
      pricing: { inputPerMillionUsd: 0.08, outputPerMillionUsd: 0.08 },
      health: { available, successRate: 1, p50LatencyMs: 200, p95LatencyMs: 400, consecutiveFailures: 0, checkedAt: new Date().toISOString() },
      enabled: available,
      metadata: { billingMode: "subscription", pricingSemantics: "capacity_opportunity_cost" }
    });
    const registry = new ProviderRegistry([
      { id: "codex", isAvailable: () => false, listModels: async () => [subModel("codex-subscription-auto", "codex", false)], complete: async () => { throw new Error("codex exhausted"); } },
      { id: "antigravity", isAvailable: () => true, listModels: async () => [subModel("claude-sonnet-5-5-medium", "antigravity", true)], complete: async (r) => modelResponse(r.model, "ok") }
    ]);
    await registry.refreshModels();

    const pausedSwitchable = modelInvocationTask("paused-switchable", directory);
    pausedSwitchable.status = "paused";
    pausedSwitchable.remoteNetworkApproved = true;
    pausedSwitchable.subscriptionReserveHold = { provider: "codex", reason: "reserve", observedAt: new Date(Date.now() - 10_000).toISOString(), blockingWindowIds: ["codex:primary"] };
    await telemetry.saveTask(pausedSwitchable);

    const pausedPinned = modelInvocationTask("paused-pinned", directory);
    pausedPinned.status = "paused";
    pausedPinned.remoteNetworkApproved = true;
    pausedPinned.routingPreferences = { allowedProviders: ["codex"] };
    pausedPinned.subscriptionReserveHold = { provider: "codex", reason: "reserve", observedAt: new Date(Date.now() - 10_000).toISOString(), blockingWindowIds: ["codex:primary"] };
    await telemetry.saveTask(pausedPinned);

    const queuedHeadless = modelInvocationTask("queued-headless", directory);
    queuedHeadless.status = "queued";
    await telemetry.saveTask(queuedHeadless);

    const orphanedWait = modelInvocationTask("orphaned-wait", directory);
    orphanedWait.status = "waiting_for_approval";
    await telemetry.saveTask(orphanedWait);

    const runtime = new RouterRuntime(
      testConfig(directory),
      new RegistryProvider(registry, "codex"),
      [],
      telemetry,
      registry,
      () => ({}),
      () => ["codex", "antigravity"]
    );
    const executedIds: string[] = [];
    (runtime as unknown as { execute(id: string): Promise<void> }).execute = async (id) => { executedIds.push(id); };

    const agyMeasurement: CapacityProviderMeasurement = {
      id: "agy-ready",
      sourceId: "capacity:google-ai-pro",
      provider: "google",
      integrationId: "google_ai_plan_status",
      status: "connected",
      windows: [{ id: "five_hour", kind: "rolling", usedPercent: 0.05, remainingPercent: 0.95, windowDurationMinutes: 300, observedAt: new Date().toISOString() }],
      observedAt: new Date().toISOString()
    };
    const resumed = await runtime.resumeSubscriptionCapacity(agyMeasurement);
    assert.equal(resumed, 1);
    assert.equal(runtime.getRunDetails("paused-switchable").run.status, "queued");
    assert.equal(runtime.getRunDetails("paused-switchable").run.routePlan, undefined, "stale route plan cleared for failover replan");
    assert.equal(runtime.getRunDetails("paused-pinned").run.status, "paused", "pinned single-provider task stays paused");
    assert.ok(telemetry.listRunEvents("paused-switchable").some((e) => e.type === "capacity.failover_resumed"));

    const recoveredCount = runtime.recoverRuns();
    assert.ok(recoveredCount >= 2, "recovers queued and orphaned waiting runs on headless startup");
    await waitFor(() => executedIds.includes("orphaned-wait"));
    assert.ok(executedIds.includes("queued-headless"));
    assert.equal(executedIds.includes("paused-pinned"), false);
  } finally {
    telemetry.close();
  }
});

it("does not mark unchecked prose as passing verification or accepted capacity outcome", async () => {
  const directory = await mkdtemp(path.join(tmpdir(), "orchize-unchecked-prose-"));
  const telemetry = await TelemetryStore.open(path.join(directory, "telemetry.sqlite"));
  try {
    const capacity = new CapacityService(telemetry);
    await capacity.upsertSource({
      id: "capacity:mock-sub",
      name: "Mock Subscription",
      kind: "subscription_seat",
      integrationMode: "manual_import",
      provider: "mock",
      monthlyCostUsd: 0,
      quotaUnit: "tasks",
      allowedTaskTypes: ["document_work", "planning"],
      domains: ["general", "business"],
      paidBy: "user",
      privacyClass: "workspace",
      humanInLoopRequired: false
    });
    const provider: ModelProvider = {
      id: "mock",
      isAvailable: () => true,
      listModels: async () => [],
      complete: async (request) =>
        modelResponse(request.model, "Paris is the capital of Germany.")
    };
    const runtime = new RouterRuntime(
      testConfig(directory),
      provider,
      [],
      telemetry,
      undefined,
      () => ({}),
      () => ["mock"],
      capacity
    );
    approveAll(runtime);

    const task = await runtime.submitTask("State the capital of Germany in one sentence.", {
      workspaceAccess: "none",
      trustPreset: "read_only",
      remoteNetworkApproved: true,
      forcedRoute: { kind: "model", id: "cheap" }
    });
    await waitFor(() => ["completed", "failed"].includes(task.status));

    assert.equal(task.status, "completed", task.error);
    assert.equal(task.lastVerification?.passed, false);
    assert.equal(task.lastVerification?.availableChecks, 0);
    assert.match(
      task.lastVerification?.summary ?? "",
      /No deterministic canary checks applied/i
    );
    const observations = telemetry.listCapacityUsageObservations(10);
    assert.equal(observations.length, 1);
    assert.equal(observations[0]?.outcome, "completed");
    assert.equal(observations[0]?.metadata?.verificationPassed, false);
  } finally {
    telemetry.close();
  }
});

it("isolates effort estimation from unrelated active workspaces", async () => {
  const { EffortEstimator, workspaceEnvironmentSignals } = await import(
    "../effort/effort-estimator.js"
  );
  const directory = await mkdtemp(path.join(tmpdir(), "orchize-ws-isolation-"));
  const dirA = await mkdtemp(path.join(directory, "repo-a-"));
  const dirB = await mkdtemp(path.join(directory, "repo-b-"));
  const telemetry = await TelemetryStore.open(path.join(directory, "telemetry.sqlite"));
  const now = new Date().toISOString();
  try {
    const workspaceA = {
      id: "ws-a",
      name: "Large Active Workspace",
      path: dirA,
      kind: "folder" as const,
      scope: "folder" as const,
      source: "desktop" as const,
      status: "available" as const,
      isActive: true,
      languages: ["TypeScript", "Python", "Go"],
      manifests: ["package.json", "tsconfig.json", "pyproject.toml", "go.mod"],
      commands: [],
      fileCount: 500,
      scanLimitReached: false,
      sensitiveFileCount: 0,
      attachedAt: now,
      lastOpenedAt: now,
      lastInspectedAt: now
    };
    const workspaceB = {
      id: "ws-b",
      name: "Tiny Target Workspace",
      path: dirB,
      kind: "folder" as const,
      scope: "folder" as const,
      source: "desktop" as const,
      status: "available" as const,
      isActive: false,
      languages: ["TypeScript"],
      manifests: ["package.json"],
      commands: [],
      fileCount: 3,
      scanLimitReached: false,
      sensitiveFileCount: 0,
      attachedAt: now,
      lastOpenedAt: now,
      lastInspectedAt: now
    };
    await telemetry.saveWorkspace(workspaceA, true);
    await telemetry.saveWorkspace(workspaceB, false);

    const provider: ModelProvider = {
      id: "mock",
      isAvailable: () => true,
      listModels: async () => [],
      complete: async (request) => {
        const expectsControllerJson =
          Boolean(request.tools?.length) ||
          request.messages.some((m) => m.content.includes('"type": "finish"'));
        return modelResponse(
          request.model,
          expectsControllerJson
            ? JSON.stringify({
                type: "finish",
                summary:
                  "The target repository contains 3 files in a single TypeScript package."
              })
            : "Summary complete: 2 + 2 = 4."
        );
      }
    };
    const runtime = new RouterRuntime(testConfig(directory), provider, [], telemetry);
    approveAll(runtime);

    const promptOnlyTask = await runtime.submitTask(
      "Draft a short memo comparing FIFO and LRU caching.",
      {
        workspaceAccess: "none",
        trustPreset: "read_only",
        remoteNetworkApproved: true,
        forcedRoute: { kind: "model", id: "cheap" }
      }
    );
    await waitFor(() =>
      ["completed", "failed", "awaiting_spec_confirmation"].includes(
        promptOnlyTask.status
      )
    );
    assert.equal(promptOnlyTask.status, "completed", promptOnlyTask.error);
    const expectedNoWorkspace = new EffortEstimator().estimate(
      promptOnlyTask.originalPrompt,
      promptOnlyTask.taskSpec!,
      undefined
    );
    assert.doesNotMatch(
      promptOnlyTask.effortEstimate?.rationale ?? "",
      /500 workspace files/
    );
    assert.equal(
      promptOnlyTask.effortEstimate?.expectedOutputTokens,
      expectedNoWorkspace.expectedOutputTokens
    );
    assert.equal(
      promptOnlyTask.effortEstimate?.difficultyScore,
      expectedNoWorkspace.difficultyScore
    );

    const targetedTask = await runtime.submitTask(
      "Inspect the repository architecture and summarize the layout; done when summarized. Do not edit files.",
      {
        workspaceAccess: "selected",
        workspacePath: dirB,
        trustPreset: "read_only",
        remoteNetworkApproved: true,
        forcedRoute: { kind: "model", id: "cheap" }
      }
    );
    await waitFor(() =>
      ["completed", "failed", "awaiting_spec_confirmation"].includes(
        targetedTask.status
      )
    );
    assert.equal(targetedTask.status, "completed", targetedTask.error);
    const expectedWorkspaceB = new EffortEstimator().estimate(
      targetedTask.originalPrompt,
      targetedTask.taskSpec!,
      workspaceEnvironmentSignals(workspaceB)
    );
    const unexpectedWorkspaceA = new EffortEstimator().estimate(
      targetedTask.originalPrompt,
      targetedTask.taskSpec!,
      workspaceEnvironmentSignals(workspaceA)
    );
    assert.match(
      targetedTask.effortEstimate?.rationale ?? "",
      /3 workspace files/
    );
    assert.doesNotMatch(
      targetedTask.effortEstimate?.rationale ?? "",
      /500 workspace files/
    );
    assert.equal(
      targetedTask.effortEstimate?.expectedOutputTokens,
      expectedWorkspaceB.expectedOutputTokens
    );
    assert.notEqual(
      targetedTask.effortEstimate?.expectedOutputTokens,
      unexpectedWorkspaceA.expectedOutputTokens
    );
  } finally {
    telemetry.close();
  }
});

it("does not stall task completion on slow post-turn liveCapacitySync while racing warm pre-route sync with 60s maxAgeMs", async () => {
  const directory = await mkdtemp(path.join(tmpdir(), "orchize-latency-sync-"));
  const telemetry = await TelemetryStore.open(path.join(directory, "telemetry.sqlite"));
  try {
    const now = new Date().toISOString();
    const codexModel: ModelDescriptor = {
      id: "codex-subscription-auto",
      provider: "codex",
      displayName: "Codex Auto",
      capabilities: {
        chat: true,
        tools: true,
        reasoning: true,
        vision: false,
        embeddings: false,
        fim: false,
        structuredOutput: true
      },
      contextWindow: 128_000,
      maxOutputTokens: 16_384,
      privacyClass: "confidential",
      pricing: { inputPerMillionUsd: 0.08, outputPerMillionUsd: 0.08 },
      health: {
        available: true,
        successRate: 1,
        p50LatencyMs: 50,
        p95LatencyMs: 100,
        consecutiveFailures: 0,
        checkedAt: now
      },
      enabled: true,
      metadata: {
        billingMode: "subscription",
        pricingSemantics: "capacity_opportunity_cost",
        modelSelection: "provider_managed"
      }
    };
    const registry = new ProviderRegistry([
      {
        id: "codex",
        isAvailable: () => true,
        supportsSubscriptionOnlyExecution: () => true,
        listModels: async () => [codexModel],
        complete: async (req) => ({
          ...modelResponse(req.model, "Fast response"),
          usage: {
            inputTokens: 10,
            outputTokens: 5,
            totalCostUsd: 0,
            costSource: "subscription_included"
          }
        })
      }
    ]);
    await registry.refreshModels();

    const capacity = new CapacityService(
      telemetry,
      {
        read: async (sourceId) => ({
          id: "codex-healthy",
          sourceId: sourceId ?? "capacity:chatgpt-plus",
          provider: "openai",
          integrationId: "codex_app_server_status",
          status: "connected",
          windows: [
            {
              id: "codex:primary",
              kind: "rolling",
              usedPercent: 0.1,
              remainingPercent: 0.9,
              windowDurationMinutes: 300,
              observedAt: new Date().toISOString()
            }
          ],
          observedAt: new Date().toISOString()
        })
      },
      async () => true
    );
    await capacity.refreshCodexUsage();

    const syncCalls: Array<{ maxAgeMs?: number }> = [];
    const releaseResolvers: Array<() => void> = [];
    let settledSyncCalls = 0;
    const slowLiveSync = async (options?: { providers?: string[]; maxAgeMs?: number }) => {
      syncCalls.push({ maxAgeMs: options?.maxAgeMs });
      await new Promise<void>((resolve) => {
        const timer = setTimeout(() => {
          settledSyncCalls++;
          resolve();
        }, 3_000);
        timer.unref?.();
        releaseResolvers.push(() => {
          clearTimeout(timer);
          resolve();
        });
      });
    };

    const task = modelInvocationTask("slow-sync-nonblocking", directory);
    task.status = "queued";
    task.workspaceAccess = "none";
    task.trustPreset = "read_only";
    task.remoteNetworkApproved = true;
    task.prompt = "Explain caching briefly.";
    task.originalPrompt = "Explain caching briefly.";
    task.budget.maxCostUsd = 0;
    task.routePlan = undefined;
    await telemetry.saveTask(task);

    const config = testConfig(directory);
    config.spendLimits = { dailyUsd: 0, monthlyUsd: 0 };
    const runtime = new RouterRuntime(
      config,
      new RegistryProvider(registry, "codex"),
      [],
      telemetry,
      registry,
      () => ({}),
      () => ["codex"],
      capacity,
      undefined,
      undefined,
      undefined,
      slowLiveSync
    );
    approveAll(runtime);

    const startedMs = performance.now();
    const runner = runtime as unknown as { execute(id: string): Promise<void> };
    await runner.execute(task.id);
    const elapsedMs = performance.now() - startedMs;

    const details = runtime.getRunDetails(task.id);
    assert.equal(details.run.status, "completed", details.run.error);
    assert.equal(syncCalls[0]?.maxAgeMs, 60_000, "healthy >5% measurement uses 60s pre-route maxAgeMs");
    assert.equal(syncCalls[1]?.maxAgeMs, 0, "post-turn sync requests fresh update");
    // Pre-route bounded at 200ms + post-turn bounded at 50ms => completes well before either 3s sync resolves.
    assert.equal(settledSyncCalls, 0, "execute() must return before slow pre-route/post-turn syncs resolve");
    assert.ok(elapsedMs < 2_500, `expected bounded pre-route/post-turn sync (< 2500ms), got ${Math.round(elapsedMs)}ms`);
    for (const release of releaseResolvers) release();
  } finally {
    telemetry.close();
  }
});

it("RouterRuntime bounds slow pre-route sync when one subscription is healthy (>5%) and the other is above the 1% hard reserve", async () => {
  const directory = await mkdtemp(path.join(tmpdir(), "orchize-cross-cautious-sync-"));
  const telemetry = await TelemetryStore.open(path.join(directory, "telemetry.sqlite"));
  try {
    const now = new Date().toISOString();
    const codexModel: ModelDescriptor = {
      id: "codex-subscription-auto",
      provider: "codex",
      displayName: "Codex Auto",
      capabilities: { chat: true, tools: true, reasoning: true, vision: false, embeddings: false, fim: false, structuredOutput: true },
      contextWindow: 400_000,
      maxOutputTokens: 32_000,
      privacyClass: "confidential",
      pricing: { inputPerMillionUsd: 0.25, outputPerMillionUsd: 0.25 },
      health: { available: true, successRate: 1, p50LatencyMs: 250, p95LatencyMs: 500, consecutiveFailures: 0, checkedAt: now },
      enabled: true,
      metadata: {
        billingMode: "subscription",
        pricingSemantics: "capacity_opportunity_cost",
        modelSelection: "provider_managed"
      }
    };
    const agyModel: ModelDescriptor = {
      id: "gemini-4-neon-low",
      provider: "antigravity",
      displayName: "Gemini 4 Neon Low",
      capabilities: { chat: true, tools: true, reasoning: true, vision: false, embeddings: false, fim: false, structuredOutput: true },
      contextWindow: 1_000_000,
      maxOutputTokens: 64_000,
      privacyClass: "confidential",
      pricing: { inputPerMillionUsd: 1.5, outputPerMillionUsd: 1.5 },
      health: { available: true, successRate: 1, p50LatencyMs: 250, p95LatencyMs: 500, consecutiveFailures: 0, checkedAt: now },
      enabled: true,
      metadata: {
        billingMode: "subscription",
        pricingSemantics: "capacity_opportunity_cost"
      }
    };
    const registry = new ProviderRegistry([
      {
        id: "codex",
        isAvailable: () => true,
        supportsSubscriptionOnlyExecution: () => true,
        listModels: async () => [codexModel],
        complete: async (req) => ({
          ...modelResponse(req.model, "Fast response"),
          usage: {
            inputTokens: 10,
            outputTokens: 5,
            totalCostUsd: 0,
            costSource: "subscription_included"
          }
        })
      },
      {
        id: "antigravity",
        isAvailable: () => true,
        supportsSubscriptionOnlyExecution: () => true,
        listModels: async () => [agyModel],
        complete: async (req) => ({
          ...modelResponse(req.model, "Gemini response"),
          usage: {
            inputTokens: 10,
            outputTokens: 5,
            totalCostUsd: 0,
            costSource: "subscription_included"
          }
        })
      }
    ]);
    await registry.refreshModels();

    const capacity = new CapacityService(
      telemetry,
      {
        read: async (sourceId) => ({
          id: "codex-healthy",
          sourceId: sourceId ?? "capacity:chatgpt-plus",
          provider: "openai",
          integrationId: "codex_app_server_status",
          status: "connected",
          windows: [
            {
              id: "codex:primary",
              kind: "rolling",
              usedPercent: 0.2,
              remainingPercent: 0.8,
              windowDurationMinutes: 300,
              observedAt: new Date().toISOString()
            }
          ],
          observedAt: new Date().toISOString()
        })
      },
      async () => true,
      {
        read: async (sourceId) => ({
          id: "agy-cautious",
          sourceId: sourceId ?? "capacity:google-ai-pro",
          provider: "google",
          integrationId: "google_ai_plan_status",
          status: "connected",
          windows: [
            {
              id: "google:gemini",
              kind: "weekly",
              usedPercent: 0.975,
              remainingPercent: 0.025,
              windowDurationMinutes: 10080,
              observedAt: new Date().toISOString()
            }
          ],
          pools: [
            {
              id: "gemini",
              name: "Gemini Models",
              minRemainingPercent: 0.025,
              windows: [
                {
                  id: "google:gemini:weekly",
                  kind: "weekly",
                  usedPercent: 0.975,
                  remainingPercent: 0.025,
                  windowDurationMinutes: 10080,
                  observedAt: new Date().toISOString()
                }
              ]
            }
          ],
          observedAt: new Date().toISOString()
        })
      },
      async () => true
    );
    await Promise.all([capacity.refreshCodexUsage(), capacity.refreshGoogleAiUsage()]);

    const syncCalls: Array<{ maxAgeMs?: number }> = [];
    const releaseResolvers: Array<() => void> = [];
    let settledSyncCalls = 0;
    const slowLiveSync = async (options?: { providers?: string[]; maxAgeMs?: number }) => {
      syncCalls.push({ maxAgeMs: options?.maxAgeMs });
      await new Promise<void>((resolve) => {
        const timer = setTimeout(() => {
          settledSyncCalls++;
          resolve();
        }, 3_000);
        timer.unref?.();
        releaseResolvers.push(() => {
          clearTimeout(timer);
          resolve();
        });
      });
    };

    const task = modelInvocationTask("cross-cautious-sync-nonblocking", directory);
    task.status = "queued";
    task.workspaceAccess = "none";
    task.trustPreset = "read_only";
    task.remoteNetworkApproved = true;
    task.prompt = "Explain caching briefly.";
    task.originalPrompt = "Explain caching briefly.";
    task.budget.maxCostUsd = 0;
    task.routePlan = undefined;
    await telemetry.saveTask(task);

    const config = testConfig(directory);
    config.spendLimits = { dailyUsd: 0, monthlyUsd: 0 };
    const runtime = new RouterRuntime(
      config,
      new RegistryProvider(registry, "codex"),
      [],
      telemetry,
      registry,
      () => ({}),
      () => ["codex", "antigravity"],
      capacity,
      undefined,
      undefined,
      undefined,
      slowLiveSync
    );
    approveAll(runtime);

    const startedMs = performance.now();
    const runner = runtime as unknown as { execute(id: string): Promise<void> };
    await runner.execute(task.id);
    const elapsedMs = performance.now() - startedMs;

    const details = runtime.getRunDetails(task.id);
    assert.equal(details.run.status, "completed", details.run.error);
    assert.equal(syncCalls[0]?.maxAgeMs, 10_000, "cautious (1%,5%] band still requests 10s background maxAgeMs");
    assert.equal(settledSyncCalls, 0, "execute() must return before slow pre-route/post-turn syncs resolve");
    assert.ok(elapsedMs < 2_500, `expected bounded pre-route/post-turn sync (< 2500ms), got ${Math.round(elapsedMs)}ms`);
    for (const release of releaseResolvers) release();
  } finally {
    telemetry.close();
  }
});

it("wires multi-signal context, continuation warmModelKeys, correction escalation, and empirical priors into route planning", async () => {
  const directory = await mkdtemp(path.join(tmpdir(), "orchize-multisignal-runtime-"));
  await writeFile(path.join(directory, "app.ts"), "export const v = 1;\n", "utf8");
  const telemetry = await TelemetryStore.open(path.join(directory, "telemetry.sqlite"));
  try {
    const now = new Date().toISOString();
    const warmOpenAi: ModelDescriptor = {
      id: "gpt-5.4",
      provider: "openai",
      displayName: "GPT 5.4",
      capabilities: { chat: true, tools: true, reasoning: true, vision: false, embeddings: false, fim: false, structuredOutput: true },
      contextWindow: 128_000,
      maxOutputTokens: 16_384,
      privacyClass: "confidential",
      pricing: { inputPerMillionUsd: 0.6, outputPerMillionUsd: 1.8 },
      health: { available: true, successRate: 1, p50LatencyMs: 200, p95LatencyMs: 400, consecutiveFailures: 0, checkedAt: now },
      enabled: true
    };
    const coldAnthropic: ModelDescriptor = {
      id: "claude-haiku-cold",
      provider: "anthropic",
      displayName: "Claude Haiku Cold",
      capabilities: { chat: true, tools: true, reasoning: true, vision: false, embeddings: false, fim: false, structuredOutput: true },
      contextWindow: 128_000,
      maxOutputTokens: 16_384,
      privacyClass: "confidential",
      pricing: { inputPerMillionUsd: 0.35, outputPerMillionUsd: 1.0 },
      health: { available: true, successRate: 1, p50LatencyMs: 200, p95LatencyMs: 400, consecutiveFailures: 0, checkedAt: now },
      enabled: true
    };
    const makeProfile = (modelOrPanel: string, taskType: TaskSpec["taskType"], medianCostUsd: number) => ({
      id: `prof:${taskType}:${modelOrPanel}`,
      name: `${taskType}:${modelOrPanel}`,
      taskType,
      capabilityDomains: [],
      modelOrPanel,
      strategy: "single_model" as const,
      harnessVersion: "v1",
      sampleSize: 10,
      averageScore: 0.9,
      successRate: 0.9,
      successLowerBound: 0.9,
      averageCostUsd: medianCostUsd,
      medianCostUsd,
      averageLatencyMs: 250,
      p50LatencyMs: 250,
      p95LatencyMs: 400,
      capabilityPerDollar: Math.round((0.9 / medianCostUsd) * 100) / 100,
      usableByRouter: true,
      evidenceSource: "functional_v2" as const,
      qualificationStatus: "qualified" as const,
      updatedAt: now
    });
    telemetry.listBenchmarkProfiles = () => [
      makeProfile("openai:gpt-5.4", "extraction_classification", 0.008),
      makeProfile("anthropic:claude-haiku-cold", "extraction_classification", 0.005),
      makeProfile("openai:gpt-5.4", "document_work", 0.008),
      makeProfile("anthropic:claude-haiku-cold", "document_work", 0.005),
      makeProfile("openai:gpt-5.4", "code_editing", 0.008),
      makeProfile("anthropic:claude-haiku-cold", "code_editing", 0.005)
    ];

    const openaiProvider: ModelProvider = {
      id: "openai",
      isAvailable: () => true,
      listModels: async () => [warmOpenAi],
      complete: async (request) =>
        modelResponse(request.model, request.tools?.length
          ? JSON.stringify({ type: "finish", summary: "Reviewed app.ts cleanly." })
          : "Extracted fields cleanly.")
    };
    const anthropicProvider: ModelProvider = {
      id: "anthropic",
      isAvailable: () => true,
      listModels: async () => [coldAnthropic],
      complete: async (request) =>
        modelResponse(request.model, request.tools?.length
          ? JSON.stringify({ type: "tool", tool: "write_file", args: { path: "app.ts", content: "export const v = 2;\n" }, rationale: "update", expectedEvidence: "written" })
          : "Cold model answer.")
    };
    let writeDone = false;
    const registry = new ProviderRegistry([
      openaiProvider,
      {
        ...anthropicProvider,
        complete: async (request) => {
          if (request.tools?.length && !writeDone) {
            writeDone = true;
            return modelResponse(request.model, JSON.stringify({ type: "tool", tool: "write_file", args: { path: "app.ts", content: "export const v = 2;\n" }, rationale: "update", expectedEvidence: "written" }));
          }
          if (request.tools?.length || request.messages.some((m) => m.content.includes('"type":"finish"'))) {
            return modelResponse(request.model, JSON.stringify({ type: "finish", summary: "Updated app.ts and verified." }));
          }
          return modelResponse(request.model, "Cold model answer.");
        }
      }
    ]);
    await registry.refreshModels();

    const runtime = new RouterRuntime(
      testConfig(directory),
      new RegistryProvider(registry, "openai"),
      [],
      telemetry,
      registry,
      () => ({}),
      () => ["openai", "anthropic"]
    );
    approveAll(runtime);

    // 1. Frozen forcedRoute skips adaptive routingSignals and records a model charge for warm follow-up affinity
    const longPrompt = "Classify and extract fields from these entries:\n" + "entry ".repeat(2_000);
    const parent = await runtime.submitTask(longPrompt, {
      workspaceAccess: "none",
      trustPreset: "read_only",
      remoteNetworkApproved: true,
      forcedRoute: { kind: "model", provider: "openai", id: "gpt-5.4" }
    });
    await waitFor(() => ["completed", "failed"].includes(parent.status));
    assert.equal(parent.status, "completed", parent.error);
    const parentRouteEvent = telemetry.listRunEvents(parent.id).find((e) => e.type === "route.selected");
    assert.equal(parentRouteEvent?.payload.routingSignals, undefined, "forced route must skip adaptive routingSignals");

    // 2. Continuation picks up parent warmModelKeys + turnCount > 1 + correction escalation (priorTurnFailed)
    const followup = await runtime.continueTask(parent.id, {
      message: "Actually that's wrong, try again and extract the fields.",
      includeResult: true,
      clientRequestId: "followup-warm-request-0001"
    });
    await waitFor(() => ["completed", "failed"].includes(followup.status));
    assert.equal(followup.status, "completed", followup.error);
    assert.equal(followup.routePlan?.models[0]?.provider, "openai", "warm session stickiness preserves openai:gpt-5.4 over cheaper cold anthropic");
    const followupWarmCand = followup.routePlan?.candidates.find((c) => c.models[0]?.provider === "openai");
    const followupColdCand = followup.routePlan?.candidates.find((c) => c.models[0]?.provider === "anthropic");
    assert.equal(followupWarmCand?.costBreakdown?.switchingCostUsd, 0);
    assert.ok((followupColdCand?.costBreakdown?.switchingCostUsd ?? 0) > 0);
    const followupSignals = telemetry.listRunEvents(followup.id).find((e) => e.type === "route.selected")?.payload.routingSignals as Record<string, unknown> | undefined;
    assert.equal(followupSignals?.turnCount, 2);
    assert.equal(followupSignals?.priorTurnFailed, true);
    assert.equal(followupSignals?.hasToolSchemas, false);
    assert.equal(followupSignals?.authorityRisk, "read_only");
    assert.ok(Number(followupSignals?.cacheSwitchPenaltyUsd ?? 0) > 0);

    // 3. Selected workspace task sets toolsCount = 4, code_tool_use bucket, and reversible_write authorityRisk
    const workspaceTask = await runtime.submitTask("Update v = 2 in app.ts", {
      workspaceAccess: "selected",
      workspacePath: directory,
      trustPreset: "workspace_write",
      environmentKind: "snapshot",
      integrationMode: "none",
      remoteNetworkApproved: true
    });
    await waitFor(() => ["completed", "failed"].includes(workspaceTask.status));
    assert.equal(workspaceTask.status, "completed", workspaceTask.error);
    const wsSignals = telemetry.listRunEvents(workspaceTask.id).find((e) => e.type === "route.selected")?.payload.routingSignals as Record<string, unknown> | undefined;
    assert.equal(wsSignals?.capabilityBucket, "code_tool_use");
    assert.equal(wsSignals?.authorityRisk, "reversible_write");
    assert.equal(wsSignals?.hasToolSchemas, true);
    assert.equal(wsSignals?.toolCount, 4);

    // 4. Empirical gateway observations steer cold task away from failing anthropic:claude-haiku-cold to openai:gpt-5.4
    for (let i = 0; i < 6; i++) {
      await telemetry.saveGatewayObservation({
        id: `obs-anth-fail-${i}`,
        source: "gateway",
        mode: "route",
        endpoint: "/v1/chat/completions",
        executedModel: "claude-haiku-cold",
        provider: "anthropic",
        taskType: "extraction_classification",
        domain: "general",
        riskLevel: "low",
        inputTokens: 100,
        outputTokens: 50,
        totalCostUsd: 0.005,
        latencyMs: 250,
        status: "failed",
        timestamp: now
      });
    }
    for (let i = 0; i < 3; i++) {
      await telemetry.saveGatewayObservation({
        id: `obs-openai-pass-${i}`,
        source: "gateway",
        mode: "route",
        endpoint: "/v1/chat/completions",
        executedModel: "gpt-5.4",
        provider: "openai",
        taskType: "extraction_classification",
        domain: "general",
        riskLevel: "low",
        inputTokens: 100,
        outputTokens: 50,
        totalCostUsd: 0.008,
        latencyMs: 200,
        status: "completed",
        timestamp: now
      });
    }
    const steeredTask = await runtime.submitTask("Classify these short notes into tags.", {
      workspaceAccess: "none",
      trustPreset: "read_only",
      remoteNetworkApproved: true
    });
    await waitFor(() => ["completed", "failed"].includes(steeredTask.status));
    assert.equal(steeredTask.status, "completed", steeredTask.error);
    assert.equal(steeredTask.routePlan?.models[0]?.provider, "openai", "empirical failures on anthropic steer cold task to openai");
  } finally {
    telemetry.close();
  }
});

it("invalidates cached subscription quota measurement immediately on SubscriptionLimitError before fallback", async () => {
  const directory = await mkdtemp(path.join(tmpdir(), "orchize-limit-cache-invalidation-"));
  const telemetry = await TelemetryStore.open(path.join(directory, "telemetry.sqlite"));
  try {
    let codexRemaining = 0.5;
    let codexReads = 0;
    let codexCalls = 0;
    let agyCalls = 0;
    const now = new Date().toISOString();
    const subModel = (id: string, provider: string): ModelDescriptor => ({
      id,
      provider,
      displayName: id,
      capabilities: { chat: true, tools: true, reasoning: true, vision: false, embeddings: false, fim: false, structuredOutput: true },
      contextWindow: 128_000,
      maxOutputTokens: 16_384,
      privacyClass: "confidential",
      pricing: { inputPerMillionUsd: 0.05, outputPerMillionUsd: 0.05 },
      health: { available: true, successRate: 1, p50LatencyMs: 100, p95LatencyMs: 200, consecutiveFailures: 0, checkedAt: now },
      enabled: true,
      metadata: { billingMode: "subscription", pricingSemantics: "capacity_opportunity_cost" }
    });
    const registry = new ProviderRegistry([
      {
        id: "codex",
        isAvailable: () => codexRemaining > 0.01,
        supportsSubscriptionOnlyExecution: () => true,
        listModels: async () => [subModel("codex-subscription-auto", "codex")],
        complete: async () => {
          codexCalls++;
          codexRemaining = 0.005;
          throw new SubscriptionLimitError("codex");
        }
      },
      {
        id: "antigravity",
        isAvailable: () => true,
        supportsSubscriptionOnlyExecution: () => true,
        listModels: async () => [subModel("claude-sonnet-5-5-medium", "antigravity")],
        complete: async (request) => {
          agyCalls++;
          const res = modelResponse(request.model, "Fallback answer after cache invalidation");
          return { ...res, usage: { ...res.usage, totalCostUsd: 0, costSource: "subscription_included" as const } };
        }
      }
    ]);
    await registry.refreshModels();

    const capacity = new CapacityService(
      telemetry,
      {
        read: async () => {
          codexReads++;
          return {
            id: `codex-read-${codexReads}`,
            sourceId: "capacity:chatgpt-plus",
            provider: "openai",
            integrationId: "codex_app_server_status",
            status: "connected",
            windows: [{ id: "codex:primary", kind: "rolling", usedPercent: 1 - codexRemaining, remainingPercent: codexRemaining, windowDurationMinutes: 300, observedAt: new Date().toISOString() }],
            observedAt: new Date().toISOString()
          };
        }
      },
      async () => true,
      {
        read: async () => ({
          id: "agy-read",
          sourceId: "capacity:google-ai-pro",
          provider: "google",
          integrationId: "google_ai_plan_status",
          status: "connected",
          windows: [{ id: "five_hour", kind: "rolling", usedPercent: 0.1, remainingPercent: 0.9, windowDurationMinutes: 300, observedAt: new Date().toISOString() }],
          observedAt: new Date().toISOString()
        })
      },
      async () => true
    );
    capacity.setReserveCachePolicy({ maxAgeMs: 60_000 });
    await capacity.refreshCodexUsage();
    assert.equal(codexReads, 1);

    const invalidatedProviders: string[] = [];
    const originalInvalidate = capacity.invalidateSubscriptionCache.bind(capacity);
    capacity.invalidateSubscriptionCache = (providerId) => {
      invalidatedProviders.push(providerId);
      originalInvalidate(providerId);
    };

    const task = modelInvocationTask("limit-cache-invalidation", directory);
    task.status = "queued";
    task.workspaceAccess = "none";
    task.trustPreset = "read_only";
    task.remoteNetworkApproved = true;
    task.budget.maxCostUsd = 0;
    task.routePlan!.confidenceTarget = 0.6;
    task.routePlan!.models = [{ id: "codex-subscription-auto", provider: "codex", role: "primary" }];
    task.routePlan!.candidates = [
      {
        id: "codex:codex-subscription-auto",
        strategy: "single_model",
        models: [{ id: "codex-subscription-auto", provider: "codex", role: "primary" }],
        expectedSuccess: 0.85,
        qualityLowerBound: 0.82,
        expectedCostUsd: 0,
        expectedLatencyMs: 200,
        approvalBurden: 0,
        evidenceLevel: "external_benchmark_prior",
        eligible: true,
        rejectionReasons: [],
        utility: 1
      },
      {
        id: "antigravity:claude-sonnet-5-5-medium",
        strategy: "single_model",
        models: [{ id: "claude-sonnet-5-5-medium", provider: "antigravity", role: "primary" }],
        expectedSuccess: 0.85,
        qualityLowerBound: 0.82,
        expectedCostUsd: 0,
        expectedLatencyMs: 200,
        approvalBurden: 0,
        evidenceLevel: "external_benchmark_prior",
        eligible: true,
        rejectionReasons: [],
        utility: 0.9
      }
    ];
    await telemetry.saveTask(task);

    const config = testConfig(directory);
    config.spendLimits = { dailyUsd: 0, monthlyUsd: 0 };
    const runtime = new RouterRuntime(
      config,
      new RegistryProvider(registry, "codex"),
      [],
      telemetry,
      registry,
      () => ({}),
      () => ["codex", "antigravity"],
      capacity
    );
    approveAll(runtime);

    await (runtime as unknown as { execute(id: string): Promise<void> }).execute(task.id);
    const details = runtime.getRunDetails(task.id);
    assert.equal(
      details.run.status,
      "completed",
      `step=${details.run.currentStep} err=${details.run.error} hold=${JSON.stringify(details.run.subscriptionReserveHold)} codexCalls=${codexCalls} agyCalls=${agyCalls} codexReads=${codexReads} events=${details.events.map((e) => e.type).join(",")}`
    );
    assert.deepEqual(invalidatedProviders, ["codex"]);
    assert.ok(codexReads >= 2, `expected live quota probe after cache invalidation, got ${codexReads} reads`);
    assert.equal(codexCalls, 1);
    assert.equal(agyCalls, 1);
    assert.ok(details.events.some((e) => e.type === "route.provider_fallback" && e.payload.trigger === "usage_limit"));
  } finally {
    telemetry.close();
  }
});

it("repairs fenced JSON deterministically in 1 call, cascades malformed bounded_auto JSON in 1 hop, and never cascades frozen routes", async () => {
  const directory = await mkdtemp(path.join(tmpdir(), "orchize-contract-cascade-"));
  const telemetry = await TelemetryStore.open(path.join(directory, "telemetry.sqlite"));
  try {
    const now = new Date().toISOString();
    const weakModel: ModelDescriptor = {
      id: "gpt-5.6-luna:reasoning-low",
      baseModelId: "gpt-5.6-luna",
      provider: "codex",
      displayName: "Luna Low",
      capabilities: { chat: true, tools: false, reasoning: true, vision: false, embeddings: false, fim: false, structuredOutput: true },
      contextWindow: 128_000,
      maxOutputTokens: 16_384,
      privacyClass: "confidential",
      pricing: { inputPerMillionUsd: 0.05, outputPerMillionUsd: 0.05 },
      supportedReasoningEfforts: ["low"],
      executionSettings: { reasoningEffort: "low" },
      health: { available: true, successRate: 1, p50LatencyMs: 100, p95LatencyMs: 200, consecutiveFailures: 0, checkedAt: now },
      enabled: true,
      metadata: {
        billingMode: "subscription",
        pricingSemantics: "capacity_opportunity_cost",
        modelSelection: "explicit",
        taskSuccessPrior: { extraction_classification: 0.65, document_work: 0.65, planning: 0.65 }
      }
    };
    const strongModel: ModelDescriptor = {
      id: "gpt-5.6:reasoning-medium",
      baseModelId: "gpt-5.6",
      provider: "codex",
      displayName: "Mid Medium",
      capabilities: { chat: true, tools: false, reasoning: true, vision: false, embeddings: false, fim: false, structuredOutput: true },
      contextWindow: 128_000,
      maxOutputTokens: 16_384,
      privacyClass: "confidential",
      pricing: { inputPerMillionUsd: 0.3, outputPerMillionUsd: 0.9 },
      executionSettings: { reasoningEffort: "medium" },
      health: { available: true, successRate: 1, p50LatencyMs: 200, p95LatencyMs: 400, consecutiveFailures: 0, checkedAt: now },
      enabled: true,
      metadata: {
        billingMode: "subscription",
        pricingSemantics: "capacity_opportunity_cost",
        taskSuccessPrior: { extraction_classification: 0.9, document_work: 0.9, planning: 0.9 }
      }
    };

    let mode: "fenced" | "malformed_then_valid" | "always_malformed" = "fenced";
    const callModels: string[] = [];
    let sawEscalationPrompt = false;
    const codexAdapter: ModelProvider & { supportsSubscriptionOnlyExecution(): boolean } = {
      id: "codex",
      isAvailable: () => true,
      supportsSubscriptionOnlyExecution: () => true,
      listModels: async () => [weakModel, strongModel],
      complete: async (request) => {
        callModels.push(request.model);
        if (request.messages.some((m) => m.content.includes("Output verifier cascade"))) {
          sawEscalationPrompt = true;
        }
        if (mode === "fenced") {
          return modelResponse(request.model, '```json\n{"status":"ok","count":2}\n```');
        }
        if (mode === "always_malformed") {
          return modelResponse(request.model, "{broken json");
        }
        if (callModels.length === 1) {
          return modelResponse(request.model, "{broken json");
        }
        return modelResponse(request.model, '{"status":"ok","count":3}');
      }
    };

    const registry = new ProviderRegistry([codexAdapter]);
    await registry.refreshModels();
    const config = testConfig(directory);
    config.spendLimits = { dailyUsd: 0, monthlyUsd: 0 };
    const runtime = new RouterRuntime(
      config,
      new RegistryProvider(registry, "codex"),
      [],
      telemetry,
      registry,
      () => ({}),
      () => ["codex"]
    );

    // 1. Single-fenced JSON is deterministically repaired in 1 provider call (0 cascades)
    mode = "fenced";
    callModels.length = 0;
    const repairedTask = await runtime.submitTask("Classify item A and return only a JSON object with status and count.", {
      admissionAdapter: "phone.tasks.http.v1",
      workspaceAccess: "none",
      trustPreset: "read_only",
      remoteNetworkApproved: true,
      routingPreferences: { boundedChat: true, allowedProviders: ["codex"] },
      budget: { maxCostUsd: 0 }
    });
    await waitFor(() => ["completed", "failed", "waiting_for_approval"].includes(repairedTask.status));
    assert.equal(repairedTask.status, "completed", repairedTask.error);
    assert.equal(callModels.length, 1);
    assert.equal(repairedTask.result, '{"status":"ok","count":2}');
    assert.equal(telemetry.listRunEvents(repairedTask.id).filter((e) => e.type === "route.verifier_cascade").length, 0);

    // 2. Malformed JSON triggers 1-hop verifier cascade to stronger candidate and completes on Turn 2
    mode = "malformed_then_valid";
    callModels.length = 0;
    sawEscalationPrompt = false;
    const cascadedTask = await runtime.submitTask("Classify item B and return only a JSON object with status and count.", {
      admissionAdapter: "phone.tasks.http.v1",
      workspaceAccess: "none",
      trustPreset: "read_only",
      remoteNetworkApproved: true,
      routingPreferences: { boundedChat: true, allowedProviders: ["codex"] },
      budget: { maxCostUsd: 0 }
    });
    await waitFor(() => ["completed", "failed", "waiting_for_approval"].includes(cascadedTask.status));
    assert.equal(cascadedTask.status, "completed", cascadedTask.error);
    assert.equal(callModels.length, 2);
    assert.equal(sawEscalationPrompt, true);
    assert.equal(cascadedTask.result, '{"status":"ok","count":3}');
    const cascadeEvents = telemetry.listRunEvents(cascadedTask.id).filter((e) => e.type === "route.verifier_cascade");
    assert.equal(cascadeEvents.length, 1);
    assert.equal(cascadeEvents[0]?.payload.from, "codex:gpt-5.6-luna:reasoning-low");
    assert.equal(cascadeEvents[0]?.payload.to, "codex:gpt-5.6:reasoning-medium");
    assert.equal(cascadeEvents[0]?.payload.contract, "json_object");

    // 3. Frozen forcedRoute and contextTrial never cascade
    mode = "always_malformed";
    callModels.length = 0;
    const forcedTask = await runtime.submitTask("Return only a JSON object with status.", {
      admissionAdapter: "phone.tasks.http.v1",
      workspaceAccess: "none",
      trustPreset: "read_only",
      remoteNetworkApproved: true,
      forcedRoute: { kind: "model", provider: "codex", id: "gpt-5.6-luna:reasoning-low" },
      budget: { maxCostUsd: 0 }
    });
    await waitFor(() => ["completed", "failed", "waiting_for_approval"].includes(forcedTask.status));
    assert.equal(forcedTask.status, "completed", forcedTask.error);
    assert.equal(callModels.length, 1);
    assert.equal(telemetry.listRunEvents(forcedTask.id).filter((e) => e.type === "route.verifier_cascade").length, 0);

    // Direct frozen contextTrial check on a queued run with contextTrial metadata
    callModels.length = 0;
    const trialTask = modelInvocationTask("frozen-trial-no-cascade", directory);
    trialTask.status = "queued";
    trialTask.workspaceAccess = "none";
    trialTask.trustPreset = "read_only";
    trialTask.remoteNetworkApproved = true;
    trialTask.hostExecutionPolicy = "sealed_only";
    trialTask.prompt = "Return only a JSON object with status.";
    trialTask.originalPrompt = "Return only a JSON object with status.";
    trialTask.budget = { ...CONTEXT_TRIAL_BUDGET };
    trialTask.forcedRoute = { kind: "model", provider: "codex", id: "gpt-5.6-luna:reasoning-low" };
    trialTask.contextTrial = {
      version: 1,
      registrationId: "reg-1",
      registrationSha256: "a".repeat(64),
      algorithmSha256: CONTEXT_TRIAL_ALGORITHM_SHA256,
      arm: "direct-full-context",
      trialId: "trial-1",
      modelId: "gpt-5.6-luna:reasoning-low"
    };
    trialTask.routePlan = undefined;
    await telemetry.saveTask(trialTask);
    (runtime as unknown as { tasks: Map<string, AgentTask> }).tasks.set(trialTask.id, trialTask);
    await (runtime as unknown as { execute(id: string): Promise<void> }).execute(trialTask.id);
    assert.equal(trialTask.status, "completed", trialTask.error);
    assert.equal(callModels.length, 1);
    assert.equal(telemetry.listRunEvents(trialTask.id).find((e) => e.type === "route.selected")?.payload.routingSignals, undefined);
    assert.equal(telemetry.listRunEvents(trialTask.id).filter((e) => e.type === "route.verifier_cascade").length, 0);
  } finally {
    telemetry.close();
  }
});

it("fails over a bounded zero-cash subscription task to a permitted secondary provider when primary hits its 1% reserve", async () => {
  const directory = await mkdtemp(path.join(tmpdir(), "orchize-reserve-failover-"));
  const telemetry = await TelemetryStore.open(path.join(directory, "telemetry.sqlite"));
  try {
    const now = new Date().toISOString();
    const primaryModel: ModelDescriptor = {
      id: "gemini-primary-low",
      provider: "antigravity",
      displayName: "Primary Subscription",
      capabilities: { chat: true, tools: false, reasoning: true, vision: false, embeddings: false, fim: false, structuredOutput: true },
      contextWindow: 128_000,
      maxOutputTokens: 8_192,
      privacyClass: "confidential",
      pricing: { inputPerMillionUsd: 0.05, outputPerMillionUsd: 0.15 },
      health: { available: true, successRate: 1, p50LatencyMs: 120, p95LatencyMs: 240, consecutiveFailures: 0, checkedAt: now },
      enabled: true,
      metadata: {
        billingMode: "subscription",
        pricingSemantics: "capacity_opportunity_cost",
        modelSelection: "explicit",
        taskSuccessPrior: { extraction_classification: 0.85, document_work: 0.85, planning: 0.85 }
      }
    };
    const secondaryModel: ModelDescriptor = {
      id: "gpt-secondary-low",
      provider: "codex",
      displayName: "Secondary Subscription",
      capabilities: { chat: true, tools: false, reasoning: true, vision: false, embeddings: false, fim: false, structuredOutput: true },
      contextWindow: 128_000,
      maxOutputTokens: 8_192,
      privacyClass: "confidential",
      pricing: { inputPerMillionUsd: 0.2, outputPerMillionUsd: 0.6 },
      health: { available: true, successRate: 1, p50LatencyMs: 150, p95LatencyMs: 300, consecutiveFailures: 0, checkedAt: now },
      enabled: true,
      metadata: {
        billingMode: "subscription",
        pricingSemantics: "capacity_opportunity_cost",
        modelSelection: "explicit",
        taskSuccessPrior: { extraction_classification: 0.84, document_work: 0.84, planning: 0.84 }
      }
    };
    const paidModel: ModelDescriptor = {
      id: "paid-api-fast",
      provider: "openai",
      displayName: "Paid API",
      capabilities: { chat: true, tools: false, reasoning: true, vision: false, embeddings: false, fim: false, structuredOutput: true },
      contextWindow: 128_000,
      maxOutputTokens: 8_192,
      privacyClass: "confidential",
      pricing: { inputPerMillionUsd: 0.1, outputPerMillionUsd: 0.2 },
      health: { available: true, successRate: 1, p50LatencyMs: 100, p95LatencyMs: 200, consecutiveFailures: 0, checkedAt: now },
      enabled: true
    };

    const calledProviders: string[] = [];
    const makeAdapter = (
      id: string,
      models: ModelDescriptor[],
      subscriptionOnly: boolean
    ): ModelProvider & { supportsSubscriptionOnlyExecution?: () => boolean } => ({
      id,
      isAvailable: () => true,
      ...(subscriptionOnly ? { supportsSubscriptionOnlyExecution: () => true } : {}),
      listModels: async () => models,
      complete: async (request) => {
        calledProviders.push(`${id}:${request.model}`);
        const base = modelResponse(request.model, "6");
        return subscriptionOnly
          ? { ...base, usage: { ...base.usage, costSource: "subscription_included" } }
          : base;
      }
    });

    const registry = new ProviderRegistry([
      makeAdapter("antigravity", [primaryModel], true),
      makeAdapter("codex", [secondaryModel], true),
      makeAdapter("openai", [paidModel], false)
    ]);
    await registry.refreshModels();

    const capacity = new CapacityService(telemetry);
    capacity.assertSubscriptionReserve = async (providerId: string) => {
      if (providerId === "antigravity") {
        throw new SubscriptionReserveError({
          provider: "antigravity",
          observedAt: now,
          blockingWindowIds: ["5h"],
          recheckAfter: new Date(Date.now() + 60 * 60_000).toISOString(),
          reason: "reserve"
        });
      }
    };

    const config = testConfig(directory);
    config.spendLimits = { dailyUsd: 0, monthlyUsd: 0 };
    const runtime = new RouterRuntime(
      config,
      new RegistryProvider(registry, "antigravity"),
      [],
      telemetry,
      registry,
      () => ({}),
      () => ["antigravity", "codex", "openai"],
      capacity
    );

    const task = await runtime.submitTask(
      "The shelf has 17 units. Four are reserved. A delivery of 6 arrives tomorrow. Target is 25 unreserved units. Reply with just the integer.",
      {
        admissionAdapter: "phone.tasks.http.v1",
        workspaceAccess: "none",
        trustPreset: "read_only",
        remoteNetworkApproved: true,
        routingPreferences: { boundedChat: true, allowedProviders: ["antigravity", "codex", "openai"] },
        budget: { maxCostUsd: 0 }
      }
    );
    await waitFor(() => ["completed", "failed", "paused", "waiting_for_approval"].includes(task.status));
    assert.equal(task.status, "completed", task.error);
    assert.deepEqual(calledProviders, ["codex:gpt-secondary-low"]);
    assert.equal(task.costUsd, 0);
    const fallbackEvents = telemetry.listRunEvents(task.id).filter((e) => e.type === "route.provider_fallback");
    assert.equal(fallbackEvents.length, 1);
    assert.equal(fallbackEvents[0]?.payload.trigger, "capacity_reserve");
    assert.equal(fallbackEvents[0]?.payload.failedProvider, "antigravity");
  } finally {
    telemetry.close();
  }
});

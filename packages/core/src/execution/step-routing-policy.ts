import { createHash } from "node:crypto";
import type {
  AdaptiveRoutingEnvelope, AdaptiveRoutingPreferences, AdaptiveStepDecision,
  ModelDescriptor, RouteCandidate, RoutePlan, RunEvent, ToolInvocation,
  WorkspaceTargetProbeSignals
} from "@orchize/contracts";
import { stableStringify } from "../utils/stable-json.js";

const EXPLORABLE_REJECTIONS = new Set(["quality_unproven", "measurement_unproven"]);

/** A worker can report a blockage. Only runtime evidence may change its route. */
export function observeReplan(events: RunEvent[]) {
  const requests: string[] = [];
  for (let i = events.length - 1; i >= 0; i--) {
    const event = events[i]!;
    if (["run.resume", "run.retry", "run.replan", "tool.completed", "verification.completed"].includes(event.type)) break;
    if (event.type !== "agent.action") continue;
    if (event.payload.action !== "replan") break;
    requests.push(event.id);
    if (requests.length === 2) break;
  }
  return { action: requests.length >= 2 ? "pause" : "retain", evidenceIds: requests.reverse(),
    trigger: requests.length >= 2 ? "repeated_replan_without_progress" : "worker_requested_replan",
    policyVersion: "run-observer-v1", routingModelCalls: 0 } as const;
}

/** Match the two most recent failed operations using their durable receipts. */
export function observeRepeatedToolFailure(
  events: RunEvent[],
  receiptFor: (idempotencyKey: string) => ToolInvocation | undefined
) {
  let latest: ToolInvocation | undefined;
  for (let index = events.length - 1; index >= 0; index--) {
    const event = events[index]!;
    if (["run.resume", "run.retry", "run.replan", "tool.completed", "tool.cancelled", "tool.approval_rejected",
        "execution.tool_failure_observed", "patch.repeat_blocked"].includes(event.type) ||
        (event.type === "verification.completed" && event.payload.passed === true)) break;
    if (event.type !== "tool.failed") continue;
    const key = event.payload.idempotencyKey;
    const invocation = typeof key === "string" ? receiptFor(key) : undefined;
    if (!invocation || invocation.runId !== event.runId || invocation.tool !== event.payload.tool ||
        invocation.status !== "failed" || invocation.result?.ok !== false ||
        invocation.result.requestId !== invocation.id || invocation.result.taskId !== event.runId) break;
    if (!latest) { latest = invocation; continue; }
    if (latest.id === invocation.id) continue;
    if (latest.tool !== invocation.tool || latest.result!.output !== invocation.result.output ||
        stableStringify(latest.args) !== stableStringify(invocation.args)) break;
    return { action: "pause", trigger: "repeated_identical_tool_failure", tool: latest.tool,
      evidenceIds: [invocation.id, latest.id], policyVersion: "run-observer-v1", routingModelCalls: 0 } as const;
  }
  return undefined;
}

/** Consume each batch of evidence once. Re-reading the same path does not add another perspective. */
export function unreviewedFileReads(events: RunEvent[], invocations: ToolInvocation[]) {
  let boundary = 0;
  for (const event of events) {
    if (event.type === "execution.step_route_selected" &&
        (event.payload.decision as AdaptiveStepDecision | undefined)?.trigger === "cross_file_evidence_review") boundary = event.sequence;
  }
  const fresh = new Set(events.filter(event => event.sequence > boundary && event.type === "tool.completed" &&
    event.payload.tool === "read_file").map(event => event.payload.idempotencyKey));
  const paths = new Map<string, string>();
  for (const item of invocations) {
    if (item.status === "completed" && item.tool === "read_file" && typeof item.args.path === "string" &&
        fresh.has(item.idempotencyKey)) paths.set(item.args.path, item.id);
  }
  return [...paths.values()];
}

/** Authorization to explore is distinct from qualification for automatic routing. */
export function explorationCandidateAllowed(
  candidate: RouteCandidate,
  descriptors: ModelDescriptor[]
): boolean {
  if (candidate.strategy !== "single_model" || candidate.models.length !== 1) return false;
  if (candidate.rejectionReasons.some((reason) => !EXPLORABLE_REJECTIONS.has(reason))) return false;
  const selection = candidate.models[0]!;
  const descriptor = descriptors.find((item) => item.provider === "codex" && item.id === selection.id);
  const effort = selection.executionSettings?.reasoningEffort;
  return selection.provider === "codex" && Boolean(
    descriptor?.enabled && descriptor.health.available &&
    descriptor.metadata?.billingMode === "subscription" &&
    descriptor.metadata?.modelSelection === "explicit" &&
    descriptor.baseModelId === selection.baseModelId &&
    descriptor.executionSettings?.reasoningEffort === effort &&
    (!effort || descriptor.supportedReasoningEfforts?.includes(effort))
  );
}

export function createAdaptiveRoutingEnvelope(
  route: RoutePlan,
  descriptors: ModelDescriptor[],
  preferences?: AdaptiveRoutingPreferences
): AdaptiveRoutingEnvelope {
  const available = route.candidates.filter((candidate) => explorationCandidateAllowed(candidate, descriptors));
  const current = route.models[0];
  const base = current?.baseModelId ?? current?.id;
  const find = (id: string | undefined) => available.find((candidate) => candidate.models[0]!.id === id);
  const routine = preferences
    ? find(preferences.routineModelId)
    : find(`${base}:reasoning-low`) ?? find(current?.id);
  const review = preferences
    ? find(preferences.reviewModelId)
    : find(`${base}:reasoning-high`) ?? routine;
  if (!routine || !review) {
    throw new Error("Adaptive exploration requires available, policy-bounded Codex subscription routes for both routine and review steps.");
  }
  const candidates = [...new Map([routine, review].map((item) => [item.id, {
    candidateId: item.id,
    selection: structuredClone(item.models[0]!)
  }])).values()];
  const scope = {
    version: 1 as const,
    provider: "codex" as const,
    trustPreset: "read_only" as const,
    paidApiBudgetUsd: 0 as const,
    routineCandidateId: routine.id,
    reviewCandidateId: review.id,
    candidates
  };
  return { ...scope, hash: createHash("sha256").update(JSON.stringify(scope)).digest("hex"), createdAt: new Date().toISOString() };
}

export interface StepRoutingInput {
  envelope: AdaptiveRoutingEnvelope;
  candidates: RouteCandidate[];
  descriptors: ModelDescriptor[];
  previous?: AdaptiveStepDecision;
  invocationId: string;
  intent: AdaptiveStepDecision["intent"];
  trigger: string;
  evidenceIds: string[];
  /** Successful runtime verification, never a model's self-reported confidence. */
  verified: boolean;
  estimatedInputTokens: number;
}

export function selectStepRoute(input: StepRoutingInput): AdaptiveStepDecision {
  if (!input.envelope.approvedAt) throw new Error("Adaptive routing scope has not been approved.");
  const sequence = (input.previous?.sequence ?? 0) + 1;
  const higherDemand = input.intent === "review" || input.intent === "repair";
  let candidateId = higherDemand ? input.envelope.reviewCandidateId : input.envelope.routineCandidateId;
  let reason = higherDemand
    ? "A runtime-observed review or repair step uses the approved higher-demand catalogue prior."
    : "A bounded routine step uses the approved routine catalogue prior.";
  let lastSwitchSequence = input.previous?.lastSwitchSequence ?? sequence;
  // An unverified result cannot justify a cheaper model. Keep a reviewed context
  // warm until objective verification and at least two further calls permit it.
  if (!higherDemand && input.previous?.candidateId === input.envelope.reviewCandidateId &&
      (!input.verified || sequence - lastSwitchSequence < 2)) {
    candidateId = input.previous.candidateId;
    reason = "Retained the review route: no verified result or insufficient calls to justify context replay and a downshift.";
  }
  const authorized = input.envelope.candidates.find((item) => item.candidateId === candidateId);
  const candidate = input.candidates.find((item) => item.id === candidateId);
  if (!authorized || !candidate || !explorationCandidateAllowed(candidate, input.descriptors) ||
      JSON.stringify(candidate.models[0]) !== JSON.stringify(authorized.selection)) {
    throw new Error("The selected adaptive route is unavailable or outside the approved subscription scope.");
  }
  const selection = structuredClone(authorized.selection);
  const changed = Boolean(input.previous && input.previous.candidateId !== candidateId);
  if (changed) lastSwitchSequence = sequence;
  const priorBase = input.previous?.selection.baseModelId ?? input.previous?.selection.id;
  const switchedBaseModel = Boolean(input.previous && priorBase !== (selection.baseModelId ?? selection.id));
  return {
    invocationId: input.invocationId, sequence, lastSwitchSequence, candidateId, selection,
    intent: input.intent, trigger: input.trigger, evidenceIds: [...new Set(input.evidenceIds)].slice(0, 32),
    changed, switchedBaseModel, reason,
    evidenceLevel: candidate.evidenceLevel ?? "catalog_estimate",
    qualification: candidate.eligible ? "automatically_eligible" : "approved_exploration",
    measurementStatus: candidate.measurement?.status,
    switchCost: {
      basis: "unmeasured_context_replay",
      estimatedReplayInputTokens: switchedBaseModel ? input.estimatedInputTokens : 0,
      cacheReuse: "unknown"
    },
    createdAt: new Date().toISOString()
  };
}

/**
 * Mid-run zero-model observer detecting when an initially bounded task
 * turns out to span multiple files/modules or triggers cross-module verification
 * failures after an edit.
 */
export function observeComplexityExpansion(
  events: RunEvent[],
  invocations: ToolInvocation[],
  initialBlastRadius?: WorkspaceTargetProbeSignals["estimatedBlastRadius"]
) {
  const fileTools = new Set(["read_file", "write_file", "apply_diff", "edit_file", "apply_patch"]);
  const touchedFiles = new Set<string>();
  const touchedModules = new Set<string>();
  const evidenceIds: string[] = [];
  let edited = false;
  let postEditVerificationFailed = false;

  for (const inv of invocations) {
    if (inv.status === "completed" && fileTools.has(inv.tool)) {
      const p = typeof inv.args.path === "string" ? inv.args.path.replace(/\\/g, "/") : "";
      if (p) {
        touchedFiles.add(p);
        const parts = p.split("/").filter(Boolean);
        const mod =
          parts.length <= 1
            ? "."
            : (parts[0] === "src" || parts[0] === "packages" || parts[0] === "apps") &&
                parts.length >= 3
              ? `${parts[0]}/${parts[1]}`
              : parts[0]!;
        touchedModules.add(mod);
        evidenceIds.push(inv.id);
      }
      if (inv.tool !== "read_file") edited = true;
    }
  }

  for (const event of events) {
    if (
      edited &&
      event.type === "verification.completed" &&
      event.payload.passed === false
    ) {
      postEditVerificationFailed = true;
      evidenceIds.push(event.id);
    }
    if (
      edited &&
      event.type === "tool.failed" &&
      typeof event.payload.tool === "string" &&
      /test|typecheck|build|run_command/i.test(event.payload.tool)
    ) {
      postEditVerificationFailed = true;
      evidenceIds.push(event.id);
    }
  }

  const boundedStart =
    !initialBlastRadius ||
    initialBlastRadius === "one_liner" ||
    initialBlastRadius === "single_file" ||
    initialBlastRadius === "unresolved";

  if (
    boundedStart &&
    postEditVerificationFailed &&
    touchedModules.size >= 2
  ) {
    return {
      action: "escalate" as const,
      trigger: "cross_module_verification_failure" as const,
      distinctFilesTouched: touchedFiles.size,
      distinctModulesTouched: touchedModules.size,
      evidenceIds: [...new Set(evidenceIds)].slice(0, 32),
      policyVersion: "run-observer-v1",
      routingModelCalls: 0
    };
  }

  if (
    boundedStart &&
    touchedFiles.size >= 4 &&
    touchedModules.size >= 2
  ) {
    return {
      action: "escalate" as const,
      trigger: "blast_radius_expanded" as const,
      distinctFilesTouched: touchedFiles.size,
      distinctModulesTouched: touchedModules.size,
      evidenceIds: [...new Set(evidenceIds)].slice(0, 32),
      policyVersion: "run-observer-v1",
      routingModelCalls: 0
    };
  }

  return {
    action: "retain" as const,
    trigger: "within_expected_blast_radius" as const,
    distinctFilesTouched: touchedFiles.size,
    distinctModulesTouched: touchedModules.size,
    evidenceIds: [...new Set(evidenceIds)].slice(0, 32),
    policyVersion: "run-observer-v1",
    routingModelCalls: 0
  };
}

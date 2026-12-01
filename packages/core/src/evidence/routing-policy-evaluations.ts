import { createHash } from "node:crypto";
import type { OutcomeRecord, ModelSelection, RoutingPolicyEvaluationSummary, RoutingPolicyProposal } from "@orchize/contracts";
import type { TelemetryStore } from "../telemetry/telemetry-store.js";
import { PairedPilotGateService, validatePairedPilotPreregistration,
  type PairedPilotConditions, type PairedPilotPreregistration } from "./paired-pilot-gate.js";
import { routingPolicyScope, type RoutingPolicyProposals } from "./routing-policy-proposals.js";
import { collectPolicyExecutionEvidence, type PolicyExecutionEvidence } from "./policy-execution-evidence.js";
import { projectLearningConsent } from "./outcome-learning-consent.js";

export interface PolicyEvaluationArmBinding {
  version: 1;
  id: string;
  sourceOutcomeId: string;
  evaluationId: string;
  manifestSha256: string;
  caseId: string;
  arm: "candidate" | "baseline";
  targetOutcomeId: string;
  targetGraphRevision: number;
  targetConsentRevision: number;
  requestSha256: string;
  boundAt: string;
  configuration: RoutingPolicyProposal["configuration"];
  limits: RoutingPolicyEvaluationRegistration["limits"];
}

export class RoutingPolicyEvaluationError extends Error {
  constructor(message: string, readonly status: 400 | 401 | 404 | 409 = 400) { super(message); }
}

export interface RoutingPolicyEvaluationRegistration {
  version: 1;
  preregistration: PairedPilotPreregistration;
  targetFamilyId: string;
  baselineConfiguration: RoutingPolicyProposal["configuration"];
  harnessSha256: string;
  verifierSha256: string;
  accountingProtocolSha256: string;
  sampleSizeRationaleSha256: string;
  limits: { maxAdditionalApiUsd: 0; maxInputTokens: number; maxOutputTokens: number; maxModelCalls: number; maxWallTimeMs: number };
  cases: Array<{ caseId: string; originalInputSha256: string; conditions: PairedPilotConditions }>;
}
export interface FrozenEvaluation {
  version: 1;
  id: string;
  proposalId: string;
  manifestSha256: string;
  candidatePolicySha256: string;
  stablePolicySha256: string;
  sourceSnapshotSha256: string;
  registeredAt: string;
  registration: RoutingPolicyEvaluationRegistration;
  assignments: Array<{ caseId: string; order: "orchize_first" | "baseline_first" }>;
}
function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (value && typeof value === "object") return `{${Object.entries(value).sort(([a], [b]) => a.localeCompare(b)).map(([key, item]) => `${JSON.stringify(key)}:${canonical(item)}`).join(",")}}`;
  return JSON.stringify(value) ?? "null";
}
const digest = (value: unknown) => createHash("sha256").update(canonical(value)).digest("hex");
const record = (value: unknown): value is Record<string, unknown> => Boolean(value && typeof value === "object" && !Array.isArray(value));
const sha = (value: unknown) => typeof value === "string" && /^[a-f0-9]{64}$/.test(value);
const keys = (value: object, required: string[]) => {
  if (Object.keys(value).sort().join(",") !== required.sort().join(",")) throw new RoutingPolicyEvaluationError("Evaluation registration contains missing or unsupported fields.");
};

/** Locks a prospective experiment. Results require separate execution/receipt ingestion. */
export class RoutingPolicyEvaluations {
  constructor(private readonly telemetry: TelemetryStore, private readonly proposals: RoutingPolicyProposals,
    private readonly now = () => new Date()) {}

  private frozen(outcomeId: string): FrozenEvaluation[] {
    return this.telemetry.listOutcomeEvents(outcomeId).filter(event => event.type === "learning.policy_evaluation_registered")
      .map(event => event.payload.evaluation as FrozenEvaluation);
  }

  list(outcomeId: string): RoutingPolicyEvaluationSummary[] {
    const proposals = this.proposals.list(outcomeId);
    return this.frozen(outcomeId).map(evaluation => {
      const proposal = proposals.find(item => item.id === evaluation.proposalId);
      const execution = collectPolicyExecutionEvidence(this.telemetry, evaluation, proposal?.status === "proposed", this.matches.bind(this));
      return { version: 1, id: evaluation.id, proposalId: evaluation.proposalId,
        manifestSha256: evaluation.manifestSha256, registeredAt: evaluation.registeredAt,
        candidatePolicySha256: evaluation.candidatePolicySha256, stablePolicySha256: evaluation.stablePolicySha256,
        status: proposal?.status === "proposed" ? execution.executionPairs === execution.registeredCases ? "awaiting_paired_review"
          : execution.boundArms ? "collecting_execution" : "registered_unrun" : proposal?.status === "retired" ? "retired" : "source_invalidated",
        registeredCases: evaluation.registration.cases.length, missingPairs: evaluation.registration.cases.length,
        boundArms: execution.boundArms, receiptedArms: execution.receiptedArms, executionPairs: execution.executionPairs,
        promotionEligible: false,
        blockers: ["No matched execution receipts and independently locked paired results have been ingested.",
          "Source non-overlap, harness/verifier/accounting hash declarations require execution-time proof.",
          "Shadow agreement cannot qualify this registration or promote a policy."] };
    });
  }

  getRegistration(outcomeId: string, evaluationId: string): FrozenEvaluation {
    const entry = this.frozen(outcomeId).find(item => item.id === evaluationId);
    if (!entry) throw new RoutingPolicyEvaluationError("Policy evaluation registration not found.", 404);
    return structuredClone(entry);
  }

  executionEvidence(outcomeId: string, evaluationId: string): PolicyExecutionEvidence {
    const evaluation = this.getRegistration(outcomeId, evaluationId);
    const current = this.proposals.list(outcomeId).find(item => item.id === evaluation.proposalId)?.status === "proposed";
    return collectPolicyExecutionEvidence(this.telemetry, evaluation, current, this.matches.bind(this));
  }

  async bindArm(sourceOutcomeId: string, evaluationId: string, value: unknown): Promise<PolicyEvaluationArmBinding> {
    if (!record(value)) throw new RoutingPolicyEvaluationError("An evaluation arm binding is required.");
    keys(value, ["caseId", "arm", "targetOutcomeId"]);
    if (typeof value.caseId !== "string" || typeof value.targetOutcomeId !== "string" ||
        (value.arm !== "candidate" && value.arm !== "baseline")) throw new RoutingPolicyEvaluationError("A case, arm and target outcome are required.");
    const evaluation = this.getRegistration(sourceOutcomeId, evaluationId);
    const proposal = this.proposals.list(sourceOutcomeId).find(item => item.id === evaluation.proposalId);
    if (proposal?.status !== "proposed") throw new RoutingPolicyEvaluationError("The evaluation source is no longer current.", 409);
    const caseBinding = evaluation.registration.cases.find(item => item.caseId === value.caseId);
    if (!caseBinding) throw new RoutingPolicyEvaluationError("The evaluation case is not registered.");
    const target = this.telemetry.getOutcome(value.targetOutcomeId);
    if (!target) throw new RoutingPolicyEvaluationError("Evaluation target outcome not found.", 404);
    const consent = projectLearningConsent(target.id, this.telemetry.listOutcomeEvents(target.id));
    if (!consent.enabled) throw new RoutingPolicyEvaluationError("Local routing learning consent is required for an evaluation target.", 409);
    const id = digest({ evaluationId, caseId: value.caseId, arm: value.arm });
    const bindings = this.telemetry.listEvaluationArmBindings(sourceOutcomeId, evaluationId);
    const prior = bindings.find(item => item.payload.id === id);
    if (prior) {
      if (prior.payload.targetConsentRevision !== consent.revision) throw new RoutingPolicyEvaluationError("The evaluation target consent changed; the old binding cannot be renewed.", 409);
      if (prior.targetOutcomeId !== target.id) throw new RoutingPolicyEvaluationError("The evaluation arm is already bound to another task.", 409);
      return structuredClone(prior.payload) as unknown as PolicyEvaluationArmBinding;
    }
    if (target.status !== "awaiting_confirmation" || target.startedAt || this.telemetry.listExecutionAttempts(target.id).length ||
        this.telemetry.listOutcomeEvents(target.id).some(event => event.type === "learning.evaluation_arm_bound")) {
      throw new RoutingPolicyEvaluationError("Bind an unstarted, unconfirmed task with no existing evaluation assignment.", 409);
    }
    if (!target.admission || target.admission.originalInputSha256 !== caseBinding.originalInputSha256 ||
        target.originalInputSha256 !== caseBinding.originalInputSha256 ||
        !Number.isFinite(Date.parse(target.admission.admittedAt)) || Date.parse(target.admission.admittedAt) < Date.parse(evaluation.registeredAt) ||
        routingPolicyScope(target) !== proposal.scopeSha256) {
      throw new RoutingPolicyEvaluationError("Evaluation target admission, request or data scope does not match the frozen registration.");
    }
    const firstArm = evaluation.assignments.find(item => item.caseId === value.caseId)!.order === "orchize_first" ? "candidate" : "baseline";
    if (value.arm !== firstArm) {
      const first = bindings.find(item => item.payload.caseId === value.caseId && item.payload.arm === firstArm);
      const firstOutcome = first && this.telemetry.getOutcome(first.targetOutcomeId);
      if (!firstOutcome || !["completed", "failed", "cancelled"].includes(firstOutcome.status)) {
        throw new RoutingPolicyEvaluationError("The assigned first arm must finish before the second arm is bound.", 409);
      }
    }
    const binding: PolicyEvaluationArmBinding = { version: 1, id, sourceOutcomeId, evaluationId,
      manifestSha256: evaluation.manifestSha256, caseId: value.caseId, arm: value.arm,
      targetOutcomeId: target.id, targetGraphRevision: target.graph.revision, requestSha256: caseBinding.originalInputSha256,
      targetConsentRevision: consent.revision,
      boundAt: this.now().toISOString(), configuration: value.arm === "candidate" ? proposal.configuration : evaluation.registration.baselineConfiguration,
      limits: evaluation.registration.limits };
    await this.telemetry.appendOutcomeEvent({ id, outcomeId: target.id, sequence: this.telemetry.nextOutcomeEventSequence(target.id),
      graphRevision: target.graph.revision, type: "learning.evaluation_arm_bound", payload: { ...binding }, timestamp: binding.boundAt });
    return structuredClone(binding);
  }

  boundArm(outcome: OutcomeRecord): PolicyEvaluationArmBinding | undefined {
    const event = this.telemetry.listOutcomeEvents(outcome.id).find(item => item.type === "learning.evaluation_arm_bound");
    if (!event) return undefined;
    const binding = event.payload as unknown as PolicyEvaluationArmBinding;
    const evaluation = this.getRegistration(binding.sourceOutcomeId, binding.evaluationId);
    const proposal = this.proposals.list(binding.sourceOutcomeId).find(item => item.id === evaluation.proposalId);
    const currentTarget = this.telemetry.getOutcome(outcome.id);
    const consent = projectLearningConsent(outcome.id, this.telemetry.listOutcomeEvents(outcome.id));
    if (proposal?.status !== "proposed" || proposal.scopeSha256 !== routingPolicyScope(outcome) ||
        !consent.enabled || consent.revision !== binding.targetConsentRevision ||
        !currentTarget || currentTarget.graph.revision !== binding.targetGraphRevision || routingPolicyScope(currentTarget) !== proposal.scopeSha256 ||
        outcome.graph.revision !== binding.targetGraphRevision || outcome.admission?.originalInputSha256 !== binding.requestSha256 ||
        evaluation.manifestSha256 !== binding.manifestSha256) {
      throw new RoutingPolicyEvaluationError("The evaluation binding is stale or its source/scope changed; dispatch is blocked.", 409);
    }
    return structuredClone(binding);
  }

  matches(selection: ModelSelection, configuration: RoutingPolicyProposal["configuration"]): boolean {
    return selection.provider === configuration.provider && (selection.baseModelId ?? selection.id) === configuration.requestedModelId &&
      selection.id === configuration.selectionId && selection.executionSettings?.reasoningEffort === configuration.reasoningEffort;
  }

  /** Durable claim: a missing response receipt is unresolved, never a reason to resubmit. */
  async claimDispatch(outcome: OutcomeRecord, nodeId: string, runId: string, selection: ModelSelection, estimatedInputTokens: number): Promise<PolicyEvaluationArmBinding | undefined> {
    const binding = this.boundArm(outcome);
    if (!binding) return undefined;
    const current = this.telemetry.getOutcome(outcome.id);
    const run = this.telemetry.getRun(runId);
    if (!current || current.autonomyPolicy.mode === "preview" || !["running", "awaiting_approval"].includes(current.status) ||
        current.graph.nodes.find(node => node.id === nodeId)?.status !== "running" ||
        !run || run.outcomeId !== outcome.id || run.workNodeId !== nodeId || run.status !== "running") {
      throw new RoutingPolicyEvaluationError("Evaluation dispatch requires a confirmed, running task and active node.", 409);
    }
    if (!this.matches(selection, binding.configuration)) throw new RoutingPolicyEvaluationError("Dispatch does not match the registered configuration.");
    const claims = this.telemetry.listOutcomeEvents(outcome.id).filter(event => event.type === "learning.evaluation_dispatch_claimed");
    if (claims.length >= binding.limits.maxModelCalls) throw new RoutingPolicyEvaluationError("The evaluation arm exhausted its model-call limit.", 409);
    let inputTokens = 0, outputTokens = 0;
    for (const claim of claims) {
      const charges = this.telemetry.listRunModelCharges(String(claim.payload.runId));
      if (!charges.length) throw new RoutingPolicyEvaluationError("An earlier evaluation dispatch has unresolved usage; automatic replay is blocked.", 409);
      if (charges.some(item => !Number.isSafeInteger(item.inputTokens) || item.inputTokens < 0 || !Number.isSafeInteger(item.outputTokens) || item.outputTokens < 0)) {
        throw new RoutingPolicyEvaluationError("Earlier evaluation usage is invalid; dispatch is blocked.", 409);
      }
      inputTokens += charges.reduce((sum, item) => sum + item.inputTokens, 0);
      outputTokens += charges.reduce((sum, item) => sum + item.outputTokens, 0);
    }
    const remainingInput = binding.limits.maxInputTokens - inputTokens, remainingOutput = binding.limits.maxOutputTokens - outputTokens;
    const remainingWall = binding.limits.maxWallTimeMs - Math.max(0, this.now().getTime() - Date.parse(outcome.startedAt ?? outcome.createdAt));
    if (!Number.isSafeInteger(estimatedInputTokens) || estimatedInputTokens < 1 || remainingInput < estimatedInputTokens || remainingOutput <= 0 || !Number.isFinite(remainingWall) || remainingWall <= 0) throw new RoutingPolicyEvaluationError("The evaluation arm exhausted its matched execution limits.", 409);
    const bounded = { ...binding, limits: { ...binding.limits, maxInputTokens: remainingInput, maxOutputTokens: remainingOutput, maxWallTimeMs: remainingWall } };
    await this.telemetry.appendOutcomeEvent({ id: digest({ bindingId: binding.id, dispatch: claims.length + 1 }), outcomeId: outcome.id,
      sequence: this.telemetry.nextOutcomeEventSequence(outcome.id), graphRevision: outcome.graph.revision,
      type: "learning.evaluation_dispatch_claimed", payload: { bindingId: binding.id, nodeId, runId, ordinal: claims.length + 1,
        manifestSha256: binding.manifestSha256, remainingInput, remainingOutput, remainingWall }, timestamp: this.now().toISOString() });
    return bounded;
  }

  async register(outcomeId: string, proposalId: unknown, value: unknown): Promise<RoutingPolicyEvaluationSummary> {
    const proposal = this.proposals.list(outcomeId).find(item => item.id === proposalId);
    if (!proposal || proposal.status !== "proposed") throw new RoutingPolicyEvaluationError("A current policy proposal is required for evaluation registration.", 409);
    if (!record(value) || value.version !== 1 || JSON.stringify(value).length > 256_000) {
      throw new RoutingPolicyEvaluationError("A bounded version-1 evaluation registration is required.");
    }
    keys(value, ["version", "preregistration", "targetFamilyId", "baselineConfiguration", "harnessSha256", "verifierSha256",
      "accountingProtocolSha256", "sampleSizeRationaleSha256", "limits", "cases"]);
    let preregistration: PairedPilotPreregistration;
    try { preregistration = validatePairedPilotPreregistration(structuredClone(value.preregistration)); }
    catch (error) { throw new RoutingPolicyEvaluationError(error instanceof Error ? error.message : "Invalid paired protocol."); }
    const family = preregistration.families.find(item => item.id === value.targetFamilyId && item.taskFamily === proposal.taskFamily);
    if (!family) throw new RoutingPolicyEvaluationError("The evaluation must preregister the proposal's exact task family.");
    if (Date.parse(preregistration.preregisteredAt) > this.now().getTime()) throw new RoutingPolicyEvaluationError("Evaluation preregistration cannot be dated in the future.");
    const baseline = value.baselineConfiguration;
    if (!record(baseline)) throw new RoutingPolicyEvaluationError("An exact stable baseline configuration is required.");
    keys(baseline, ["provider", "requestedModelId", "selectionId", "reasoningEffort"]);
    if (Object.values(baseline).some(item => typeof item !== "string" || !item.trim() || item.length > 180)) {
      throw new RoutingPolicyEvaluationError("Baseline provider, requested model, selection and effort must be explicit bounded strings.");
    }
    if (preregistration.protocol.baseline.routeId !== `${baseline.provider}:${baseline.selectionId}`) {
      throw new RoutingPolicyEvaluationError("The pilot baseline route must match the exact frozen baseline configuration.");
    }
    const source = this.telemetry.getOutcome(outcomeId)!;
    if (!source.contract.permittedProviderIds.includes(String(baseline.provider))) throw new RoutingPolicyEvaluationError("The baseline provider is outside the source scope.");
    for (const field of ["harnessSha256", "verifierSha256", "accountingProtocolSha256", "sampleSizeRationaleSha256"] as const) {
      if (!sha(value[field])) throw new RoutingPolicyEvaluationError(`A SHA-256 binding is required for ${field}.`);
    }
    if (!record(value.limits)) throw new RoutingPolicyEvaluationError("Matched execution limits are required.");
    const limits = value.limits;
    keys(limits, ["maxAdditionalApiUsd", "maxInputTokens", "maxOutputTokens", "maxModelCalls", "maxWallTimeMs"]);
    if (limits.maxAdditionalApiUsd !== 0 || ["maxInputTokens", "maxOutputTokens", "maxModelCalls", "maxWallTimeMs"].some(field =>
      typeof limits[field] !== "number" || !Number.isSafeInteger(limits[field]) || Number(limits[field]) <= 0)) {
      throw new RoutingPolicyEvaluationError("Positive bounded integer limits and the existing $0 additional API budget are required.");
    }
    if (!Array.isArray(value.cases) || value.cases.length !== family.cases.length || value.cases.length > 300) {
      throw new RoutingPolicyEvaluationError("Every registered target-family case must have one frozen input binding (maximum 300).");
    }
    const ids = new Set<string>(), inputs = new Set<string>(), requests = new Set<string>();
    const conditionFields = ["outcomeContractHash", "inputSetHash", "connectorsHash", "permissionsHash", "verifierPlanHash"];
    for (const binding of value.cases) {
      if (!record(binding)) throw new RoutingPolicyEvaluationError("Invalid evaluation case binding.");
      keys(binding, ["caseId", "originalInputSha256", "conditions"]);
      if (typeof binding.caseId !== "string" || !family.cases.some(item => item.id === binding.caseId) || ids.has(binding.caseId) ||
          !sha(binding.originalInputSha256) || requests.has(String(binding.originalInputSha256)) || !record(binding.conditions)) {
        throw new RoutingPolicyEvaluationError("Evaluation cases require distinct registered IDs and exact request hashes.");
      }
      keys(binding.conditions, conditionFields);
      const conditions = binding.conditions;
      if (conditionFields.some(field => !sha(conditions[field])) || inputs.has(String(conditions.inputSetHash))) {
        throw new RoutingPolicyEvaluationError("Evaluation input sets must be distinct with every pairing condition frozen.");
      }
      if ((proposal.sourceInputSha256s ?? [proposal.sourceInputSha256]).includes(String(binding.originalInputSha256))) throw new RoutingPolicyEvaluationError("The learning source or any of its request revisions cannot be an evaluation case.");
      ids.add(binding.caseId); requests.add(String(binding.originalInputSha256)); inputs.add(String(binding.conditions.inputSetHash));
    }
    const registration = structuredClone(value) as unknown as RoutingPolicyEvaluationRegistration;
    // Case binding order has no meaning; run order comes from the locked assignment.
    registration.cases.sort((a, b) => a.caseId.localeCompare(b.caseId));
    const candidatePolicySha256 = digest({ version: 1, scope: proposal.scopeSha256, taskFamily: proposal.taskFamily, configuration: proposal.configuration });
    const stablePolicySha256 = digest({ baseline, harnessSha256: registration.harnessSha256,
      strategyVersion: preregistration.protocol.baseline.frozenStrategyVersion });
    const manifestSha256 = digest({ proposalId: proposal.id, sourceSnapshotSha256: proposal.sourceSnapshotSha256,
      candidatePolicySha256, stablePolicySha256, registration });
    const id = digest({ evaluation: manifestSha256 });
    const prior = this.frozen(outcomeId).find(item => item.id === id);
    if (prior) return this.list(outcomeId).find(item => item.id === id)!;
    const observedInputs = this.telemetry.observedRequestInputHashes();
    for (const binding of registration.cases) {
      if (observedInputs.has(binding.originalInputSha256)) throw new RoutingPolicyEvaluationError("An evaluation request was already admitted or observed in a task revision; register separate cases before execution.", 409);
    }
    const gate = new PairedPilotGateService(registration.preregistration);
    const evaluation: FrozenEvaluation = { version: 1, id, proposalId: proposal.id, manifestSha256,
      sourceSnapshotSha256: proposal.sourceSnapshotSha256, candidatePolicySha256, stablePolicySha256,
      registeredAt: this.now().toISOString(), registration,
      assignments: registration.cases.map(binding => ({ caseId: binding.caseId,
        order: gate.assignedOrder(registration.targetFamilyId, binding.caseId) })) };
    await this.telemetry.appendOutcomeEvent({ id, outcomeId,
      sequence: this.telemetry.nextOutcomeEventSequence(outcomeId), graphRevision: source.graph.revision,
      type: "learning.policy_evaluation_registered", payload: { evaluation }, timestamp: evaluation.registeredAt });
    return this.list(outcomeId).find(item => item.id === id)!;
  }
}

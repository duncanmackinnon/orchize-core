import { createHash } from "node:crypto";
import type { OutcomeRecord, RoutePlan, RoutingPolicyProposal } from "@orchize/contracts";
import type { TelemetryStore } from "../telemetry/telemetry-store.js";
import { projectOutcomeLearningEvidence } from "./outcome-learning-evidence.js";
import { collectRequestLineage } from "./outcome-request-lineage.js";
import { projectLearningConsent } from "./outcome-learning-consent.js";

const digest = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
export const routingPolicyScope = (outcome: OutcomeRecord) => digest({ taskFamily: outcome.contract.taskFamily,
  dataPolicy: outcome.contract.dataPolicy, providers: [...outcome.contract.permittedProviderIds].sort() });
const scope = routingPolicyScope;
const configKey = (value: RoutingPolicyProposal["configuration"]) => JSON.stringify(value);
const selectionConfig = (selection: RoutePlan["models"][number]) => ({ provider: selection.provider,
  requestedModelId: selection.baseModelId ?? selection.id, selectionId: selection.id,
  reasoningEffort: selection.executionSettings?.reasoningEffort ?? null });

/** Proposals are prospective hypotheses. There is deliberately no dispatch/promotion method. */
export class RoutingPolicyProposals {
  constructor(private readonly telemetry: TelemetryStore, private readonly now = () => new Date()) {}

  private source(outcomeId: string) {
    const outcome = this.telemetry.getOutcome(outcomeId);
    if (!outcome) throw new Error("Outcome not found.");
    const evidence = projectOutcomeLearningEvidence({ outcome,
      requestLineage: collectRequestLineage(this.telemetry, outcome),
      attempts: this.telemetry.listExecutionAttempts(outcomeId), artifacts: this.telemetry.listOutcomeArtifacts(outcomeId),
      verifications: this.telemetry.listVerifications(outcomeId), economics: this.telemetry.listEconomicObservations(outcomeId),
      events: this.telemetry.listOutcomeEvents(outcomeId), externalActions: [] });
    return { outcome, evidence };
  }

  list(outcomeId?: string): RoutingPolicyProposal[] {
    return this.telemetry.listRoutingPolicyProposalEvents().filter(row => !outcomeId || row.outcomeId === outcomeId).map(row => {
      const proposal = row.payload.proposal as RoutingPolicyProposal;
      const retired = this.telemetry.listOutcomeEvents(row.outcomeId).some(event =>
        event.type === "learning.policy_retired" && event.payload.proposalId === proposal.id);
      const current = this.source(row.outcomeId);
      return { ...proposal, status: retired ? "retired" : !current.evidence.consent.enabled || current.evidence.snapshotSha256 !== proposal.sourceSnapshotSha256 ||
        scope(current.outcome) !== proposal.scopeSha256 ? "invalidated" : "proposed" };
    });
  }

  async propose(outcomeId: string, expectedSnapshotSha256: unknown): Promise<RoutingPolicyProposal> {
    if (typeof expectedSnapshotSha256 !== "string" || !/^[a-f0-9]{64}$/.test(expectedSnapshotSha256)) {
      throw new Error("A current learning snapshot SHA-256 is required.");
    }
    const { outcome, evidence } = this.source(outcomeId);
    if (evidence.snapshotSha256 !== expectedSnapshotSha256) throw new Error("Stale learning snapshot. Inspect the current outcome before proposing a policy.");
    if (!evidence.consent.enabled) throw new Error("Local routing learning is off for this task; explicit consent is required.");
    if (outcome.status !== "completed" || evidence.assessment?.status !== "accepted" || !evidence.originalInputSha256) {
      throw new Error("A policy hypothesis requires accepted current-plan work and a bound original admission.");
    }
    if (!outcome.contract.dataPolicy.allowCrossRunReuse) throw new Error("Cross-run reuse is disabled for this outcome.");
    if (!evidence.requestLineage?.complete || !evidence.requestLineage.currentInputSha256) throw new Error("Complete known request lineage is required before preparing a source hypothesis.");
    const currentAttempts = new Set(outcome.graph.nodes.flatMap(node => node.attemptIds));
    const configurations = evidence.configurations.filter(item => currentAttempts.has(item.attemptId) && item.executor === "routed_model");
    if (!configurations.length || configurations.some(item => item.status !== "succeeded" || !item.provider ||
        !item.requestedModelId || !item.selectionId || !item.requestedReasoningEffort)) {
      throw new Error("An exact successful model, selection and effort are required; incomplete or failed histories cannot qualify.");
    }
    const configuration = { provider: configurations[0]!.provider!, requestedModelId: configurations[0]!.requestedModelId!,
      selectionId: configurations[0]!.selectionId!, reasoningEffort: configurations[0]!.requestedReasoningEffort! };
    if (!outcome.contract.permittedProviderIds.includes(configuration.provider)) {
      throw new Error("The recorded configuration is outside the outcome provider scope.");
    }
    if (configurations.some(item => configKey({ provider: item.provider!, requestedModelId: item.requestedModelId!,
      selectionId: item.selectionId!, reasoningEffort: item.requestedReasoningEffort! }) !== configKey(configuration))) {
      throw new Error("Whole-outcome acceptance cannot isolate one configuration from a mixed-model result.");
    }
    const id = digest({ outcomeId, snapshot: evidence.snapshotSha256, configuration });
    const prior = this.list(outcomeId).find(item => item.id === id);
    if (prior) return prior;
    const proposal: RoutingPolicyProposal = { version: 1, id, sourceOutcomeId: outcomeId,
      sourceSnapshotSha256: evidence.snapshotSha256, sourceInputSha256: evidence.requestLineage.currentInputSha256,
      sourceInputSha256s: [...evidence.requestLineage.observedInputSha256s],
      scopeSha256: scope(outcome), taskFamily: evidence.taskFamily, configuration,
      createdAt: this.now().toISOString(), status: "proposed", limitation: "hypothesis_requires_separate_case_evaluation" };
    await this.event(outcome, "learning.policy_proposed", id, { proposal });
    return proposal;
  }

  async retire(outcomeId: string, proposalId: unknown): Promise<void> {
    const proposal = this.list(outcomeId).find(item => item.id === proposalId);
    if (!proposal) throw new Error("Policy proposal not found.");
    if (proposal.status === "retired") return;
    await this.event(this.source(outcomeId).outcome, "learning.policy_retired", digest({ retired: proposal.id }), { proposalId: proposal.id });
  }

  /** Compare against actual eligible candidates, with no candidate/ranking mutation or model call. */
  async observeShadow(outcome: OutcomeRecord, nodeId: string, route: RoutePlan): Promise<void> {
    if (!outcome.admission || !outcome.contract.dataPolicy.allowCrossRunReuse || !projectLearningConsent(outcome.id, this.telemetry.listOutcomeEvents(outcome.id)).enabled) return;
    const targetLineage = collectRequestLineage(this.telemetry, outcome);
    if (!targetLineage.complete || !targetLineage.currentInputSha256) return;
    const applicable = this.list().filter(proposal => proposal.status === "proposed" && proposal.scopeSha256 === scope(outcome) &&
      proposal.sourceOutcomeId !== outcome.id && !(proposal.sourceInputSha256s ?? [proposal.sourceInputSha256])
        .some(hash => targetLineage.observedInputSha256s.includes(hash)));
    for (const proposal of applicable) {
      const consent = projectLearningConsent(outcome.id, this.telemetry.listOutcomeEvents(outcome.id));
      if (!consent.enabled) return;
      if (!this.list(proposal.sourceOutcomeId).some(current => current.id === proposal.id && current.status === "proposed")) continue;
      const matching = route.candidates.find(candidate => candidate.eligible && candidate.models.length === 1 &&
        configKey(selectionConfig(candidate.models[0]!) as RoutingPolicyProposal["configuration"]) === configKey(proposal.configuration));
      const observationId = digest({ proposalId: proposal.id, target: outcome.id, revision: outcome.graph.revision, consentRevision: consent.revision, nodeId });
      const prior = this.telemetry.listOutcomeEvents(outcome.id).find(event => event.id === observationId);
      if (prior) continue;
      await this.event(outcome, "learning.policy_shadow", observationId, {
        proposalId: proposal.id, nodeId, consentRevision: consent.revision, inputSha256: targetLineage.currentInputSha256,
        eligible: Boolean(matching), candidateId: matching?.id ?? null,
        agreesWithSelectedRoute: Boolean(matching && route.models.length === 1 &&
          configKey(selectionConfig(route.models[0]!) as RoutingPolicyProposal["configuration"]) === configKey(proposal.configuration)),
        selected: route.models.map(selectionConfig), applied: false,
        evidenceKind: "observational_route_comparison", promotionEligible: false
      });
    }
  }

  private async event(outcome: OutcomeRecord, type: string, id: string, payload: Record<string, unknown>) {
    await this.telemetry.appendOutcomeEvent({ id, outcomeId: outcome.id,
      sequence: this.telemetry.nextOutcomeEventSequence(outcome.id), graphRevision: outcome.graph.revision,
      type, payload, timestamp: this.now().toISOString() });
  }
}

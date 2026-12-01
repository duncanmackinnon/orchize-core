import { createHash, randomUUID } from "node:crypto";
import type {
  BenchmarkCalibrationCampaign,
  BenchmarkCalibrationPlan,
  BenchmarkCalibrationSnapshot,
  BenchmarkCalibrationTarget,
  BenchmarkObservation,
  BenchmarkSuiteV2,
  CapabilityRequirement,
  FusionPanel,
  FusionPanelProposal,
  ModelCapabilityAssessment,
  ModelDescriptor,
  TaskType
} from "@orchize/contracts";
import type { RouterConfig } from "../config.js";
import {
  parseModelReference,
  providerForConfiguredModel
} from "../config.js";
import type { ProviderConnectionService } from "../providers/provider-connections.js";
import type { ProviderRegistry } from "../providers/provider-registry.js";
import type { TelemetryStore } from "../telemetry/telemetry-store.js";
import type { BenchmarkV2Runner } from "./benchmark-v2-runner.js";
import { capabilityRequirementsForTask } from "../capabilities/capability-taxonomy.js";
import { proposeComplementaryFusionPanel } from "./complementary-panel-planner.js";

const TERMINAL_CAMPAIGN_STATUSES = new Set([
  "completed",
  "budget_exhausted",
  "cancelled",
  "failed",
  "interrupted"
]);

export interface CapabilityAssessmentProvider {
  assessModel(
    model: ModelDescriptor,
    requirements: CapabilityRequirement[]
  ): ModelCapabilityAssessment | undefined;
}

export class BenchmarkCalibrationService {
  private readonly controllers = new Map<string, AbortController>();

  constructor(
    private readonly config: RouterConfig,
    private readonly runner: BenchmarkV2Runner,
    private readonly telemetry: TelemetryStore,
    private readonly suites: BenchmarkSuiteV2[],
    private readonly providers: ProviderRegistry,
    private readonly panels: FusionPanel[],
    private readonly connections: ProviderConnectionService,
    private readonly onChanged: () => void,
    private readonly capabilityEvidence?: CapabilityAssessmentProvider
  ) {
    const interruptedCampaignIds: string[] = [];
    for (const campaign of this.telemetry.listBenchmarkCampaigns()) {
      if (campaign.status !== "queued" && campaign.status !== "running") continue;
      interruptedCampaignIds.push(campaign.id);
      campaign.status = "interrupted";
      campaign.error =
        "The router stopped during calibration. Completed observations remain valid; start calibration again to collect the missing evidence.";
      campaign.updatedAt = new Date().toISOString();
      campaign.completedAt = campaign.updatedAt;
      void this.telemetry.saveBenchmarkCampaign(campaign);
    }
    if (interruptedCampaignIds.length) {
      void this.runner
        .cancelInterruptedCampaignRuns(interruptedCampaignIds)
        .then(() => this.onChanged())
        .catch((error) =>
          this.telemetry.logEvent("benchmark.recovery_failed", {
            campaignIds: interruptedCampaignIds,
            error: error instanceof Error ? error.message : String(error)
          })
        );
    }
    void this.reconcileGeneratedPanelQualification().catch((error) =>
      this.telemetry.logEvent("fusion_panel.qualification_reconciliation_failed", {
        error: error instanceof Error ? error.message : String(error)
      })
    );
  }

  snapshot(maxBudgetUsd?: number, suiteId?: string): BenchmarkCalibrationSnapshot {
    const campaigns = this.telemetry.listBenchmarkCampaigns(10);
    return {
      plan: this.plan(maxBudgetUsd, suiteId),
      activeCampaign: campaigns.find(
        (campaign) => !TERMINAL_CAMPAIGN_STATUSES.has(campaign.status)
      ),
      recentCampaigns: campaigns,
      updatedAt: new Date().toISOString()
    };
  }

  plan(maxBudgetUsd?: number, suiteId?: string): BenchmarkCalibrationPlan {
    const spend = this.telemetry.getSpendSummary(
      this.config.spendLimits,
      this.config.maxTaskBudgetUsd
    );
    const available = Math.max(
      0,
      Math.min(spend.daily.remainingUsd, spend.monthly.remainingUsd)
    );
    const requested =
      maxBudgetUsd === undefined
        ? Math.min(2, Math.max(0, available))
        : Math.max(0, maxBudgetUsd);
    const cappedBudget = Math.min(requested, available);
    const plan = buildCalibrationPlan({
      config: this.config,
      suites: this.suites,
      models: this.providers.listModels(),
      panels: this.panels,
      executableProviders: this.connections.executableProviderIds(),
      maxBudgetUsd: cappedBudget,
      suiteId,
      capabilityEvidence: this.capabilityEvidence
    });
    for (const target of plan.targets) {
      const panel = target.panelProposal?.panel;
      if (!panel) continue;
      const existingIndex = this.panels.findIndex(
        (candidate) => candidate.id === panel.id
      );
      if (existingIndex >= 0) {
        this.panels[existingIndex] = panel;
      } else {
        this.panels.push(panel);
      }
      this.telemetry.saveGeneratedFusionPanel(panel);
    }
    return plan;
  }

  async start(input: {
    maxBudgetUsd?: number;
    suiteId?: string;
  } = {}): Promise<BenchmarkCalibrationCampaign> {
    const active = this.telemetry
      .listBenchmarkCampaigns(10)
      .find((campaign) => !TERMINAL_CAMPAIGN_STATUSES.has(campaign.status));
    if (active) {
      throw new Error("A benchmark calibration campaign is already running.");
    }
    const plan = this.plan(input.maxBudgetUsd, input.suiteId);
    if (!plan.ready || !plan.suiteId) {
      throw new Error(
        plan.blockers.join(" ") || "Benchmark calibration is not ready."
      );
    }
    const now = new Date().toISOString();
    const campaign: BenchmarkCalibrationCampaign = {
      id: randomUUID(),
      status: "queued",
      plan,
      completedRuns: 0,
      passedRuns: 0,
      costUsd: 0,
      economicCostUsd: 0,
      economicRuns: 0,
      apiEquivalentCostUsd: 0,
      apiEquivalentRuns: 0,
      observationIds: [],
      currentLabel: "Preparing isolated functional fixtures",
      createdAt: now,
      updatedAt: now
    };
    await this.telemetry.saveBenchmarkCampaign(campaign);
    const controller = new AbortController();
    this.controllers.set(campaign.id, controller);
    void this.execute(campaign, controller);
    this.onChanged();
    return campaign;
  }

  async cancel(id: string): Promise<BenchmarkCalibrationCampaign> {
    const campaign = this.telemetry
      .listBenchmarkCampaigns(50)
      .find((candidate) => candidate.id === id);
    if (!campaign) throw new Error("Benchmark campaign not found.");
    if (TERMINAL_CAMPAIGN_STATUSES.has(campaign.status)) return campaign;
    this.controllers.get(id)?.abort();
    campaign.status = "cancelled";
    campaign.currentLabel = "Cancelled; completed evidence was retained";
    campaign.updatedAt = new Date().toISOString();
    campaign.completedAt = campaign.updatedAt;
    await this.telemetry.saveBenchmarkCampaign(campaign);
    this.onChanged();
    return campaign;
  }

  private async execute(
    campaign: BenchmarkCalibrationCampaign,
    controller: AbortController
  ): Promise<void> {
    const suite = this.suites.find(
      (candidate) => candidate.id === campaign.plan.suiteId
    );
    if (!suite) {
      await this.fail(campaign, "The selected benchmark suite is no longer available.");
      return;
    }
    campaign.status = "running";
    campaign.currentLabel = "Running paired functional cases";
    campaign.updatedAt = new Date().toISOString();
    await this.telemetry.saveBenchmarkCampaign(campaign);
    this.onChanged();
    try {
      const observations = await this.runner.run(
        suite,
        campaign.plan.targets.map((target) => ({
          kind: target.kind,
          id: target.id
        })),
        {
          campaignId: campaign.id,
          maxTotalCostUsd: campaign.plan.maxBudgetUsd,
          perRunMaxCostUsd: campaign.plan.perRunBudgetUsd,
          signal: controller.signal,
          onObservation: async (observation) => {
            updateCampaignFromObservation(campaign, observation);
            await this.telemetry.saveBenchmarkCampaign(campaign);
            this.onChanged();
          }
        }
      );
      if (controller.signal.aborted) return;
      const spent = observations.reduce(
        (sum, observation) => sum + observation.totalCostUsd,
        0
      );
      await this.reconcileGeneratedPanelQualification();
      campaign.status =
        observations.length < campaign.plan.totalRuns &&
        spent >= campaign.plan.maxBudgetUsd * 0.99
          ? "budget_exhausted"
          : "completed";
      campaign.currentLabel =
        campaign.status === "completed"
          ? "Calibration complete; route evidence recalculated"
          : "Budget cap reached; partial evidence retained";
      campaign.updatedAt = new Date().toISOString();
      campaign.completedAt = campaign.updatedAt;
      await this.telemetry.saveBenchmarkCampaign(campaign);
    } catch (error) {
      if (controller.signal.aborted) return;
      await this.fail(
        campaign,
        error instanceof Error ? error.message : String(error)
      );
    } finally {
      this.controllers.delete(campaign.id);
      this.onChanged();
    }
  }

  private async reconcileGeneratedPanelQualification(): Promise<void> {
    const profiles = this.telemetry.listBenchmarkProfiles();
    const enabled: string[] = [];
    const disabled: string[] = [];
    for (const panel of this.panels) {
      if (panel.origin !== "generated_benchmark") continue;
      const shouldEnable =
        panel.allowedTaskTypes.length > 0 &&
        panel.allowedTaskTypes.every((taskType) =>
          profiles.some(
            (profile) =>
              profile.strategy === "fusion_panel" &&
              profile.modelOrPanel === panel.id &&
              profile.taskType === taskType &&
              profile.qualificationStatus === "qualified" &&
              profile.usableByRouter
          )
        );
      if (panel.enabled === shouldEnable) continue;
      panel.enabled = shouldEnable;
      this.telemetry.saveGeneratedFusionPanel(panel);
      (shouldEnable ? enabled : disabled).push(panel.id);
    }
    if (!enabled.length && !disabled.length) return;
    await this.telemetry.logEvent("fusion_panel.qualification_reconciled", {
      enabled,
      disabled,
      policy:
        "Generated panels execute automatically only after every allowed task type has a qualified functional profile."
    });
    this.onChanged();
  }

  private async fail(
    campaign: BenchmarkCalibrationCampaign,
    message: string
  ): Promise<void> {
    campaign.status = "failed";
    campaign.error = message;
    campaign.currentLabel = "Calibration stopped; completed evidence was retained";
    campaign.updatedAt = new Date().toISOString();
    campaign.completedAt = campaign.updatedAt;
    await this.telemetry.saveBenchmarkCampaign(campaign);
  }
}

export function buildCalibrationPlan(input: {
  config: RouterConfig;
  suites: BenchmarkSuiteV2[];
  models: ModelDescriptor[];
  panels: FusionPanel[];
  executableProviders: string[];
  maxBudgetUsd: number;
  suiteId?: string;
  capabilityEvidence?: CapabilityAssessmentProvider;
}): BenchmarkCalibrationPlan {
  const blockers: string[] = [];
  const warnings: string[] = [];
  const suite = selectSuite(input.suites, input.suiteId);
  if (!suite) {
    blockers.push(
      input.suiteId
        ? "The requested functional benchmark suite was not found."
        : "No benchmark suite has at least five distinct cases for one task type."
    );
  }
  const taskType = suite ? dominantTaskType(suite) : undefined;
  const cases = suite && taskType
    ? suite.cases.filter((item) => item.taskSpec.taskType === taskType)
    : [];
  const readyProviders = new Set(input.executableProviders);
  if (!readyProviders.size) {
    blockers.push(
      "Connect and smoke-test or verify at least one executable model provider first."
    );
  }
  const requiresTools = cases.some((item) =>
    item.taskSpec.requiredCapabilities.includes("tools")
  );
  const candidates = input.models.filter(
    (model) =>
      model.enabled &&
      model.health.available &&
      readyProviders.has(model.provider) &&
      model.capabilities.chat &&
      (!requiresTools || model.capabilities.tools) &&
      hasKnownCostSemantics(model)
  );
  const requirements = mergedCapabilityRequirements(cases);
  const measured = rankCapabilityCandidates(
    candidates,
    requirements,
    input.capabilityEvidence
  );
  const strongMeasured = measured[0];
  const strong =
    strongMeasured?.model ??
    configuredCandidate(input.config, candidates, "frontier") ??
    [...candidates].sort(
      (left, right) => strengthProxy(right) - strengthProxy(left)
    )[0];
  const cheapMeasured = selectMeasuredValueCandidate(measured, strong);
  const cheap =
    cheapMeasured?.model ??
    configuredCandidateExcluding(
      input.config,
      candidates,
      "cheap",
      strong
    ) ??
    [...candidates]
      .filter(
        (candidate) =>
          !strong || modelKey(candidate) !== modelKey(strong)
      )
      .sort((left, right) => weightedPrice(left) - weightedPrice(right))[0] ??
    strong;
  const targets: BenchmarkCalibrationTarget[] = [];
  if (cheap) {
    targets.push(
      modelTarget(
        cheap,
        "cheap_candidate",
        "Cheap candidate",
        cheapMeasured?.assessment
      )
    );
  }
  if (strong && modelKey(strong) !== (cheap ? modelKey(cheap) : undefined)) {
    targets.push(
      modelTarget(
        strong,
        "strong_reference",
        "Strong reference",
        strongMeasured?.assessment
      )
    );
  }
  if (input.capabilityEvidence && measured.length === 0) {
    warnings.push(
      "No route-eligible third-party capability evidence matched these executable models and task realms. Calibration targets use catalog proxies so this campaign can create local functional evidence."
    );
  } else if (input.capabilityEvidence && measured.length === 1) {
    warnings.push(
      "Only one executable model has matching third-party capability evidence. The other target is intentionally exploratory and must earn trust through this local functional campaign."
    );
  } else if (
    input.capabilityEvidence &&
    measured.length > 1 &&
    !cheapMeasured
  ) {
    warnings.push(
      "No cheaper benchmark-measured model cleared the conservative capability bound. The cheap target is exploratory and cannot be promoted until local verification supports it."
    );
  }
  if (targets.filter((target) => target.kind === "model").length < 2) {
    blockers.push(
      "Calibration needs two distinct executable, tool-capable routes with known cost semantics."
    );
  }
  const estimatedPanelRunBudget =
    taskType && cases.length
      ? Math.min(
          input.config.maxTaskBudgetUsd,
          input.maxBudgetUsd /
            Math.max(1, cases.length * (targets.length + 1))
        )
      : 0;
  const panelProposal =
    taskType && estimatedPanelRunBudget > 0
      ? proposeComplementaryFusionPanel({
          taskType,
          requirements,
          models: candidates,
          evidence: input.capabilityEvidence,
          maxPanelBudgetUsd: estimatedPanelRunBudget,
          maxTaskBudgetUsd: input.config.maxTaskBudgetUsd
        })
      : undefined;
  const configuredPanel = taskType
    ? input.panels.find(
        (candidate) =>
          candidate.enabled &&
          candidate.allowedTaskTypes.includes(taskType) &&
          panelIsExecutable(
            candidate,
            input.config,
            input.models,
            readyProviders
          )
      )
    : undefined;
  const exploratoryPanel =
    taskType &&
    estimatedPanelRunBudget > 0 &&
    !panelProposal &&
    !configuredPanel
      ? proposeExploratoryFusionPanel({
          taskType,
          requirements,
          models: candidates,
          maxPanelBudgetUsd: estimatedPanelRunBudget
        })
      : undefined;
  if (panelProposal) {
    targets.push({
      kind: "panel",
      id: panelProposal.panel.id,
      role: "fusion_candidate",
      selectionEvidence: "generated_complementary_panel",
      label: `Measured complement experiment · ${panelProposal.panel.name}`,
      capabilityLowerBound:
        panelProposal.expectedCapabilityLowerBound,
      capabilityCoverage: panelProposal.expectedCoverage,
      capabilitySourceIds: panelProposal.sourceIds,
      capabilityBenchmarkIds: panelProposal.benchmarkIds,
      panelProposal
    });
  } else if (configuredPanel) {
    targets.push({
      kind: "panel",
      id: configuredPanel.id,
      role: "fusion_candidate",
      selectionEvidence: "configured_panel",
      label: `Configured fusion experiment · ${configuredPanel.name}`
    });
    if (input.capabilityEvidence) {
      warnings.push(
        "No affordable pair had independently measured, complementary realm strengths. The configured panel remains an unproven experiment."
      );
    }
  } else if (exploratoryPanel) {
    targets.push({
      kind: "panel",
      id: exploratoryPanel.panel.id,
      role: "fusion_candidate",
      selectionEvidence: "generated_exploratory_panel",
      label: `Exploratory diversity panel · ${exploratoryPanel.panel.name}`,
      panelProposal: exploratoryPanel
    });
    warnings.push(
      "This panel uses two distinct affordable routes to test whether diversity helps. No complementary-strength claim is made until paired functional evidence proves one."
    );
  } else {
    warnings.push(
      input.capabilityEvidence
        ? "No affordable complementary panel could be justified from current realm evidence, and no executable configured panel matches this task type. Calibration will compare single models only."
        : "No executable fusion panel matches this task type; calibration will compare single models only."
    );
  }
  if (input.maxBudgetUsd <= 0) {
    blockers.push("The daily or monthly BYOK spend envelope has no budget left.");
  }
  const totalRuns = cases.length * targets.length;
  const perRunBudgetUsd =
    totalRuns > 0
      ? Math.min(
          input.config.maxTaskBudgetUsd,
          Math.max(0.01, input.maxBudgetUsd / totalRuns)
        )
      : 0;
  if (perRunBudgetUsd < 0.05 && totalRuns > 0) {
    warnings.push(
      "The selected cap leaves less than $0.05 per run; stronger routes may hit their hard budget before verification."
    );
  }
  return {
    suiteId: suite?.id,
    suiteName: suite?.name,
    taskType,
    caseCount: cases.length,
    targets,
    totalRuns,
    maxBudgetUsd: round(input.maxBudgetUsd, 4),
    perRunBudgetUsd: round(perRunBudgetUsd, 4),
    ready: blockers.length === 0,
    blockers,
    warnings
  };
}

function updateCampaignFromObservation(
  campaign: BenchmarkCalibrationCampaign,
  observation: BenchmarkObservation
): void {
  if (campaign.observationIds.includes(observation.id)) return;
  campaign.observationIds.push(observation.id);
  campaign.completedRuns = campaign.observationIds.length;
  campaign.passedRuns += observation.passFail ? 1 : 0;
  campaign.costUsd = round(campaign.costUsd + observation.totalCostUsd, 6);
  if (observation.economicCostUsd !== undefined) {
    campaign.economicCostUsd = round(
      (campaign.economicCostUsd ?? 0) + observation.economicCostUsd,
      6
    );
    campaign.economicRuns = (campaign.economicRuns ?? 0) + 1;
  }
  if (observation.apiEquivalentCostUsd !== undefined) {
    campaign.apiEquivalentCostUsd = round(
      (campaign.apiEquivalentCostUsd ?? 0) + observation.apiEquivalentCostUsd,
      6
    );
    campaign.apiEquivalentRuns = (campaign.apiEquivalentRuns ?? 0) + 1;
  }
  campaign.currentLabel = `${observation.caseId} · ${observation.modelOrPanel}`;
  campaign.updatedAt = new Date().toISOString();
}

function selectSuite(
  suites: BenchmarkSuiteV2[],
  requested?: string
): BenchmarkSuiteV2 | undefined {
  if (requested) return suites.find((suite) => suite.id === requested);
  return [...suites]
    .filter(
      (suite) =>
        suite.visibility !== "regression" &&
        dominantCaseCount(suite) >= 5
    )
    .sort((left, right) => {
      const leftSoftware = dominantTaskType(left) === "test_repair" ? 1 : 0;
      const rightSoftware = dominantTaskType(right) === "test_repair" ? 1 : 0;
      return (
        (right.defaultPriority ?? 0) -
          (left.defaultPriority ?? 0) ||
        rightSoftware - leftSoftware ||
        dominantCaseCount(right) - dominantCaseCount(left)
      );
    })[0];
}

function dominantTaskType(suite: BenchmarkSuiteV2): TaskType | undefined {
  const counts = new Map<TaskType, number>();
  for (const benchmarkCase of suite.cases) {
    counts.set(
      benchmarkCase.taskSpec.taskType,
      (counts.get(benchmarkCase.taskSpec.taskType) ?? 0) + 1
    );
  }
  return [...counts.entries()].sort((left, right) => right[1] - left[1])[0]?.[0];
}

function dominantCaseCount(suite: BenchmarkSuiteV2): number {
  const taskType = dominantTaskType(suite);
  return taskType
    ? suite.cases.filter((item) => item.taskSpec.taskType === taskType).length
    : 0;
}

function configuredCandidate(
  config: RouterConfig,
  candidates: ModelDescriptor[],
  role: "cheap" | "frontier"
): ModelDescriptor | undefined {
  const id = config.models[role];
  const provider =
    config.modelProviders?.[role] ??
    providerForConfiguredModel(config, id) ??
    config.defaultProvider;
  return candidates.find(
    (candidate) => candidate.id === id && candidate.provider === provider
  );
}

function configuredCandidateExcluding(
  config: RouterConfig,
  candidates: ModelDescriptor[],
  role: "cheap" | "frontier",
  excluded?: ModelDescriptor
): ModelDescriptor | undefined {
  const configured = configuredCandidate(config, candidates, role);
  return configured &&
    (!excluded || modelKey(configured) !== modelKey(excluded))
    ? configured
    : undefined;
}

function mergedCapabilityRequirements(
  cases: BenchmarkSuiteV2["cases"]
): CapabilityRequirement[] {
  const requirements = new Map<string, CapabilityRequirement>();
  for (const benchmarkCase of cases) {
    for (const requirement of capabilityRequirementsForTask(
      benchmarkCase.taskSpec
    )) {
      const current = requirements.get(requirement.domain);
      if (!current || requirement.weight > current.weight) {
        requirements.set(requirement.domain, requirement);
      }
    }
  }
  return [...requirements.values()].sort(
    (left, right) =>
      right.weight - left.weight ||
      left.domain.localeCompare(right.domain)
  );
}

interface AssessedCandidate {
  model: ModelDescriptor;
  assessment: ModelCapabilityAssessment;
}

function rankCapabilityCandidates(
  models: ModelDescriptor[],
  requirements: CapabilityRequirement[],
  evidence?: CapabilityAssessmentProvider
): AssessedCandidate[] {
  if (!evidence || requirements.length === 0) return [];
  return models
    .map((model) => ({
      model,
      assessment: evidence.assessModel(model, requirements)
    }))
    .filter(
      (
        candidate
      ): candidate is {
        model: ModelDescriptor;
        assessment: ModelCapabilityAssessment;
      } =>
        Boolean(
          candidate.assessment &&
            candidate.assessment.evidenceCount > 0 &&
            candidate.assessment.coverage > 0
        )
    )
    .sort(
      (left, right) =>
        right.assessment.lowerBound - left.assessment.lowerBound ||
        right.assessment.coverage - left.assessment.coverage ||
        right.assessment.score - left.assessment.score ||
        right.assessment.confidence - left.assessment.confidence ||
        weightedPrice(left.model) - weightedPrice(right.model)
    );
}

function selectMeasuredValueCandidate(
  measured: AssessedCandidate[],
  strong?: ModelDescriptor
): AssessedCandidate | undefined {
  if (!strong || measured.length < 2) return undefined;
  const bestLowerBound = measured[0]?.assessment.lowerBound ?? 0;
  const plausibleLowerBound = bestLowerBound * 0.7;
  return measured
    .filter(
      (candidate) =>
        modelKey(candidate.model) !== modelKey(strong) &&
        candidate.assessment.coverage >= 0.5 &&
        candidate.assessment.lowerBound >= plausibleLowerBound
    )
    .sort(
      (left, right) =>
        weightedPrice(left.model) - weightedPrice(right.model) ||
        right.assessment.lowerBound - left.assessment.lowerBound ||
        right.assessment.coverage - left.assessment.coverage
    )[0];
}

function panelIsExecutable(
  panel: FusionPanel,
  config: RouterConfig,
  models: ModelDescriptor[],
  readyProviders: Set<string>
): boolean {
  const memberKeys = panel.models.map((reference) =>
    resolvedModelKey(reference, config, models)
  );
  if (
    memberKeys.some((key) => !key) ||
    new Set(memberKeys.filter(Boolean)).size < 2
  ) {
    return false;
  }
  const refs = [
    ...panel.models,
    panel.judgeModel,
    panel.synthesisModel
  ].filter((value): value is string => Boolean(value));
  return refs.every((reference) => {
    const parsed = parseModelReference(reference);
    const descriptor = models.find(
      (model) =>
        model.id === parsed.id &&
        (!parsed.provider || model.provider === parsed.provider)
    );
    const provider =
      parsed.provider ??
      descriptor?.provider ??
      providerForConfiguredModel(config, parsed.id) ??
      config.defaultProvider;
    return Boolean(
      descriptor?.enabled &&
        descriptor.health.available &&
        descriptor.capabilities.chat &&
        readyProviders.has(provider)
    );
  });
}

function resolvedModelKey(
  reference: string,
  config: RouterConfig,
  models: ModelDescriptor[]
): string | undefined {
  const parsed = parseModelReference(reference);
  const descriptor = models.find(
    (model) =>
      model.id === parsed.id &&
      (!parsed.provider || model.provider === parsed.provider)
  );
  if (descriptor) return modelKey(descriptor);
  const provider =
    parsed.provider ?? providerForConfiguredModel(config, parsed.id);
  return provider ? `${provider}:${parsed.id}` : undefined;
}

function proposeExploratoryFusionPanel(input: {
  taskType: TaskType;
  requirements: CapabilityRequirement[];
  models: ModelDescriptor[];
  maxPanelBudgetUsd: number;
}): FusionPanelProposal | undefined {
  const members = [...input.models]
    .sort(
      (left, right) =>
        costSemanticsRank(left) - costSemanticsRank(right) ||
        weightedPrice(left) - weightedPrice(right) ||
        strengthProxy(right) - strengthProxy(left) ||
        modelKey(left).localeCompare(modelKey(right))
    )
    .filter(
      (candidate, index, all) =>
        all.findIndex((item) => modelKey(item) === modelKey(candidate)) === index
    )
    .slice(0, 2);
  if (members.length < 2) return undefined;
  const strongest = [...members].sort(
    (left, right) => strengthProxy(right) - strengthProxy(left)
  )[0]!;
  const memberReferences = members.map(modelKey);
  const signature = createHash("sha256")
    .update(`${input.taskType}:${memberReferences.sort().join("|")}`)
    .digest("hex")
    .slice(0, 10);
  const estimatedPanelCostUsd = Math.min(
    input.maxPanelBudgetUsd,
    members.reduce((sum, member) => sum + estimatedModelCallCost(member), 0) +
      estimatedModelCallCost(strongest) * 2
  );
  const now = new Date().toISOString();
  const panel: FusionPanel = {
    id: `exploratory-${input.taskType}-${signature}`,
    name: members.map((member) => member.displayName).join(" + "),
    models: memberReferences,
    judgeModel: modelKey(strongest),
    synthesisModel: modelKey(strongest),
    maxBudgetUsd: input.maxPanelBudgetUsd,
    allowedTaskTypes: [input.taskType],
    enabled: false,
    origin: "generated_benchmark",
    capabilityDomains: input.requirements.map((item) => item.domain),
    rationale:
      "Two distinct affordable executable routes are being paired as a result-blind diversity experiment. Their complementarity is unknown and must be established by the same isolated functional cases used for the single-model baselines.",
    generatedAt: now
  };
  return {
    panel,
    taskType: input.taskType,
    capabilityRequirements: input.requirements,
    complementarityScore: 0,
    expectedCapabilityLowerBound: 0,
    expectedCoverage: 0,
    estimatedPanelCostUsd: round(estimatedPanelCostUsd, 6),
    memberEvidence: members.map((member) => ({
      model: member.id,
      provider: member.provider,
      aggregateLowerBound: 0,
      coverage: 0,
      strongestDomains: [],
      weightedPriceIndex: weightedPrice(member)
    })),
    sourceIds: [],
    benchmarkIds: [],
    rationale: panel.rationale!,
    createdAt: now
  };
}

function modelTarget(
  model: ModelDescriptor,
  role: BenchmarkCalibrationTarget["role"],
  label: string,
  assessment?: ModelCapabilityAssessment
): BenchmarkCalibrationTarget {
  return {
    kind: "model",
    id: modelKey(model),
    role,
    label: `${label} · ${model.displayName}`,
    provider: model.provider,
    selectionEvidence: assessment
      ? "third_party_capability"
      : "catalog_proxy",
    capabilityLowerBound: assessment
      ? round(assessment.lowerBound, 4)
      : undefined,
    capabilityCoverage: assessment
      ? round(assessment.coverage, 4)
      : undefined,
    capabilitySourceIds: assessment?.sourceIds,
    capabilityBenchmarkIds: assessment?.benchmarkIds
  };
}

function modelKey(model: ModelDescriptor): string {
  return `${model.provider}:${model.id}`;
}

function weightedPrice(model: ModelDescriptor): number {
  return (
    model.pricing.inputPerMillionUsd +
    model.pricing.outputPerMillionUsd * 4
  );
}

function hasKnownCostSemantics(model: ModelDescriptor): boolean {
  return (
    weightedPrice(model) > 0 ||
    model.provider === "local" ||
    model.metadata?.local === true ||
    model.metadata?.billingMode === "subscription" ||
    model.metadata?.pricingSemantics === "capacity_opportunity_cost"
  );
}

function costSemanticsRank(model: ModelDescriptor): number {
  if (model.provider === "local" || model.metadata?.local === true) return 0;
  if (
    model.metadata?.billingMode === "subscription" ||
    model.metadata?.pricingSemantics === "capacity_opportunity_cost"
  ) {
    return 1;
  }
  return 2;
}

function estimatedModelCallCost(model: ModelDescriptor): number {
  return (
    (6_000 / 1_000_000) * model.pricing.inputPerMillionUsd +
    (1_000 / 1_000_000) * model.pricing.outputPerMillionUsd
  );
}

function strengthProxy(model: ModelDescriptor): number {
  return (
    Number(model.capabilities.reasoning) * 100 +
    Number(model.capabilities.structuredOutput) * 30 +
    Number(model.capabilities.tools) * 20 +
    Math.log10(Math.max(1, model.contextWindow)) * 5 +
    Math.log10(Math.max(1, model.maxOutputTokens)) * 3 +
    Math.log10(Math.max(1, weightedPrice(model)))
  );
}

function round(value: number, digits: number): number {
  const factor = 10 ** digits;
  return Math.round(value * factor) / factor;
}

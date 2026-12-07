import type {
  BenchmarkEconomicCostBasis,
  BenchmarkObservation,
  CapacitySource,
  ModelCharge,
  ModelDescriptor,
  ModelPricing
} from "@orchize/contracts";
import { modelBilling } from "../providers/model-billing.js";
import type { CapacityService } from "../capacity/capacity-service.js";
import type { ProviderRegistry } from "../providers/provider-registry.js";
import type { TelemetryStore } from "../telemetry/telemetry-store.js";

export interface BenchmarkEconomicsInput {
  runId: string;
  latencyMs: number;
  incrementalCostUsd: number;
}

export type BenchmarkEconomicsMeasurement = Pick<
  BenchmarkObservation,
  | "incrementalCostUsd"
  | "economicCostUsd"
  | "economicCostBasis"
  | "apiEquivalentCostUsd"
  | "costAssumptions"
>;

export interface BenchmarkEconomicsReconciliation {
  observationsUpdated: number;
  campaignsUpdated: number;
}

/**
 * Converts provider billing telemetry into comparable task economics without
 * relabelling already-paid or local capacity as API spend.
 */
export class BenchmarkEconomicsEstimator {
  constructor(
    private readonly providers: ProviderRegistry,
    private readonly telemetry: TelemetryStore,
    private readonly capacity?: CapacityService,
    private readonly localComputeUsdPerHour = 0.1
  ) {}

  estimate(input: BenchmarkEconomicsInput): BenchmarkEconomicsMeasurement {
    const incrementalCostUsd = nonnegative(input.incrementalCostUsd) ?? 0;
    const charges = this.telemetry.listRunModelCharges(input.runId);
    if (!charges.length) {
      return incrementalCostUsd > 0
        ? {
            incrementalCostUsd,
            economicCostUsd: incrementalCostUsd,
            economicCostBasis: "legacy_incremental_spend",
            apiEquivalentCostUsd: incrementalCostUsd,
            costAssumptions: [
              "No per-call cost provenance was available; the measured incremental spend is retained as legacy task economics."
            ]
          }
        : {
            incrementalCostUsd,
            economicCostBasis: "unknown",
            costAssumptions: [
              "No model charge was recorded, so this result cannot qualify as cost evidence."
            ]
          };
    }

    let economicCostUsd = 0;
    let economicsKnown = true;
    let apiEquivalentCostUsd = 0;
    let apiEquivalentKnown = true;
    let includesLocal = false;
    const bases = new Set<BenchmarkEconomicCostBasis>();
    const assumptions = new Set<string>();
    const persistedRun = this.telemetry.getRun(input.runId);
    const routeModels = persistedRun?.routePlan?.models ?? [];
    const allLocalRoute =
      routeModels.length > 0 &&
      routeModels.every((selection) => {
        const descriptor = this.providers.descriptor(
          selection.baseModelId ?? selection.id,
          selection.provider
        );
        return selection.provider === "local" || (descriptor !== undefined && isLocalModel(descriptor));
      });

    for (const charge of charges) {
      const descriptor = this.providers.descriptor(
        charge.model,
        charge.provider
      );
      if (isLocalRoute(charge, descriptor) || allLocalRoute) {
        includesLocal = true;
        if (!isLocalRoute(charge, descriptor) && allLocalRoute) {
          assumptions.add(
            "A legacy aggregate fusion charge was identified as local from its persisted all-local route plan."
          );
        }
        const equivalent = this.apiEquivalentForCharge(charge);
        if (equivalent === undefined) apiEquivalentKnown = false;
        else apiEquivalentCostUsd += equivalent;
        continue;
      }
      if (isSubscriptionRoute(charge, descriptor)) {
        const opportunityCost = descriptor
          ? estimateTokenCost(charge, descriptor.pricing)
          : undefined;
        if (opportunityCost === undefined || opportunityCost <= 0) {
          economicsKnown = false;
        } else {
          economicCostUsd += opportunityCost;
          bases.add("subscription_capacity_estimate");
          assumptions.add(
            "Subscription capacity uses the current pace-adjusted opportunity price; the fixed monthly commitment remains in the capacity ledger."
          );
        }
        const equivalent = this.apiEquivalentForCharge(charge);
        if (equivalent === undefined) apiEquivalentKnown = false;
        else apiEquivalentCostUsd += equivalent;
        continue;
      }

      const directCost = nonnegative(charge.totalCostUsd);
      if (directCost === undefined || directCost <= 0) {
        economicsKnown = false;
        apiEquivalentKnown = false;
        continue;
      }
      economicCostUsd += directCost;
      apiEquivalentCostUsd += directCost;
      bases.add(directCostBasis(charge));
    }

    if (includesLocal) {
      const localCost =
        (Math.max(0, input.latencyMs) / 3_600_000) *
        this.localComputeUsdPerHour;
      if (!Number.isFinite(localCost) || localCost <= 0) {
        economicsKnown = false;
      } else {
        economicCostUsd += localCost;
        bases.add("local_compute_estimate");
        assumptions.add(
          `Local task compute is estimated from benchmark wall time at $${this.localComputeUsdPerHour.toFixed(4)} per hour (configurable with ALTCANVAS_LOCAL_COMPUTE_USD_PER_HOUR).`
        );
      }
    }

    const economicCostBasis = economicsKnown
      ? bases.size === 1
        ? [...bases][0]!
        : bases.size > 1
          ? "mixed"
          : "unknown"
      : "unknown";
    return {
      incrementalCostUsd,
      economicCostUsd:
        economicsKnown && economicCostUsd > 0 ? economicCostUsd : undefined,
      economicCostBasis,
      apiEquivalentCostUsd:
        apiEquivalentKnown ? apiEquivalentCostUsd : undefined,
      costAssumptions: [...assumptions]
    };
  }

  /**
   * Repairs stored observations produced before fusion calls were persisted per
   * member. The original latency, tokens, outcomes, and route plan remain the
   * source of truth; no success or counterfactual result is fabricated.
   */
  async reconcileStoredObservations(
    limit = 10_000
  ): Promise<BenchmarkEconomicsReconciliation> {
    let observations = this.telemetry.listBenchmarkObservations(limit);
    let observationsUpdated = 0;
    for (const observation of observations) {
      if (
        !observation.runId ||
        (observation.economicCostUsd !== undefined &&
          observation.economicCostUsd > 0 &&
          observation.economicCostBasis &&
          observation.economicCostBasis !== "unknown")
      ) {
        continue;
      }
      const measurement = this.estimate({
        runId: observation.runId,
        latencyMs: observation.latencyMs,
        incrementalCostUsd:
          observation.incrementalCostUsd ?? observation.totalCostUsd
      });
      if (
        measurement.economicCostUsd === undefined ||
        measurement.economicCostBasis === "unknown"
      ) {
        continue;
      }
      await this.telemetry.saveBenchmarkObservation({
        ...observation,
        ...measurement
      });
      observationsUpdated += 1;
    }

    if (observationsUpdated > 0) {
      observations = this.telemetry.listBenchmarkObservations(limit);
    }
    const byId = new Map(observations.map((observation) => [observation.id, observation]));
    let campaignsUpdated = 0;
    for (const campaign of this.telemetry.listBenchmarkCampaigns(1_000)) {
      const campaignObservations = campaign.observationIds
        .map((id) => byId.get(id))
        .filter((observation): observation is BenchmarkObservation => Boolean(observation));
      if (!campaignObservations.length) continue;
      const economic = campaignObservations.filter(hasKnownEconomics);
      const apiEquivalent = campaignObservations.filter(
        (observation) => observation.apiEquivalentCostUsd !== undefined
      );
      const next = {
        completedRuns: campaignObservations.length,
        passedRuns: campaignObservations.filter((observation) => observation.passFail)
          .length,
        costUsd: roundedSum(
          campaignObservations.map(
            (observation) => observation.incrementalCostUsd ?? observation.totalCostUsd
          )
        ),
        economicCostUsd: roundedSum(
          economic.map((observation) => observation.economicCostUsd ?? 0)
        ),
        economicRuns: economic.length,
        apiEquivalentCostUsd: roundedSum(
          apiEquivalent.map((observation) => observation.apiEquivalentCostUsd ?? 0)
        ),
        apiEquivalentRuns: apiEquivalent.length
      };
      if (
        campaign.completedRuns === next.completedRuns &&
        campaign.passedRuns === next.passedRuns &&
        campaign.costUsd === next.costUsd &&
        campaign.economicCostUsd === next.economicCostUsd &&
        campaign.economicRuns === next.economicRuns &&
        campaign.apiEquivalentCostUsd === next.apiEquivalentCostUsd &&
        campaign.apiEquivalentRuns === next.apiEquivalentRuns
      ) {
        continue;
      }
      await this.telemetry.saveBenchmarkCampaign({
        ...campaign,
        ...next,
        updatedAt: new Date().toISOString()
      });
      campaignsUpdated += 1;
    }
    return { observationsUpdated, campaignsUpdated };
  }

  private apiEquivalentForCharge(charge: ModelCharge): number | undefined {
    const source = this.capacity
      ?.listSources()
      .find((candidate) => sourceExecutesProvider(candidate, charge.provider));
    const pricing = apiEquivalentPricing(source);
    return pricing ? estimateTokenCost(charge, pricing) : undefined;
  }
}

function hasKnownEconomics(observation: BenchmarkObservation): boolean {
  return (
    observation.economicCostUsd !== undefined &&
    observation.economicCostUsd > 0 &&
    observation.economicCostBasis !== undefined &&
    observation.economicCostBasis !== "unknown"
  );
}

function roundedSum(values: number[]): number {
  return Math.round(values.reduce((sum, value) => sum + value, 0) * 1_000_000) /
    1_000_000;
}

function isLocalRoute(
  charge: ModelCharge,
  descriptor: ModelDescriptor | undefined
): boolean {
  return charge.provider === "local" || (descriptor !== undefined && isLocalModel(descriptor));
}

function isLocalModel(descriptor: ModelDescriptor): boolean {
  const billing = modelBilling(descriptor);
  return billing.kind === "free" && billing.source === "local";
}

function isSubscriptionRoute(
  charge: ModelCharge,
  descriptor: ModelDescriptor | undefined
): boolean {
  return (
    charge.costSource === "subscription_included" ||
    (descriptor !== undefined && modelBilling(descriptor).kind === "subscription")
  );
}

function directCostBasis(charge: ModelCharge): BenchmarkEconomicCostBasis {
  if (charge.costSource === "provider_reported") return "provider_reported";
  if (charge.costSource === "catalog_estimate") return "catalog_estimate";
  return "legacy_incremental_spend";
}

function sourceExecutesProvider(
  source: CapacitySource,
  provider: string
): boolean {
  return (
    source.enabled &&
    String(source.metadata?.executionProvider ?? source.provider ?? "") ===
      provider
  );
}

function apiEquivalentPricing(
  source: CapacitySource | undefined
): ModelPricing | undefined {
  const value = source?.metadata?.apiEquivalentPricing;
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return undefined;
  }
  const record = value as Record<string, unknown>;
  const inputPerMillionUsd = nonnegative(record.inputPerMillionUsd);
  const outputPerMillionUsd = nonnegative(record.outputPerMillionUsd);
  if (inputPerMillionUsd === undefined || outputPerMillionUsd === undefined) {
    return undefined;
  }
  return {
    inputPerMillionUsd,
    outputPerMillionUsd,
    cacheReadPerMillionUsd: nonnegative(record.cachedInputPerMillionUsd),
    cacheWritePerMillionUsd: nonnegative(record.cacheWriteInputPerMillionUsd)
  };
}

function estimateTokenCost(
  charge: ModelCharge,
  pricing: ModelPricing
): number | undefined {
  const cachedInputTokens = Math.min(
    Math.max(0, charge.cachedInputTokens ?? 0),
    Math.max(0, charge.inputTokens)
  );
  const cacheWriteInputTokens = Math.min(
    Math.max(0, charge.cacheWriteInputTokens ?? 0),
    Math.max(0, charge.inputTokens - cachedInputTokens)
  );
  const uncachedInputTokens = Math.max(
    0,
    charge.inputTokens - cachedInputTokens - cacheWriteInputTokens
  );
  const value =
    (uncachedInputTokens / 1_000_000) * pricing.inputPerMillionUsd +
    (cachedInputTokens / 1_000_000) *
      (pricing.cacheReadPerMillionUsd ?? pricing.inputPerMillionUsd) +
    (cacheWriteInputTokens / 1_000_000) *
      (pricing.cacheWritePerMillionUsd ?? pricing.inputPerMillionUsd) +
    (Math.max(0, charge.outputTokens) / 1_000_000) *
      pricing.outputPerMillionUsd;
  return Number.isFinite(value) ? Math.max(0, value) : undefined;
}

function nonnegative(value: unknown): number | undefined {
  const parsed = Number(value);
  return value !== undefined &&
    value !== null &&
    Number.isFinite(parsed) &&
    parsed >= 0
    ? parsed
    : undefined;
}

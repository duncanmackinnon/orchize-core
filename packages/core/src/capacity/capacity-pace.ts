import type {
  AntigravityQuotaPoolId,
  CapacityPaceInference,
  CapacityProviderMeasurement,
  CapacityQuotaWindow
} from "@orchize/contracts";

/**
 * Pluggable quota-measurement reader interface. Open-core pacing operates on
 * normalized `CapacityProviderMeasurement` snapshots from any reader or fixture.
 */
export interface CapacityRateLimitReader {
  read(sourceId?: string): Promise<CapacityProviderMeasurement>;
}

export interface SubscriptionPlanProfile {
  planType: string;
  displayName: string;
  monthlyCostUsd: number;
  proMultiplier: number;
  hasFiveHourRefresh: boolean;
  hasWeeklyCeiling: boolean;
}

export type QuotaPoolResolver = (
  modelId: string,
  displayName?: string,
  livePools?: ReadonlyArray<{ id: string; name?: string; description?: string }>
) => AntigravityQuotaPoolId;

export type SubscriptionPlanProfileResolver = (
  rawPlanType: string | undefined
) => SubscriptionPlanProfile;

export function selectPlanningWindow(
  windows: CapacityQuotaWindow[]
): CapacityQuotaWindow | undefined {
  const exhausted = windows.find((window) => window.remainingPercent <= 0.01);
  if (exhausted) return exhausted;
  return (
    windows.find((window) => window.kind === "weekly") ??
    [...windows].sort(
      (left, right) =>
        (right.windowDurationMinutes ?? 0) -
        (left.windowDurationMinutes ?? 0)
    )[0]
  );
}

/**
 * Infer whether quota consumption is behind, on, or ahead of elapsed window
 * time, and project reserve exhaustion timestamps for opportunity-cost pacing.
 */
export function inferCapacityPace(
  window: CapacityQuotaWindow,
  now = new Date()
): CapacityPaceInference {
  const used = clamp(window.usedPercent, 0, 1);
  const remaining = clamp(window.remainingPercent, 0, 1);
  const resetTime = window.resetsAt
    ? new Date(window.resetsAt).getTime()
    : Number.NaN;
  const durationMinutes = window.windowDurationMinutes;
  const hoursUntilReset = Number.isFinite(resetTime)
    ? Math.max(0, (resetTime - now.getTime()) / 3_600_000)
    : undefined;
  const elapsedPercent =
    hoursUntilReset !== undefined && durationMinutes && durationMinutes > 0
      ? clamp(1 - (hoursUntilReset * 60) / durationMinutes, 0, 1)
      : undefined;
  const ratio =
    elapsedPercent !== undefined
      ? used / Math.max(elapsedPercent, 0.01)
      : undefined;
  const projectedUsage =
    elapsedPercent !== undefined && elapsedPercent > 0
      ? clamp(used / Math.max(elapsedPercent, 0.01), 0, 10)
      : undefined;
  const projectedUnused =
    projectedUsage === undefined ? undefined : Math.max(0, 1 - projectedUsage);

  let status: CapacityPaceInference["status"] = "unknown";
  let recommendation =
    "Use observed outcomes while Orchize learns this capacity window.";
  if (remaining <= 0.01) {
    status = "exhausted";
    recommendation =
      "Use the cheapest verified API or local route until this Codex window resets.";
  } else if (
    hoursUntilReset !== undefined &&
    hoursUntilReset <= Math.min(12, (durationMinutes ?? 7200) / 600)
  ) {
    status = "near_reset";
    recommendation =
      "Use the remaining Codex capacity for meaningful work before it resets; keep trivial work on a cheap route.";
  } else if (ratio !== undefined && used >= 0.15 && ratio > 1.35) {
    status = "overusing";
    recommendation = `Codex consumption is ahead of ${window.kind === "weekly" ? "weekly" : "rolling-window"} pace. Reserve it for high-value or difficult work and divert routine tasks to cheaper verified routes.`;
  } else if (
    ratio !== undefined &&
    elapsedPercent !== undefined &&
    elapsedPercent >= 0.15 &&
    ratio < 0.7
  ) {
    status = "underusing";
    recommendation =
      "Codex capacity is behind pace. Prefer it for meaningful eligible work so paid capacity does not expire unused.";
  } else if (elapsedPercent !== undefined) {
    status = "on_pace";
    recommendation =
      "Use Codex for meaningful eligible work and keep low-value tasks on the cheapest sufficient route.";
  }

  return {
    status,
    windowDurationMinutes: durationMinutes,
    usageConsumedPercent: round(used),
    elapsedPercent:
      elapsedPercent === undefined ? undefined : round(elapsedPercent),
    consumptionToTimeRatio: ratio === undefined ? undefined : round(ratio),
    projectedUsageAtResetPercent:
      projectedUsage === undefined ? undefined : round(projectedUsage),
    projectedUnusedPercent:
      projectedUnused === undefined ? undefined : round(projectedUnused),
    projectedReserveAt:
      elapsedPercent !== undefined &&
      elapsedPercent >= 0.05 &&
      durationMinutes &&
      used > 0 &&
      (projectedUsage ?? 0) >= 0.99
        ? new Date(
            now.getTime() +
              (Math.max(0, 0.99 - used) / used) *
                elapsedPercent *
                durationMinutes *
                60_000
          ).toISOString()
        : undefined,
    hoursUntilReset:
      hoursUntilReset === undefined ? undefined : round(hoursUntilReset),
    confidence:
      elapsedPercent === undefined || elapsedPercent < 0.05
        ? "estimated"
        : "known",
    recommendation
  };
}

/**
 * Preserve the planning window unless another window is exhausted or burning
 * too quickly. A healthy weekly allowance cannot hide a stressed 5-hour pool.
 */
export function constrainingCapacityPace(
  windows: Array<{ windowId: string; pace: CapacityPaceInference }>,
  planningWindowId?: string
): CapacityPaceInference | undefined {
  const pressure = (pace: CapacityPaceInference) =>
    pace.status === "exhausted" ? 2 : pace.status === "overusing" ? 1 : 0;
  const planning =
    windows.find((item) => item.windowId === planningWindowId) ?? windows[0];
  return windows.reduce(
    (selected, item) =>
      !selected || pressure(item.pace) > pressure(selected.pace)
        ? item
        : selected,
    planning
  )?.pace;
}

/** Default vendor-agnostic pool resolver when no plugin overrides it. */
export function defaultResolveQuotaPool(
  modelId: string,
  displayName?: string,
  livePools?: ReadonlyArray<{ id: string; name?: string; description?: string }>
): AntigravityQuotaPoolId {
  if (livePools?.length) {
    const cleanDisplay = (displayName ?? "")
      .replace(/\s*\((?:Low|Medium|High|XHigh|Ultra)\)\s*$/i, "")
      .trim()
      .toLowerCase();
    const idNormalized = modelId
      .toLowerCase()
      .replace(/-(?:tiered-)?(?:minimal|low|medium|high|xhigh|ultra|max)$/, "")
      .replace(/-/g, " ")
      .replace(/(\d)\s+(\d)/g, "$1.$2");
    const candidates = [cleanDisplay, idNormalized].filter(Boolean);
    for (const pool of livePools) {
      const desc = (pool.description ?? "").toLowerCase();
      if (!desc) continue;
      if (candidates.some((token) => desc.includes(token))) {
        return pool.id === "gemini" ||
          pool.id === "claude_gpt" ||
          pool.id === "argon"
          ? pool.id
          : classifyDefaultQuotaPool(pool.id || pool.name || "", pool.name);
      }
    }
  }
  const fallback = classifyDefaultQuotaPool(modelId, displayName);
  if (
    fallback === "argon" &&
    livePools?.length &&
    !livePools.some((pool) => pool.id === "argon") &&
    livePools.some((pool) => pool.id === "gemini")
  ) {
    return "gemini";
  }
  return fallback;
}

function classifyDefaultQuotaPool(
  nameOrModelId: string,
  displayName?: string
): AntigravityQuotaPoolId {
  const label = displayName ? `${nameOrModelId} ${displayName}` : nameOrModelId;
  if (/(?:^|[\s:_-])argon(?:$|[\s:_-])|orchestrator/i.test(label)) {
    return "argon";
  }
  if (/(?:^|[\s:_-])(?:claude|gpt)(?:$|[\s:_-])|\b3p\b/i.test(label)) {
    return "claude_gpt";
  }
  return "gemini";
}

/** Default subscription plan profile resolver used when no vendor plugin is loaded. */
export function defaultSubscriptionPlanProfile(
  rawPlanType: string | undefined
): SubscriptionPlanProfile {
  const normalized = (rawPlanType ?? "pro")
    .trim()
    .toLowerCase()
    .replace(/[\s-]+/g, "_");
  if (normalized.includes("20x")) {
    return {
      planType: "ultra_20x",
      displayName: "Google AI Ultra (20x)",
      monthlyCostUsd: 199.99,
      proMultiplier: 20,
      hasFiveHourRefresh: true,
      hasWeeklyCeiling: true
    };
  }
  if (normalized.includes("5x")) {
    return {
      planType: "ultra_5x",
      displayName: "Google AI Ultra (5x)",
      monthlyCostUsd: 99.99,
      proMultiplier: 5,
      hasFiveHourRefresh: true,
      hasWeeklyCeiling: true
    };
  }
  if (normalized.includes("ultra")) {
    return {
      planType: "ultra",
      displayName: "Google AI Ultra",
      monthlyCostUsd: 99.99,
      proMultiplier: 5,
      hasFiveHourRefresh: true,
      hasWeeklyCeiling: true
    };
  }
  if (normalized === "free" || normalized.includes("free_tier")) {
    return {
      planType: "free",
      displayName: "Google AI Free",
      monthlyCostUsd: 0,
      proMultiplier: 0.25,
      hasFiveHourRefresh: false,
      hasWeeklyCeiling: true
    };
  }
  return {
    planType: "pro",
    displayName: "Google AI Pro",
    monthlyCostUsd: 19.99,
    proMultiplier: 1,
    hasFiveHourRefresh: true,
    hasWeeklyCeiling: true
  };
}

function round(value: number): number {
  return Math.round(value * 10_000) / 10_000;
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, Number.isFinite(value) ? value : min));
}

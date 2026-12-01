import type { CapacityProviderMeasurement } from "@orchize/contracts";

export const SUBSCRIPTION_RESERVE_FRACTION = 0.01;
const MAX_MEASUREMENT_AGE_MS = 60_000;

export type SubscriptionReserveProvider = "codex" | "antigravity";

export interface SubscriptionReserveHold {
  provider: SubscriptionReserveProvider;
  observedAt: string;
  blockingWindowIds: string[];
  /** Earliest possible release, not permission to dispatch without a fresh read. */
  recheckAfter?: string;
  reason?: "reserve" | "usage_limit";
  /** A refusal may arrive before account status reflects exhaustion. */
  awaitingExhaustedObservation?: boolean;
}

export type SubscriptionReserveDecision =
  | { state: "unknown"; reason: string }
  | { state: "available" }
  | { state: "held"; hold: SubscriptionReserveHold };

export function subscriptionReserveProvider(
  measurement: Pick<CapacityProviderMeasurement, "provider" | "integrationId">
): SubscriptionReserveProvider {
  if (
    measurement.integrationId === "google_ai_plan_status" ||
    measurement.provider === "google" ||
    measurement.provider === "antigravity"
  ) {
    return "antigravity";
  }
  return "codex";
}

// Check every window: a healthy weekly planning window cannot override an
// exhausted five-hour window, and an exhausted weekly ceiling blocks even when
// a five-hour rolling window would otherwise refresh. Percentages here are
// provider fractions, not inferred token counts or prices.
export function subscriptionReserveDecision(
  measurement: CapacityProviderMeasurement,
  now = new Date()
): SubscriptionReserveDecision {
  const observed = Date.parse(measurement.observedAt);
  const age = now.getTime() - observed;
  if (
    measurement.status !== "connected" ||
    !Number.isFinite(age) ||
    age < 0 ||
    age > MAX_MEASUREMENT_AGE_MS
  ) {
    return {
      state: "unknown",
      reason: "A fresh connected capacity measurement is required"
    };
  }
  if (!measurement.windows.length) {
    return { state: "unknown", reason: "No quota windows were reported" };
  }
  for (const window of measurement.windows) {
    const windowAge = now.getTime() - Date.parse(window.observedAt);
    if (
      !Number.isFinite(window.remainingPercent) ||
      window.remainingPercent < 0 ||
      window.remainingPercent > 1 ||
      !Number.isFinite(windowAge) ||
      windowAge < 0 ||
      windowAge > MAX_MEASUREMENT_AGE_MS ||
      (window.resetsAt !== undefined &&
        (!Number.isFinite(Date.parse(window.resetsAt)) ||
          Date.parse(window.resetsAt) <= now.getTime()))
    ) {
      return {
        state: "unknown",
        reason: "Quota window is invalid, stale or awaiting a measured reset"
      };
    }
  }
  const blocking = measurement.windows.filter(
    (window) => window.remainingPercent <= SUBSCRIPTION_RESERVE_FRACTION
  );
  if (!blocking.length) return { state: "available" };
  const resets = blocking.map((window) => window.resetsAt);
  const recheckAfter = resets.every((reset): reset is string => reset !== undefined)
    ? new Date(
        Math.max(...resets.map((reset) => Date.parse(reset)))
      ).toISOString()
    : undefined;
  return {
    state: "held",
    hold: {
      provider: subscriptionReserveProvider(measurement),
      observedAt: measurement.observedAt,
      blockingWindowIds: blocking.map((window) => window.id),
      recheckAfter
    }
  };
}

export class SubscriptionReserveError extends Error {
  constructor(readonly hold: SubscriptionReserveHold) {
    super(
      "Subscription work paused at the observed 1% reserve; waiting for fresh capacity above the reserve in every window."
    );
    this.name = "SubscriptionReserveError";
  }
}

/** Recovery must cover the exact provider and windows which caused the hold. */
export function subscriptionRecoveryReady(
  hold: SubscriptionReserveHold,
  measurement: CapacityProviderMeasurement,
  now = new Date()
): boolean {
  return (
    !hold.awaitingExhaustedObservation &&
    subscriptionReserveProvider(measurement) === hold.provider &&
    Date.parse(measurement.observedAt) >= Date.parse(hold.observedAt) &&
    hold.blockingWindowIds.every((id) =>
      measurement.windows.some((window) => window.id === id)
    ) &&
    subscriptionReserveDecision(measurement, now).state === "available"
  );
}

/**
 * Resolves the tightest remaining capacity fraction across 5-hour rolling and
 * weekly subscription windows, or undefined when no window has been measured.
 */
export function effectiveCapacityRemainingPercent(input: {
  remainingPercent?: number;
  fiveHourRemainingPercent?: number;
  weeklyRemainingPercent?: number;
  minWindowRemainingPercent?: number;
}): number | undefined {
  const candidates = [
    input.minWindowRemainingPercent,
    input.fiveHourRemainingPercent,
    input.weeklyRemainingPercent,
    input.remainingPercent
  ].filter(
    (value): value is number =>
      typeof value === "number" && Number.isFinite(value)
  );
  if (!candidates.length) return undefined;
  return Math.max(0, Math.min(1, Math.min(...candidates)));
}

/**
 * Computes a continuous routing opportunity price ($/1M tokens equivalent, NOT
 * cash spent) reflecting live remaining quota across 5h/weekly windows and pace.
 * Higher scarcity sharply raises opportunity cost so tasks automatically shift
 * toward models/services with more capacity left before hitting the 1% wall.
 */
export function subscriptionCapacityOpportunityPrice(input: {
  remainingPercent?: number;
  fiveHourRemainingPercent?: number;
  weeklyRemainingPercent?: number;
  minWindowRemainingPercent?: number;
  paceStatus?: string;
  poolDrainWeight?: number;
}): number {
  const weight =
    typeof input.poolDrainWeight === "number" &&
    Number.isFinite(input.poolDrainWeight) &&
    input.poolDrainWeight > 0
      ? input.poolDrainWeight
      : 1;
  const minRemaining = effectiveCapacityRemainingPercent(input);
  if (
    input.paceStatus === "exhausted" ||
    (minRemaining !== undefined && minRemaining <= SUBSCRIPTION_RESERVE_FRACTION)
  ) {
    return 100;
  }

  const pressuringWindow =
    input.paceStatus === "overusing" ||
    (input.fiveHourRemainingPercent !== undefined &&
      input.fiveHourRemainingPercent <= 0.15) ||
    (input.weeklyRemainingPercent !== undefined &&
      input.weeklyRemainingPercent <= 0.25);

  if (pressuringWindow) {
    let base: number;
    if (minRemaining === undefined || minRemaining >= 0.5) {
      base = 8;
    } else if (minRemaining <= 0.05) {
      base = 36;
    } else if (minRemaining <= 0.1) {
      base = 20;
    } else if (minRemaining <= 0.25) {
      base = 12;
    } else {
      // Smoothly taper from 12 at 25% remaining down to 8 at 50% remaining.
      base = 8 + ((0.5 - minRemaining) / 0.25) * 4;
    }
    return Math.round(base * weight * 1_000_000) / 1_000_000;
  }

  if (minRemaining === undefined) {
    // Unmeasured subscription routes are kept moderately above freshly measured
    // full-headroom services while remaining orders of magnitude below paid APIs.
    return Math.max(0.0001, Math.round(0.12 * weight * 1_000_000) / 1_000_000);
  }

  // Blend tightest window with joint 5h*weekly pressure when both are known so
  // dual-window depletion raises opportunity cost smoothly and monotonically.
  const blendedRemaining =
    input.fiveHourRemainingPercent !== undefined &&
    input.weeklyRemainingPercent !== undefined
      ? 0.85 * minRemaining +
        0.15 *
          Math.max(
            0,
            Math.min(1, input.fiveHourRemainingPercent * input.weeklyRemainingPercent)
          )
      : minRemaining;
  const paceFactor =
    input.paceStatus === "near_reset"
      ? 0.7
      : input.paceStatus === "underusing"
        ? 0.75
        : 1;
  // Base $0.06/M at 100% remaining rises continuously as remaining approaches 1%,
  // ensuring non-zero precision even for small (~1k token) prompts.
  const scarcity = 1 / Math.pow(Math.max(blendedRemaining, 0.02), 1.35);
  return Math.max(
    0.0001,
    Math.round(0.06 * scarcity * paceFactor * weight * 1_000_000) / 1_000_000
  );
}

/**
 * Multiplier >= 0.75 scaling model task cost / capability-per-dollar relative to
 * remaining subscription quota. Returns 1 when no live quota metadata exists.
 */
export function capacityScarcityMultiplier(
  metadata?: Record<string, unknown>
): number {
  if (!metadata) return 1;
  const paceStatus =
    typeof metadata.capacityPaceStatus === "string"
      ? metadata.capacityPaceStatus
      : undefined;
  const remaining = effectiveCapacityRemainingPercent({
    remainingPercent:
      typeof metadata.capacityRemainingPercent === "number"
        ? metadata.capacityRemainingPercent
        : undefined,
    fiveHourRemainingPercent:
      typeof metadata.fiveHourRemainingPercent === "number"
        ? metadata.fiveHourRemainingPercent
        : undefined,
    weeklyRemainingPercent:
      typeof metadata.weeklyRemainingPercent === "number"
        ? metadata.weeklyRemainingPercent
        : undefined,
    minWindowRemainingPercent:
      typeof metadata.capacityMinRemainingPercent === "number"
        ? metadata.capacityMinRemainingPercent
        : undefined
  });
  if (
    remaining === undefined &&
    (paceStatus === undefined || paceStatus === "unknown")
  ) {
    return 1;
  }
  if (
    paceStatus === "exhausted" ||
    (remaining !== undefined && remaining <= SUBSCRIPTION_RESERVE_FRACTION)
  ) {
    return 1000;
  }
  const baseScarcity =
    remaining !== undefined
      ? 1 / Math.pow(Math.max(remaining, 0.02), 1.35)
      : 1;
  if (paceStatus === "overusing") {
    return Math.round(Math.max(4, baseScarcity * 1.5) * 10_000) / 10_000;
  }
  const paceFactor =
    paceStatus === "near_reset"
      ? 0.7
      : paceStatus === "underusing"
        ? 0.8
        : 1;
  return Math.round(Math.max(0.75, baseScarcity * paceFactor) * 10_000) / 10_000;
}

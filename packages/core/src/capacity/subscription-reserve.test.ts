import assert from "node:assert/strict";
import { test } from "node:test";
import type { CapacityProviderMeasurement, CapacityQuotaWindow } from "@orchize/contracts";
import {
  subscriptionReserveDecision,
  subscriptionRecoveryReady,
  subscriptionReserveProvider
} from "./subscription-reserve.js";

const now = new Date("2026-10-19T18:00:00Z");
function window(id: string, remainingPercent: number, resetsAt = "2026-10-19T20:00:00Z"): CapacityQuotaWindow {
  return { id, kind: "rolling", remainingPercent, usedPercent: 1 - remainingPercent,
    observedAt: now.toISOString(), resetsAt };
}
function measurement(windows: CapacityQuotaWindow[], overrides: Partial<CapacityProviderMeasurement> = {}): CapacityProviderMeasurement {
  return { id: "measurement", sourceId: "capacity:chatgpt-plus", provider: "openai",
    integrationId: "codex_app_server_status", status: "connected", windows,
    selectedWindow: windows.at(-1), observedAt: now.toISOString(), ...overrides };
}

test("all quota windows gate dispatch; weekly planning selection cannot hide five-hour reserve", () => {
  const decision = subscriptionReserveDecision(measurement([window("five-hour", 0.01), window("weekly", 0.8)]), now);
  assert.equal(decision.state, "held");
  if (decision.state === "held") assert.deepEqual(decision.hold.blockingWindowIds, ["five-hour"]);
  assert.equal(subscriptionReserveDecision(measurement([window("five-hour", 0.5), window("weekly", 0.005)]), now).state, "held");
  assert.equal(subscriptionReserveDecision(measurement([window("five-hour", 0.011), window("weekly", 0.8)]), now).state, "available");
});

test("recovery cannot drop an original blocker, precede the hold, or guess past an unmeasured refusal", () => {
  const hold = { provider: "codex" as const, observedAt: now.toISOString(), blockingWindowIds: ["five-hour", "weekly"] };
  assert.equal(subscriptionRecoveryReady(hold, measurement([window("weekly", 0.9)]), now), false);
  const healthy = measurement([window("five-hour", 0.9), window("weekly", 0.9)]);
  assert.equal(subscriptionRecoveryReady(hold, healthy, now), true);
  assert.equal(subscriptionRecoveryReady({ ...hold, observedAt: new Date(now.getTime() + 1).toISOString() }, healthy, now), false);
  assert.equal(subscriptionRecoveryReady({ ...hold, awaitingExhaustedObservation: true }, healthy, now), false);
});

test("passing a reset timestamp cannot replace a fresh provider observation", () => {
  const atReset = measurement([window("five-hour", 0, now.toISOString())]);
  assert.equal(subscriptionReserveDecision(atReset, now).state, "unknown");
  const stale = measurement([window("five-hour", 0.8)]);
  assert.equal(subscriptionReserveDecision(stale, new Date(now.getTime() + 60_001)).state, "unknown");
  stale.observedAt = new Date(now.getTime() + 1).toISOString();
  assert.equal(subscriptionReserveDecision(stale, now).state, "unknown");
});

test("missing, failed, invalid or stale windows never certify recovered capacity", () => {
  assert.equal(subscriptionReserveDecision(measurement([]), now).state, "unknown");
  for (const remaining of [NaN, Infinity, -0.1, 1.1]) {
    assert.equal(subscriptionReserveDecision(measurement([window("invalid", remaining)]), now).state, "unknown");
  }
  const unavailable = measurement([window("five-hour", 0.8)]);
  unavailable.status = "unavailable";
  assert.equal(subscriptionReserveDecision(unavailable, now).state, "unknown");
  const stale = measurement([window("five-hour", 0.8)]);
  stale.windows[0]!.observedAt = "2026-10-18T18:00:00Z";
  assert.equal(subscriptionReserveDecision(stale, now).state, "unknown");
});

test("a release estimate includes every blocker and stays unknown if any reset is missing", () => {
  const windows = [window("five-hour", 0.01), window("weekly", 0, "2026-10-20T18:00:00Z")];
  let decision = subscriptionReserveDecision(measurement(windows), now);
  assert.equal(decision.state, "held");
  if (decision.state === "held") assert.equal(decision.hold.recheckAfter, "2026-10-20T18:00:00.000Z");
  windows[0]!.resetsAt = undefined;
  decision = subscriptionReserveDecision(measurement(windows), now);
  if (decision.state === "held") assert.equal(decision.hold.recheckAfter, undefined);
});

test("subscriptionReserveProvider identifies Antigravity and Codex measurements accurately", () => {
  assert.equal(
    subscriptionReserveProvider({ provider: "google", integrationId: "google_ai_plan_status" }),
    "antigravity"
  );
  assert.equal(
    subscriptionReserveProvider({ provider: "antigravity", integrationId: "any" }),
    "antigravity"
  );
  assert.equal(
    subscriptionReserveProvider({ provider: "openai", integrationId: "codex_app_server_status" }),
    "codex"
  );
});

test("Google AI / Antigravity 1% exhaustion triggers Antigravity hold and recovers independently of Codex", () => {
  const agyExhausted = measurement([window("google:five_hour", 0.005), window("google:weekly", 0.7)], {
    sourceId: "capacity:google-ai-pro",
    provider: "google",
    integrationId: "google_ai_plan_status"
  });

  const decision = subscriptionReserveDecision(agyExhausted, now);
  assert.equal(decision.state, "held");
  if (decision.state === "held") {
    assert.equal(decision.hold.provider, "antigravity");
    assert.deepEqual(decision.hold.blockingWindowIds, ["google:five_hour"]);

    // Codex measurement cannot recover an Antigravity hold
    const codexMeasurement = measurement([window("five-hour", 0.8), window("weekly", 0.9)], {
      sourceId: "capacity:chatgpt-plus",
      provider: "openai",
      integrationId: "codex_app_server_status"
    });
    assert.equal(subscriptionRecoveryReady(decision.hold, codexMeasurement, now), false);

    // Healthy Antigravity measurement does recover it
    const agyRecovered = measurement([window("google:five_hour", 0.8), window("google:weekly", 0.7)], {
      sourceId: "capacity:google-ai-pro",
      provider: "google",
      integrationId: "google_ai_plan_status"
    });
    assert.equal(subscriptionRecoveryReady(decision.hold, agyRecovered, now), true);
  }
});

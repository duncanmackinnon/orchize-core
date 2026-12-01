import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { CapacityProviderMeasurement, LocalUsageEvent } from "@orchize/contracts";
import {
  buildUsageLedgerReport,
  calibrateProviderBurnRates
} from "./quota-burn-calibrator.js";

function codexEvent(input: {
  id: string;
  ts: string;
  sessionId?: string;
  model: string;
  effort?: string;
  uncached: number;
  cached?: number;
  output?: number;
  pUsed?: number;
  wUsed?: number;
  isSubagent?: boolean;
}): LocalUsageEvent {
  return {
    id: input.id,
    provider: "openai",
    surface: "codex",
    quotaPool: "codex",
    sessionId: input.sessionId ?? "sess-main",
    isSubagent: input.isSubagent,
    model: input.model,
    effort: input.effort,
    uncachedInputTokens: input.uncached,
    cachedInputTokens: input.cached ?? 0,
    cacheWriteInputTokens: 0,
    outputTokens: input.output ?? 0,
    reasoningTokens: 0,
    window5hUsedPercent: input.pUsed,
    window5hResetsAt: "2026-11-26T20:00:00.000Z",
    windowWeeklyUsedPercent: input.wUsed,
    windowWeeklyResetsAt: "2026-12-01T00:00:00.000Z",
    observedAt: input.ts
  };
}

describe("quota-burn-calibrator", () => {
  it("separates clean, concurrent-subagent mixed, and external quota burn and normalizes empirical drain weights", () => {
    const t0 = Date.parse("2026-11-26T10:00:00.000Z");
    const ts = (min: number) => new Date(t0 + min * 60_000).toISOString();

    const events: LocalUsageEvent[] = [
      // Baseline snapshot at t=0
      codexEvent({ id: "e0", ts: ts(0), model: "gpt-6.2-sol", effort: "medium", uncached: 0, pUsed: 0, wUsed: 0 }),
      // Clean intervals 1-3: gpt-6.2-sol|medium uses 1M weighted each -> +2% 5h, +1% wk
      codexEvent({ id: "e1", ts: ts(2), model: "gpt-6.2-sol", effort: "medium", uncached: 1_000_000, pUsed: 2, wUsed: 1 }),
      codexEvent({ id: "e2", ts: ts(4), model: "gpt-6.2-sol", effort: "medium", uncached: 1_000_000, pUsed: 4, wUsed: 2 }),
      codexEvent({ id: "e2b", ts: ts(6), model: "gpt-6.2-sol", effort: "medium", uncached: 1_000_000, pUsed: 6, wUsed: 3 }),

      // At t=10, a quota jump occurs with zero local events -> external!
      // Injected via measurement at t=10: +5% 5h (6->11), +2% wk (3->5)
      // Clean interval for gpt-6.2-astra|ultra: 1M weighted -> +10% 5h (11->21), +4% wk (5->9) (4x sol|medium!)
      codexEvent({ id: "e3", ts: ts(12), model: "gpt-6.2-astra", effort: "ultra", uncached: 1_000_000, pUsed: 21, wUsed: 9 }),

      // Subagent overlap test: at t=15 (>120s after e3 at t=12), subagent codex-auto-review runs in sess-sub
      // while parent e4 runs at t=15.5, and quota jumps by +7% 5h / +3% wk at t=15 -> MUST be mixed!
      codexEvent({
        id: "e_sub",
        ts: ts(15),
        sessionId: "sess-sub",
        isSubagent: true,
        model: "codex-auto-review",
        effort: "low",
        uncached: 50_000,
        pUsed: 28,
        wUsed: 12
      }),
      codexEvent({
        id: "e4_parent",
        ts: ts(15.5),
        sessionId: "sess-main",
        model: "gpt-6.2-astra",
        effort: "ultra",
        uncached: 500_000,
        pUsed: 29,
        wUsed: 12
      })
    ];

    const measurements: CapacityProviderMeasurement[] = [
      {
        id: "m-ext",
        sourceId: "capacity:chatgpt-plus",
        provider: "openai",
        integrationId: "codex_app_server_status",
        status: "connected",
        windows: [
          { id: "codex:primary", kind: "rolling", usedPercent: 0.11, remainingPercent: 0.89, windowDurationMinutes: 300, resetsAt: "2026-11-26T20:00:00.000Z", observedAt: ts(10) },
          { id: "codex:secondary", kind: "weekly", usedPercent: 0.05, remainingPercent: 0.95, windowDurationMinutes: 10080, resetsAt: "2026-12-01T00:00:00.000Z", observedAt: ts(10) }
        ],
        observedAt: ts(10)
      }
    ];

    const res = calibrateProviderBurnRates(events, measurements);
    const attr = res.attributionByPool["openai:codex"]!;
    assert.equal(attr.external5hPct, 5);
    assert.equal(attr.externalWeeklyPct, 2);
    assert.ok(attr.mixed5hPct >= 7, "overlapping subagent + parent turns must be attributed as mixed");
    assert.equal(attr.clean5hPct, 16);
    assert.equal(attr.cleanWeeklyPct, 7);

    assert.equal(
      res.calibrations.find((c) => c.model === "codex-auto-review"),
      undefined,
      "overlapping subagent must not get polluted clean calibration"
    );

    const sol = res.calibrations.find((c) => c.model === "gpt-6.2-sol" && c.effort === "medium")!;
    const astra = res.calibrations.find((c) => c.model === "gpt-6.2-astra" && c.effort === "ultra")!;
    assert.equal(sol.pctWeeklyPer1MWeightedTokens, 1);
    assert.equal(astra.pctWeeklyPer1MWeightedTokens, 4);
    assert.equal(astra.empiricalDrainWeight, 4);
  });

  it("detects a +40% provider metering regime shift and adopts the recent rate", () => {
    const t0 = Date.parse("2026-11-10T10:00:00.000Z");
    const ts = (hour: number) => new Date(t0 + hour * 3_600_000).toISOString();
    const events: LocalUsageEvent[] = [];

    // 4 prior clean intervals at 5% wk / 1M weighted (and a 0-baseline anchor before each)
    let p = 0;
    let w = 0;
    for (let i = 0; i < 4; i++) {
      const baseHr = i * 4;
      events.push(codexEvent({ id: `p-anchor-${i}`, ts: ts(baseHr), model: "gpt-6.2-astra", effort: "high", uncached: 0, pUsed: p, wUsed: w }));
      p += 10;
      w += 5;
      events.push(codexEvent({ id: `p-turn-${i}`, ts: ts(baseHr + 0.1), model: "gpt-6.2-astra", effort: "high", uncached: 1_000_000, pUsed: p, wUsed: w }));
    }
    // 4 recent clean intervals after OpenAI +40% fix: 7% wk / 1M weighted
    for (let i = 0; i < 4; i++) {
      const baseHr = 20 + i * 4;
      events.push(codexEvent({ id: `r-anchor-${i}`, ts: ts(baseHr), model: "gpt-6.2-astra", effort: "high", uncached: 0, pUsed: p, wUsed: w }));
      p += 14;
      w += 7;
      events.push(codexEvent({ id: `r-turn-${i}`, ts: ts(baseHr + 0.1), model: "gpt-6.2-astra", effort: "high", uncached: 1_000_000, pUsed: p, wUsed: w }));
    }

    const res = calibrateProviderBurnRates(events, []);
    assert.equal(res.regimeShifts.length, 1);
    const cal = res.calibrations.find((c) => c.model === "gpt-6.2-astra" && c.effort === "high")!;
    assert.equal(cal.regimeShiftDetected, true);
    assert.equal(cal.regimeShiftRatio, 1.4);
    assert.equal(cal.priorPctWeeklyPer1MWeightedTokens, 5);
    assert.equal(cal.recentPctWeeklyPer1MWeightedTokens, 7);
    assert.equal(cal.pctWeeklyPer1MWeightedTokens, 7);
  });

  it("maps merged Google Gemini Models pool measurements to argon-named events and separates claude_gpt", () => {
    const t0 = Date.parse("2026-11-26T12:00:00.000Z");
    const ts = (min: number) => new Date(t0 + min * 60_000).toISOString();

    const makeGooglePoll = (min: number, gemWk: number, cgWk: number): CapacityProviderMeasurement => ({
      id: `gp-${min}`,
      sourceId: "capacity:google-ai-pro",
      provider: "google",
      integrationId: "google_ai_plan_status",
      status: "connected",
      windows: [],
      pools: [
        {
          id: "gemini",
          name: "Gemini Models",
          description: "Models within this group: Gemini 4 Neon, Gemini 4 Argon, Gemini 4 Hydrogen, Gemini 3.8 Flash",
          windows: [{ id: "gemini-weekly", kind: "weekly", usedPercent: gemWk / 100, remainingPercent: 1 - gemWk / 100, windowDurationMinutes: 10080, resetsAt: "2026-12-03T00:00:00Z", observedAt: ts(min) }],
          minRemainingPercent: 1 - gemWk / 100
        },
        {
          id: "claude_gpt",
          name: "Claude and GPT models",
          description: "Models within this group: Claude Opus 5.5, Claude Sonnet 5.5",
          windows: [{ id: "3p-weekly", kind: "weekly", usedPercent: cgWk / 100, remainingPercent: 1 - cgWk / 100, windowDurationMinutes: 10080, resetsAt: "2026-12-01T00:00:00Z", observedAt: ts(min) }],
          minRemainingPercent: 1 - cgWk / 100
        }
      ],
      observedAt: ts(min)
    });

    const events: LocalUsageEvent[] = [
      {
        id: "g1",
        provider: "google",
        surface: "antigravity",
        quotaPool: "argon",
        sessionId: "agy-1",
        model: "gemini-4-argon-s",
        uncachedInputTokens: 1_000_000,
        cachedInputTokens: 0,
        cacheWriteInputTokens: 0,
        outputTokens: 0,
        reasoningTokens: 0,
        observedAt: ts(2)
      },
      {
        id: "c1",
        provider: "google",
        surface: "antigravity",
        quotaPool: "claude_gpt",
        sessionId: "agy-2",
        model: "claude-opus-5-5-high",
        uncachedInputTokens: 500_000,
        cachedInputTokens: 0,
        cacheWriteInputTokens: 0,
        outputTokens: 0,
        reasoningTokens: 0,
        observedAt: ts(7)
      }
    ];

    const measurements = [
      makeGooglePoll(0, 10, 20),
      makeGooglePoll(5, 13, 20),
      makeGooglePoll(10, 13, 35)
    ];

    const report = buildUsageLedgerReport(events, measurements);
    const argonCal = report.calibrations.find((c) => c.model === "gemini-4-argon-s")!;
    const opusCal = report.calibrations.find((c) => c.model === "claude-opus-5-5-high")!;
    assert.equal(argonCal.quotaPool, "gemini");
    assert.equal(argonCal.pctWeeklyPer1MWeightedTokens, 3);
    assert.equal(opusCal.quotaPool, "claude_gpt");
    assert.equal(opusCal.pctWeeklyPer1MWeightedTokens, 30);
  });

  it("normalizes 5h-only models against the 5h baseline and ignores small edge tails during shift detection", () => {
    const t0 = Date.parse("2026-11-20T10:00:00.000Z");
    const ts = (hour: number) => new Date(t0 + hour * 3_600_000).toISOString();
    const events: LocalUsageEvent[] = [];

    // Baseline model gpt-6.2-sol (medium): 25 clean intervals of 1M weighted -> +15% 5h, +2% wk
    // Plus a 3-interval tiny tail at the very end (<10% of weighted tokens & <3 wk total): 0.06M each -> +1% wk,
    // which must NOT hijack the overall 2%/1M weekly rate or 15%/1M 5h rate!
    let p = 0;
    let w = 0;
    for (let i = 0; i < 25; i++) {
      const baseHr = i * 2;
      events.push(codexEvent({ id: `sol-a-${i}`, ts: ts(baseHr), model: "gpt-6.2-sol", effort: "medium", uncached: 0, pUsed: p, wUsed: w }));
      p += 15;
      w += 2;
      events.push(codexEvent({ id: `sol-t-${i}`, ts: ts(baseHr + 0.1), model: "gpt-6.2-sol", effort: "medium", uncached: 1_000_000, pUsed: p, wUsed: w }));
    }
    for (let i = 0; i < 3; i++) {
      const baseHr = 52 + i * 2;
      events.push(codexEvent({ id: `sol-tail-a-${i}`, ts: ts(baseHr), model: "gpt-6.2-sol", effort: "medium", uncached: 0, pUsed: p, wUsed: w }));
      p += 1;
      w += 0;
      events.push(codexEvent({ id: `sol-tail-t-${i}`, ts: ts(baseHr + 0.1), model: "gpt-6.2-sol", effort: "medium", uncached: 60_000, pUsed: p, wUsed: w }));
    }

    // Separate model gpt-6.1-sol (low) with ONLY 5h burn (wk delta = 0) at 15% 5h / 1M weighted -> drain weight MUST be ~1, NOT 15/2 = 7.5!
    events.push(codexEvent({ id: "low-a-0", ts: ts(60), sessionId: "sess-low", model: "gpt-6.1-sol", effort: "low", uncached: 0, pUsed: 0, wUsed: w }));
    events.push(codexEvent({ id: "low-t-0", ts: ts(60.1), sessionId: "sess-low", model: "gpt-6.1-sol", effort: "low", uncached: 500_000, pUsed: 7.5, wUsed: w }));

    const res = calibrateProviderBurnRates(events, []);
    const baseSol = res.calibrations.find((c) => c.model === "gpt-6.2-sol" && c.effort === "medium")!;
    const low5hOnly = res.calibrations.find((c) => c.model === "gpt-6.1-sol" && c.effort === "low")!;

    assert.equal(baseSol.regimeShiftDetected, false);
    assert.ok((baseSol.pctWeeklyPer1MWeightedTokens ?? 0) > 1.5);
    assert.equal(low5hOnly.pctWeeklyPer1MWeightedTokens, 0);
    assert.equal(low5hOnly.pct5hPer1MWeightedTokens, 15);
    assert.ok(
      low5hOnly.empiricalDrainWeight >= 0.9 && low5hOnly.empiricalDrainWeight <= 1.1,
      `Expected 5h-only model drain weight ~1 (not inflated by weekly baseline), got ${low5hOnly.empiricalDrainWeight}`
    );
  });
});

import type {
  CapacityProviderMeasurement,
  LocalUsageEvent,
  ProviderBurnCalibration,
  UsageLedgerAttributionSummary,
  UsageLedgerReport
} from "@orchize/contracts";

const MAX_INTERVAL_MS = 15 * 60_000;
const MAX_SINGLE_JUMP_PCT = 50;
const RESET_TOLERANCE_MS = 120_000;
const PURE_SHARE_THRESHOLD = 0.95;

interface QuotaPoint {
  ts: number;
  pUsed?: number;
  pReset?: string;
  wUsed?: number;
  wReset?: string;
  hasSeparateArgonPool?: boolean;
  geminiIncludesArgon?: boolean;
}

interface CleanIntervalSample {
  ts: number;
  dp5h: number;
  dwWk: number;
  has5h: boolean;
  hasWk: boolean;
  weightedTokens: number;
  uncachedTokens: number;
  cachedTokens: number;
  outputTokens: number;
  reasoningTokens: number;
  turns: number;
}

export interface CalibrateBurnOptions {
  now?: Date;
  observabilityLimits?: string[];
}

export interface CalibrationResult {
  calibrations: ProviderBurnCalibration[];
  attributionByPool: Record<string, UsageLedgerAttributionSummary>;
  regimeShifts: ProviderBurnCalibration[];
}

export function weightedUsageTokens(
  ev: Pick<
    LocalUsageEvent,
    "uncachedInputTokens" | "cachedInputTokens" | "cacheWriteInputTokens" | "outputTokens"
  >
): number {
  return (
    ev.uncachedInputTokens +
    ev.cacheWriteInputTokens +
    0.1 * ev.cachedInputTokens +
    5 * ev.outputTokens
  );
}

export function rawUsageTokens(
  ev: Pick<
    LocalUsageEvent,
    "uncachedInputTokens" | "cachedInputTokens" | "cacheWriteInputTokens" | "outputTokens"
  >
): number {
  return (
    ev.uncachedInputTokens +
    ev.cachedInputTokens +
    ev.cacheWriteInputTokens +
    ev.outputTokens
  );
}

/**
 * Exclude synthetic `orchize` charge copies when a native client log event for
 * the same provider/model already exists in the close time window so intervals
 * never double-count the same inference call.
 */
function deduplicateEventsForCalibration(
  events: LocalUsageEvent[]
): LocalUsageEvent[] {
  const nativeByProvider = new Map<string, LocalUsageEvent[]>();
  for (const ev of events) {
    if (ev.surface === "orchize") continue;
    const list = nativeByProvider.get(ev.provider) ?? [];
    list.push(ev);
    nativeByProvider.set(ev.provider, list);
  }
  return events.filter((ev) => {
    if (ev.surface !== "orchize") return true;
    const natives = nativeByProvider.get(ev.provider) ?? [];
    const ts = Date.parse(ev.observedAt);
    return !natives.some((native) => {
      const nTs = Date.parse(native.observedAt);
      if (!Number.isFinite(ts) || !Number.isFinite(nTs)) return false;
      if (Math.abs(nTs - ts) > 30_000) return false;
      return (
        native.outputTokens === ev.outputTokens ||
        native.model === ev.model
      );
    });
  });
}

function buildQuotaTimelines(
  events: LocalUsageEvent[],
  measurements: CapacityProviderMeasurement[]
): Map<string, QuotaPoint[]> {
  const timelines = new Map<string, QuotaPoint[]>();
  const pushPoint = (poolKey: string, pt: QuotaPoint): void => {
    if (!Number.isFinite(pt.ts)) return;
    const list = timelines.get(poolKey) ?? [];
    list.push(pt);
    timelines.set(poolKey, list);
  };

  for (const ev of events) {
    if (
      ev.provider === "openai" &&
      (ev.window5hUsedPercent !== undefined ||
        ev.windowWeeklyUsedPercent !== undefined)
    ) {
      pushPoint("openai:codex", {
        ts: Date.parse(ev.observedAt),
        pUsed: ev.window5hUsedPercent,
        pReset: ev.window5hResetsAt,
        wUsed: ev.windowWeeklyUsedPercent,
        wReset: ev.windowWeeklyResetsAt
      });
    }
  }

  for (const m of measurements) {
    if (m.status !== "connected") continue;
    const ts = Date.parse(m.observedAt);
    if (!Number.isFinite(ts)) continue;
    if (m.provider === "openai") {
      const fiveH = m.windows.find(
        (w) =>
          w.kind === "rolling" ||
          (w.windowDurationMinutes !== undefined && w.windowDurationMinutes <= 360)
      );
      const weekly = m.windows.find((w) => w.kind === "weekly");
      if (fiveH || weekly) {
        pushPoint("openai:codex", {
          ts,
          pUsed: fiveH ? fiveH.usedPercent * 100 : undefined,
          pReset: fiveH?.resetsAt,
          wUsed: weekly ? weekly.usedPercent * 100 : undefined,
          wReset: weekly?.resetsAt
        });
      }
      continue;
    }

    if (m.provider === "google") {
      if (m.pools?.length) {
        const hasSeparateArgonPool = m.pools.some((p) => p.id === "argon");
        for (const pool of m.pools) {
          const fiveH = pool.windows.find(
            (w) =>
              w.kind === "rolling" ||
              (w.windowDurationMinutes !== undefined &&
                w.windowDurationMinutes <= 360)
          );
          const weekly = pool.windows.find((w) => w.kind === "weekly");
          const geminiIncludesArgon =
            pool.id === "gemini" &&
            !hasSeparateArgonPool &&
            /argon|orchestrator/i.test(pool.description ?? "");
          pushPoint(`google:${pool.id}`, {
            ts,
            pUsed: fiveH ? fiveH.usedPercent * 100 : undefined,
            pReset: fiveH?.resetsAt,
            wUsed: weekly ? weekly.usedPercent * 100 : undefined,
            wReset: weekly?.resetsAt,
            hasSeparateArgonPool,
            geminiIncludesArgon
          });
        }
      } else if (m.windows.length) {
        const fiveH = m.windows.find(
          (w) =>
            w.kind === "rolling" ||
            (w.windowDurationMinutes !== undefined &&
              w.windowDurationMinutes <= 360)
        );
        const weekly = m.windows.find((w) => w.kind === "weekly");
        pushPoint("google:gemini", {
          ts,
          pUsed: fiveH ? fiveH.usedPercent * 100 : undefined,
          pReset: fiveH?.resetsAt,
          wUsed: weekly ? weekly.usedPercent * 100 : undefined,
          wReset: weekly?.resetsAt
        });
      }
    }
  }

  for (const [key, list] of timelines.entries()) {
    list.sort((a, b) => a.ts - b.ts);
    const deduped: QuotaPoint[] = [];
    for (const pt of list) {
      const last = deduped[deduped.length - 1];
      if (last && Math.abs(pt.ts - last.ts) < 500) {
        deduped[deduped.length - 1] = {
          ts: pt.ts,
          pUsed: pt.pUsed ?? last.pUsed,
          pReset: pt.pReset ?? last.pReset,
          wUsed: pt.wUsed ?? last.wUsed,
          wReset: pt.wReset ?? last.wReset,
          hasSeparateArgonPool:
            pt.hasSeparateArgonPool ?? last.hasSeparateArgonPool,
          geminiIncludesArgon:
            pt.geminiIncludesArgon ?? last.geminiIncludesArgon
        };
      } else {
        deduped.push(pt);
      }
    }
    timelines.set(key, deduped);
  }
  return timelines;
}

function sameResetWindow(a?: string, b?: string): boolean {
  if (!a && !b) return true;
  if (!a || !b) return false;
  const ta = Date.parse(a);
  const tb = Date.parse(b);
  return Number.isFinite(ta) && Number.isFinite(tb) && Math.abs(ta - tb) <= RESET_TOLERANCE_MS;
}

function detectRegimeShift(samples: CleanIntervalSample[]): {
  regimeShiftDetected: boolean;
  regimeShiftRatio?: number;
  priorRateWk?: number;
  recentRateWk?: number;
  activeRateWk?: number;
  activeRate5h?: number;
} {
  const totalW = samples.reduce((s, x) => s + x.weightedTokens, 0);
  const totalWk = samples.reduce((s, x) => s + (x.hasWk ? x.dwWk : 0), 0);
  const total5h = samples.reduce((s, x) => s + (x.has5h ? x.dp5h : 0), 0);
  const wkW = samples.reduce((s, x) => s + (x.hasWk ? x.weightedTokens : 0), 0);
  const h5W = samples.reduce((s, x) => s + (x.has5h ? x.weightedTokens : 0), 0);

  const fullRateWk = wkW > 0 ? totalWk / (wkW / 1e6) : undefined;
  const fullRate5h = h5W > 0 ? total5h / (h5W / 1e6) : undefined;

  if (samples.length < 6 || totalW <= 0) {
    return {
      regimeShiftDetected: false,
      activeRateWk: fullRateWk,
      activeRate5h: fullRate5h
    };
  }

  let bestSplit = -1;
  let bestScore = 0;
  let bestPriorWk: number | undefined;
  let bestRecentWk: number | undefined;
  let bestRecent5h: number | undefined;
  let bestRatio: number | undefined;

  const minSplit = Math.max(3, Math.floor(samples.length * 0.1));
  const minWW = Math.max(150_000, 0.1 * wkW);
  const minW5 = Math.max(150_000, 0.1 * h5W);

  for (let split = minSplit; split <= samples.length - minSplit; split++) {
    const prior = samples.slice(0, split);
    const recent = samples.slice(split);
    const pW5 = prior.reduce((s, x) => s + (x.has5h ? x.weightedTokens : 0), 0);
    const rW5 = recent.reduce((s, x) => s + (x.has5h ? x.weightedTokens : 0), 0);
    const p5 = prior.reduce((s, x) => s + (x.has5h ? x.dp5h : 0), 0);
    const r5 = recent.reduce((s, x) => s + (x.has5h ? x.dp5h : 0), 0);

    const pWW = prior.reduce((s, x) => s + (x.hasWk ? x.weightedTokens : 0), 0);
    const rWW = recent.reduce((s, x) => s + (x.hasWk ? x.weightedTokens : 0), 0);
    const pWk = prior.reduce((s, x) => s + (x.hasWk ? x.dwWk : 0), 0);
    const rWk = recent.reduce((s, x) => s + (x.hasWk ? x.dwWk : 0), 0);

    const wkValid =
      pWW >= minWW && rWW >= minWW && pWk >= 3 && rWk >= 3;
    const h5Valid =
      pW5 >= minW5 && rW5 >= minW5 && p5 >= 6 && r5 >= 6;
    if (!wkValid && !h5Valid) continue;

    const priorRate = wkValid ? pWk / (pWW / 1e6) : p5 / (pW5 / 1e6);
    const recentRate = wkValid ? rWk / (rWW / 1e6) : r5 / (rW5 / 1e6);
    if (priorRate <= 0 || recentRate <= 0) continue;

    const ratio = recentRate / priorRate;
    const k1 = wkValid ? pWk : p5;
    const k2 = wkValid ? rWk : r5;
    const t1 = (wkValid ? pWW : pW5) / 1e6;
    const t2 = (wkValid ? rWW : rW5) / 1e6;
    const pooled = (k1 + k2) / (t1 + t2);
    if (pooled <= 0) continue;
    const deviance =
      2 *
      (k1 * Math.log(priorRate / pooled) +
        k2 * Math.log(recentRate / pooled));
    const minDeviance = wkValid ? 1.0 : 4.0;
    if (
      (ratio >= 1.25 || ratio <= 0.75) &&
      deviance >= minDeviance &&
      deviance > bestScore
    ) {
      bestScore = deviance;
      bestSplit = split;
      bestRatio = ratio;
      bestPriorWk = wkValid ? priorRate : undefined;
      bestRecentWk = wkValid ? recentRate : undefined;
      bestRecent5h = h5Valid ? r5 / (rW5 / 1e6) : undefined;
    }
  }

  if (bestSplit < 0 || bestRatio === undefined) {
    return {
      regimeShiftDetected: false,
      activeRateWk: fullRateWk,
      activeRate5h: fullRate5h
    };
  }

  return {
    regimeShiftDetected: true,
    regimeShiftRatio: round4(bestRatio),
    priorRateWk: bestPriorWk !== undefined ? round4(bestPriorWk) : undefined,
    recentRateWk: bestRecentWk !== undefined ? round4(bestRecentWk) : undefined,
    activeRateWk: bestRecentWk ?? fullRateWk,
    activeRate5h: bestRecent5h ?? fullRate5h
  };
}

export function calibrateProviderBurnRates(
  rawEvents: LocalUsageEvent[],
  measurements: CapacityProviderMeasurement[],
  options: CalibrateBurnOptions = {}
): CalibrationResult {
  const nowIso = (options.now ?? new Date()).toISOString();
  const events = deduplicateEventsForCalibration(rawEvents);
  const timelines = buildQuotaTimelines(events, measurements);

  // Determine if Google ever had a standalone argon timeline
  const hasStandaloneArgonTimeline = (timelines.get("google:argon")?.length ?? 0) > 0;

  const attributionByPool: Record<string, UsageLedgerAttributionSummary> = {};
  const buckets = new Map<
    string,
    {
      provider: string;
      quotaPool: string;
      model: string;
      effort?: string;
      samples: CleanIntervalSample[];
    }
  >();

  for (const [poolKey, points] of timelines.entries()) {
    const [provider, poolId] = poolKey.split(":") as [string, string];
    const summary: UsageLedgerAttributionSummary = {
      clean5hPct: 0,
      mixed5hPct: 0,
      external5hPct: 0,
      cleanWeeklyPct: 0,
      mixedWeeklyPct: 0,
      externalWeeklyPct: 0
    };
    attributionByPool[poolKey] = summary;

    const poolEvents = events
      .filter((ev) => {
        if (ev.provider !== provider) return false;
        if (ev.quotaPool === poolId) return true;
        // When Google merged Argon/Orchestrator into Gemini Models, attribute
        // argon-named events against the gemini pool unless a separate argon
        // measurement was active at that time.
        if (
          provider === "google" &&
          poolId === "gemini" &&
          ev.quotaPool === "argon" &&
          !hasStandaloneArgonTimeline
        ) {
          return true;
        }
        return false;
      })
      .map((ev) => ({ ev, ts: Date.parse(ev.observedAt) }))
      .filter((item) => Number.isFinite(item.ts))
      .sort((a, b) => a.ts - b.ts);

    let eventCursor = 0;
    for (let i = 1; i < points.length; i++) {
      const prev = points[i - 1]!;
      const curr = points[i]!;
      if (curr.ts <= prev.ts || curr.ts - prev.ts > MAX_INTERVAL_MS) continue;

      const dp5h =
        prev.pUsed !== undefined &&
        curr.pUsed !== undefined &&
        sameResetWindow(prev.pReset, curr.pReset) &&
        curr.pUsed >= prev.pUsed &&
        curr.pUsed - prev.pUsed <= MAX_SINGLE_JUMP_PCT
          ? curr.pUsed - prev.pUsed
          : undefined;
      const dwWk =
        prev.wUsed !== undefined &&
        curr.wUsed !== undefined &&
        sameResetWindow(prev.wReset, curr.wReset) &&
        curr.wUsed >= prev.wUsed &&
        curr.wUsed - prev.wUsed <= MAX_SINGLE_JUMP_PCT
          ? curr.wUsed - prev.wUsed
          : undefined;

      if (dp5h === undefined && dwWk === undefined) continue;

      while (eventCursor < poolEvents.length && poolEvents[eventCursor]!.ts <= prev.ts) {
        eventCursor += 1;
      }
      const intervalEvents: LocalUsageEvent[] = [];
      let j = eventCursor;
      while (j < poolEvents.length && poolEvents[j]!.ts <= curr.ts) {
        const candidate = poolEvents[j]!.ev;
        // If Google measurement had an explicit argon pool at curr, don't merge argon into gemini here
        if (
          !(
            provider === "google" &&
            poolId === "gemini" &&
            candidate.quotaPool === "argon" &&
            curr.hasSeparateArgonPool
          )
        ) {
          intervalEvents.push(candidate);
        }
        j += 1;
      }
      eventCursor = j;

      if (!intervalEvents.length) {
        if (dp5h !== undefined && dp5h > 0) summary.external5hPct += dp5h;
        if (dwWk !== undefined && dwWk > 0) summary.externalWeeklyPct += dwWk;
        continue;
      }

      const byModel = new Map<
        string,
        {
          model: string;
          effort?: string;
          turns: number;
          uncached: number;
          cached: number;
          output: number;
          reasoning: number;
          weighted: number;
          hasSubagent: boolean;
        }
      >();
      let totalWeighted = 0;
      let anySubagent = false;
      for (const ev of intervalEvents) {
        const w = weightedUsageTokens(ev);
        const mKey = `${ev.model}|${ev.effort ?? ""}`;
        const cur = byModel.get(mKey) ?? {
          model: ev.model,
          effort: ev.effort,
          turns: 0,
          uncached: 0,
          cached: 0,
          output: 0,
          reasoning: 0,
          weighted: 0,
          hasSubagent: false
        };
        cur.turns += 1;
        cur.uncached += ev.uncachedInputTokens;
        cur.cached += ev.cachedInputTokens;
        cur.output += ev.outputTokens;
        cur.reasoning += ev.reasoningTokens;
        cur.weighted += w;
        if (ev.isSubagent) {
          cur.hasSubagent = true;
          anySubagent = true;
        }
        totalWeighted += w;
        byModel.set(mKey, cur);
      }

      const ranked = [...byModel.values()].sort((a, b) => b.weighted - a.weighted);
      const dominant = ranked[0];
      const dominantKey = dominant ? `${dominant.model}|${dominant.effort ?? ""}` : "";
      const intervalSessionIds = new Set(intervalEvents.map((ev) => ev.sessionId));
      const dominantIsSubagent = Boolean(
        dominant &&
          (dominant.hasSubagent ||
            dominant.model === "codex-auto-review" ||
            intervalEvents.some(
              (ev) =>
                `${ev.model}|${ev.effort ?? ""}` === dominantKey &&
                (ev.isSubagent || ev.model === "codex-auto-review")
            ))
      );

      // Guard against concurrent sessions or background subagents (e.g. codex-auto-review)
      // absorbing a parent session's quota jump when they happen to be the sole event
      // between two parent quota snapshots.
      let concurrentOverlap = false;
      if (dominant) {
        const windowMs = dominantIsSubagent ? 120_000 : 90_000;
        const winStart = prev.ts - windowMs;
        const winEnd = curr.ts + windowMs;
        for (let k = Math.max(0, eventCursor - intervalEvents.length - 1); k >= 0; k--) {
          const item = poolEvents[k]!;
          if (item.ts < winStart) break;
          if (!intervalSessionIds.has(item.ev.sessionId)) {
            const otherKey = `${item.ev.model}|${item.ev.effort ?? ""}`;
            if (otherKey !== dominantKey || (dominantIsSubagent && !item.ev.isSubagent)) {
              concurrentOverlap = true;
              break;
            }
          }
        }
        if (!concurrentOverlap) {
          for (let k = eventCursor; k < poolEvents.length; k++) {
            const item = poolEvents[k]!;
            if (item.ts > winEnd) break;
            if (!intervalSessionIds.has(item.ev.sessionId)) {
              const otherKey = `${item.ev.model}|${item.ev.effort ?? ""}`;
              if (otherKey !== dominantKey || (dominantIsSubagent && !item.ev.isSubagent)) {
                concurrentOverlap = true;
                break;
              }
            }
          }
        }
      }

      const isPure =
        dominant !== undefined &&
        totalWeighted > 0 &&
        !concurrentOverlap &&
        (ranked.length === 1 ||
          (dominant.weighted / totalWeighted >= PURE_SHARE_THRESHOLD &&
            !(anySubagent && ranked.length > 1 && !dominant.hasSubagent)));

      if (!isPure || !dominant) {
        if (dp5h !== undefined && dp5h > 0) summary.mixed5hPct += dp5h;
        if (dwWk !== undefined && dwWk > 0) summary.mixedWeeklyPct += dwWk;
        continue;
      }

      if (dp5h !== undefined) summary.clean5hPct += dp5h;
      if (dwWk !== undefined) summary.cleanWeeklyPct += dwWk;

      const bucketKey = `${provider}:${poolId}:${dominant.model}${dominant.effort ? `:${dominant.effort}` : ""}`;
      const bucket = buckets.get(bucketKey) ?? {
        provider,
        quotaPool: poolId,
        model: dominant.model,
        effort: dominant.effort,
        samples: []
      };
      bucket.samples.push({
        ts: curr.ts,
        dp5h: dp5h ?? 0,
        dwWk: dwWk ?? 0,
        has5h: dp5h !== undefined,
        hasWk: dwWk !== undefined,
        weightedTokens: dominant.weighted,
        uncachedTokens: dominant.uncached,
        cachedTokens: dominant.cached,
        outputTokens: dominant.output,
        reasoningTokens: dominant.reasoning,
        turns: dominant.turns
      });
      buckets.set(bucketKey, bucket);
    }

    summary.clean5hPct = round4(summary.clean5hPct);
    summary.mixed5hPct = round4(summary.mixed5hPct);
    summary.external5hPct = round4(summary.external5hPct);
    summary.cleanWeeklyPct = round4(summary.cleanWeeklyPct);
    summary.mixedWeeklyPct = round4(summary.mixedWeeklyPct);
    summary.externalWeeklyPct = round4(summary.externalWeeklyPct);
  }

  // First pass: compute raw rates & shift detection per bucket
  interface RawCalEntry {
    key: string;
    provider: string;
    quotaPool: string;
    model: string;
    effort?: string;
    sampleIntervals: number;
    cleanTurns: number;
    totalUncachedTokens: number;
    totalCachedTokens: number;
    totalOutputTokens: number;
    totalReasoningTokens: number;
    clean5hPctSum: number;
    cleanWeeklyPctSum: number;
    pct5hPer1MWeightedTokens?: number;
    pctWeeklyPer1MWeightedTokens?: number;
    pct5hPer1MRawTokens?: number;
    pctWeeklyPer1MRawTokens?: number;
    recentPctWeeklyPer1MWeightedTokens?: number;
    priorPctWeeklyPer1MWeightedTokens?: number;
    regimeShiftRatio?: number;
    regimeShiftDetected: boolean;
    confidence: number;
  }

  const rawEntries: RawCalEntry[] = [];
  for (const [key, b] of buckets.entries()) {
    const cleanTurns = b.samples.reduce((s, x) => s + x.turns, 0);
    const totalUncachedTokens = b.samples.reduce((s, x) => s + x.uncachedTokens, 0);
    const totalCachedTokens = b.samples.reduce((s, x) => s + x.cachedTokens, 0);
    const totalOutputTokens = b.samples.reduce((s, x) => s + x.outputTokens, 0);
    const totalReasoningTokens = b.samples.reduce((s, x) => s + x.reasoningTokens, 0);
    const totalWeighted = b.samples.reduce((s, x) => s + x.weightedTokens, 0);
    const totalRaw =
      totalUncachedTokens + totalCachedTokens + totalOutputTokens;
    const clean5hPctSum = round4(b.samples.reduce((s, x) => s + x.dp5h, 0));
    const cleanWeeklyPctSum = round4(b.samples.reduce((s, x) => s + x.dwWk, 0));

    const shift = detectRegimeShift(b.samples);
    const rawW5 = b.samples.reduce((s, x) => s + (x.has5h ? x.weightedTokens : 0), 0);
    const rawWW = b.samples.reduce((s, x) => s + (x.hasWk ? x.weightedTokens : 0), 0);

    const pct5hWeighted =
      shift.activeRate5h !== undefined
        ? round4(shift.activeRate5h)
        : rawW5 >= 50_000
          ? round4(clean5hPctSum / (rawW5 / 1e6))
          : undefined;
    const pctWkWeighted =
      shift.activeRateWk !== undefined
        ? round4(shift.activeRateWk)
        : rawWW >= 50_000
          ? round4(cleanWeeklyPctSum / (rawWW / 1e6))
          : undefined;
    const pct5hRaw =
      totalRaw >= 100_000 && rawW5 > 0
        ? round4(clean5hPctSum / (totalRaw / 1e6))
        : undefined;
    const pctWkRaw =
      totalRaw >= 100_000 && rawWW > 0
        ? round4(cleanWeeklyPctSum / (totalRaw / 1e6))
        : undefined;

    const confidence = round4(
      Math.min(1, b.samples.length / 10) * Math.min(1, totalWeighted / 1_000_000)
    );

    rawEntries.push({
      key,
      provider: b.provider,
      quotaPool: b.quotaPool,
      model: b.model,
      effort: b.effort,
      sampleIntervals: b.samples.length,
      cleanTurns,
      totalUncachedTokens,
      totalCachedTokens,
      totalOutputTokens,
      totalReasoningTokens,
      clean5hPctSum,
      cleanWeeklyPctSum,
      pct5hPer1MWeightedTokens: pct5hWeighted,
      pctWeeklyPer1MWeightedTokens: pctWkWeighted,
      pct5hPer1MRawTokens: pct5hRaw,
      pctWeeklyPer1MRawTokens: pctWkRaw,
      recentPctWeeklyPer1MWeightedTokens: shift.recentRateWk,
      priorPctWeeklyPer1MWeightedTokens: shift.priorRateWk,
      regimeShiftRatio: shift.regimeShiftRatio,
      regimeShiftDetected: shift.regimeShiftDetected,
      confidence
    });
  }

  // Second pass: normalize empiricalDrainWeight per (provider, quotaPool)
  // keeping weekly and 5h units strictly separate so 5h-only models compare
  // against the pool's 5h baseline instead of a weekly baseline.
  const poolWeeklyBaselines = new Map<string, number>();
  const pool5hBaselines = new Map<string, number>();
  const preferredReference = (entry: RawCalEntry): number => {
    if (entry.provider === "openai") {
      if (entry.model === "gpt-6.2-sol" && entry.effort === "medium") return 1;
      if (entry.model === "gpt-6.1-sol" && entry.effort === "medium") return 2;
      if (entry.model === "gpt-5.6-sol" && entry.effort === "medium") return 3;
      if (entry.model.endsWith("-sol") && entry.effort === "medium") return 4;
      return 10;
    }
    if (entry.quotaPool === "gemini") {
      if (entry.model === "gemini-4-hydrogen") return 1;
      if (entry.model === "gemini-3.8-flash-n") return 2;
      return 10;
    }
    if (entry.quotaPool === "claude_gpt") {
      if (entry.model.includes("sonnet")) return 1;
      return 10;
    }
    return 10;
  };

  const selectPoolBaseline = (
    group: RawCalEntry[],
    rateOf: (e: RawCalEntry) => number
  ): number | undefined => {
    const eligible = group.filter((e) => rateOf(e) > 0);
    if (!eligible.length) return undefined;
    const refs = eligible
      .filter((e) => preferredReference(e) < 10 && e.sampleIntervals >= 3)
      .sort((a, b) => preferredReference(a) - preferredReference(b));
    if (refs.length) {
      return rateOf(refs[0]!);
    }
    const sorted = eligible.map(rateOf).sort((a, b) => a - b);
    return sorted[Math.floor(sorted.length / 2)];
  };

  for (const poolKey of new Set(
    rawEntries.map((e) => `${e.provider}:${e.quotaPool}`)
  )) {
    const group = rawEntries.filter(
      (e) => `${e.provider}:${e.quotaPool}` === poolKey
    );
    const weeklyBaseline = selectPoolBaseline(
      group,
      (e) => e.pctWeeklyPer1MWeightedTokens ?? 0
    );
    if (weeklyBaseline && weeklyBaseline > 0) {
      poolWeeklyBaselines.set(poolKey, weeklyBaseline);
    }
    const fiveHourBaseline = selectPoolBaseline(
      group,
      (e) => e.pct5hPer1MWeightedTokens ?? 0
    );
    if (fiveHourBaseline && fiveHourBaseline > 0) {
      pool5hBaselines.set(poolKey, fiveHourBaseline);
    }
  }

  const calibrations: ProviderBurnCalibration[] = rawEntries
    .map((entry) => {
      const poolKey = `${entry.provider}:${entry.quotaPool}`;
      const wkRate = entry.pctWeeklyPer1MWeightedTokens ?? 0;
      const wkBaseline = poolWeeklyBaselines.get(poolKey) ?? 0;
      const h5Rate = entry.pct5hPer1MWeightedTokens ?? 0;
      const h5Baseline = pool5hBaselines.get(poolKey) ?? 0;

      let rawRatio: number | undefined;
      if (wkRate > 0 && wkBaseline > 0) {
        rawRatio = wkRate / wkBaseline;
      } else if (h5Rate > 0 && h5Baseline > 0) {
        rawRatio = h5Rate / h5Baseline;
      }

      const empiricalDrainWeight =
        rawRatio !== undefined && rawRatio > 0
          ? round4(Math.max(0.05, Math.min(10, rawRatio)))
          : 1;
      return {
        ...entry,
        empiricalDrainWeight,
        calibratedAt: nowIso
      };
    })
    .sort(
      (a, b) =>
        b.cleanWeeklyPctSum - a.cleanWeeklyPctSum ||
        b.clean5hPctSum - a.clean5hPctSum ||
        b.sampleIntervals - a.sampleIntervals
    );

  return {
    calibrations,
    attributionByPool,
    regimeShifts: calibrations.filter((c) => c.regimeShiftDetected)
  };
}

export function buildUsageLedgerReport(
  events: LocalUsageEvent[],
  measurements: CapacityProviderMeasurement[],
  options: CalibrateBurnOptions = {}
): UsageLedgerReport {
  const now = options.now ?? new Date();
  const calResult = calibrateProviderBurnRates(events, measurements, {
    ...options,
    now
  });

  const surfaceBuckets = new Map<
    string,
    {
      surface: string;
      provider: string;
      events: number;
      sessions: Set<string>;
      uncachedInputTokens: number;
      cachedInputTokens: number;
      outputTokens: number;
      reasoningTokens: number;
      firstObservedAt?: string;
      lastObservedAt?: string;
    }
  >();

  const modelBuckets = new Map<
    string,
    {
      provider: string;
      quotaPool: string;
      model: string;
      effort?: string;
      events: number;
      uncachedInputTokens: number;
      cachedInputTokens: number;
      outputTokens: number;
      reasoningTokens: number;
    }
  >();

  for (const ev of events) {
    const sKey = `${ev.surface}:${ev.provider}`;
    const sb = surfaceBuckets.get(sKey) ?? {
      surface: ev.surface,
      provider: ev.provider,
      events: 0,
      sessions: new Set<string>(),
      uncachedInputTokens: 0,
      cachedInputTokens: 0,
      outputTokens: 0,
      reasoningTokens: 0
    };
    sb.events += 1;
    sb.sessions.add(ev.sessionId);
    sb.uncachedInputTokens += ev.uncachedInputTokens;
    sb.cachedInputTokens += ev.cachedInputTokens;
    sb.outputTokens += ev.outputTokens;
    sb.reasoningTokens += ev.reasoningTokens;
    if (!sb.firstObservedAt || ev.observedAt < sb.firstObservedAt) {
      sb.firstObservedAt = ev.observedAt;
    }
    if (!sb.lastObservedAt || ev.observedAt > sb.lastObservedAt) {
      sb.lastObservedAt = ev.observedAt;
    }
    surfaceBuckets.set(sKey, sb);

    if (ev.surface === "orchize") continue; // Surface totals keep Orchize visible; model totals avoid double-counting client CLI runs.
    const mKey = `${ev.provider}:${ev.quotaPool}:${ev.model}:${ev.effort ?? ""}`;
    const mb = modelBuckets.get(mKey) ?? {
      provider: ev.provider,
      quotaPool: ev.quotaPool,
      model: ev.model,
      effort: ev.effort,
      events: 0,
      uncachedInputTokens: 0,
      cachedInputTokens: 0,
      outputTokens: 0,
      reasoningTokens: 0
    };
    mb.events += 1;
    mb.uncachedInputTokens += ev.uncachedInputTokens;
    mb.cachedInputTokens += ev.cachedInputTokens;
    mb.outputTokens += ev.outputTokens;
    mb.reasoningTokens += ev.reasoningTokens;
    modelBuckets.set(mKey, mb);
  }

  const limits = [...(options.observabilityLimits ?? [])];
  if (
    events.some((e) => e.surface === "orchize") &&
    events.some((e) => e.surface === "codex" || e.surface === "antigravity")
  ) {
    limits.push(
      "Orchize-dispatched runs may also appear in Codex/Antigravity native client logs; interval calibration deduplicates overlapping native/Orchize records."
    );
  }

  return {
    syncedAt: now.toISOString(),
    totalEvents: events.length,
    totalsBySurface: [...surfaceBuckets.values()]
      .map((s) => ({
        surface: s.surface,
        provider: s.provider,
        events: s.events,
        sessions: s.sessions.size,
        uncachedInputTokens: s.uncachedInputTokens,
        cachedInputTokens: s.cachedInputTokens,
        outputTokens: s.outputTokens,
        reasoningTokens: s.reasoningTokens,
        firstObservedAt: s.firstObservedAt,
        lastObservedAt: s.lastObservedAt
      }))
      .sort((a, b) => b.events - a.events),
    totalsByModel: [...modelBuckets.values()].sort(
      (a, b) =>
        b.uncachedInputTokens +
        b.outputTokens * 5 -
        (a.uncachedInputTokens + a.outputTokens * 5)
    ),
    calibrations: calResult.calibrations,
    attributionByPool: calResult.attributionByPool,
    regimeShifts: calResult.regimeShifts,
    observabilityLimits: [...new Set(limits)]
  };
}

function round4(value: number): number {
  return Math.round(value * 10_000) / 10_000;
}

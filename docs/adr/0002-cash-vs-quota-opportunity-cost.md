# ADR 0002: Separating Cash Spend from Quota Opportunity Cost

**Status:** Accepted  
**Components:** `capacity/capacity-pace.ts`, `capacity/subscription-reserve.ts`, `capacity/pace-route-choice.ts`, `capacity/quota-burn-calibrator.ts`, `capacity/capacity-service.ts`

## Problem

Modern engineering teams mix two fundamentally incompatible cost structures:
1. **Metered API routes** priced per input/cached/output token in USD, and
2. **Fixed-window quota pools** (5-hour rolling windows and 7-day weekly ceilings) with `$0` marginal cash price per call but high opportunity cost when depleted early.

Treating quota-backed routes as "$0 free" causes the router to dump trivial work onto scarce frontier quota until the pool exhausts mid-week. Conversely, inventing a fake universal token-to-dollar conversion fabricates savings claims that do not match real invoices.

## Constraints

- Never collapse metered USD cash and fixed-window quota fractions into one fabricated currency.
- Never silently spill a `$0` hard-budget quota task onto a paid metered API when quota runs low.
- A healthy weekly allowance must never mask an exhausted 5-hour rolling window (and vice versa).

## Alternatives considered

1. **Price quota routes at `$0.00` everywhere.** Rejected: exhausts frontier capacity on trivial tasks early in the cycle.
2. **Static per-token shadow prices for subscriptions.** Rejected: vendor burn rates vary sharply by model, reasoning effort, and cache hit ratio and shift silently over time.

## Decision

1. **Strict accounting separation.** Every route receipt and ledger entry separates `costUsd` (observed/estimated metered cash) from `cashCostBasis` (`subscription_included` vs metered) and observed quota windows (`5h` rolling + weekly). Unknown usage stays `unknown`.
2. **Multi-window pace inference (`inferCapacityPace`, `constrainingCapacityPace`).** Compares fraction consumed against fraction of window elapsed to classify each window as `underusing`, `on_pace`, `overusing`, `near_reset`, or `exhausted`, always honoring the most constrained window.
3. **1% reserve admission floor (`subscriptionReserveDecision`).** At or below `1%` remaining in any blocking window, new dispatch pauses cleanly or fails over strictly to another permitted healthy zero-cash pool (`route.provider_fallback`)—never falling through to paid APIs.
4. **Empirical weighted burn-rate calibration (`calibrateProviderBurnRates`).** Estimates model- and effort-specific quota drain from clean non-overlapping measurement intervals and flags statistical regime shifts when a provider's burn rate changes.

## Trade-offs and failure modes

- **Concurrent external usage.** Other sessions outside Orchize can consume shared quota between admission and completion; reserve holds act as admission control rather than a hard cross-process lock.
- **Stale measurements.** Quota reads older than the freshness threshold return `unknown` rather than falsely claiming available headroom.

## Verification

- `capacity/capacity-service.test.ts`, `capacity/quota-burn-calibrator.test.ts`, `runtime/router-runtime.test.ts` (reserve hold + zero-cash failover regression test)
- Offline CLI verification: `npm run demo` (Step 6)

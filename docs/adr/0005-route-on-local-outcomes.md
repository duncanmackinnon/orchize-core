# ADR 0005: Route on Locally Measured Outcomes

**Status:** Proposed
**Components:** `packages/core/src/routing/contextual-router-signals.ts`, `packages/core/src/routing/router-optimizer.ts`, `packages/core/src/runtime/router-runtime.ts`, `packages/contracts/src/index.ts`

## Problem

Before this change, route selection rested on third-party benchmark priors and fixed per-task-type token guesses:

- Local run receipts (route, verification result) were blended into a route's expected success, but they could never satisfy the measurement gate. A route with dozens of verified local passes still reported `measurement_unproven` and went to human review whenever benchmark coverage was thin, and a route that kept failing locally stayed eligible if a benchmark favored it.
- The blend counted a completion with no applied check as a pass, and fed the smoothed mean into the quality *lower bound*.
- Costs used fixed token estimates (for example 8,000 input and 2,000 output for most text tasks). On subscription routes the marginal cash cost is $0, so the comparison between routes could not be checked against anything the user actually spent.

## Decision

1. **Separate verified from unverified outcomes.** An outcome counts as verified only when an independent check decided it: a run with at least one applied check, or a gateway observation that carries an explicit `verificationPassed` boolean. Bare completions still inform the smoothed pass rate but are not quality evidence.
2. **Use conservative intervals.** For each `(capability bucket, provider:model)` the router computes a time-decayed (14-day half-life) one-sided 90% Wilson interval over verified outcomes.
3. **Local qualification and disqualification.** When the decayed count of verified outcomes reaches the minimum for the task's risk (low 4, medium 6, high 12; critical never):
   - if the Wilson lower bound clears the task's quality target, the route is `locally_qualified`, its evidence level is `local_outcomes`, and it may run without a benchmark;
   - if the Wilson upper bound is below the target, the route is rejected with `local_outcomes_below_target`, whatever the benchmark says.
   Critical work keeps its benchmark or human-review gate.
4. **Price by measured tokens.** When a route has at least three recorded runs with provider-reported usage in the bucket, the median input and output tokens replace the per-task heuristic for both metered cost and subscription opportunity cost. Measured local tokens also supersede a third-party per-task cost. Every candidate now carries `expectedTokens` with its `source` (`caller`, `local_outcomes` or `task_heuristic`), so a $0-cash subscription route still shows how much allowance it is expected to burn.

## Boundary

This is a stateless statistic computed on each route from the user's own local receipts. It extends the existing public `computeEmpiricalBucketPriors` and does not introduce a versioned, promoted or rolled-back policy. Evaluated policy learning (R5 in the private execution plan) stays in the commercial layer per ADR 0004.

## Verification

`packages/core/src/routing/local-outcome-routing.test.ts` covers: qualification of an otherwise unmeasured route from verified passes; unverified completions never qualifying; local failures overriding a cheaper route; critical work never qualifying locally; measured tokens flipping the cheaper-per-token route to the one that is cheaper per task; subscription opportunity cost scaling with measured tokens at $0 cash.

## Limits

- Thresholds (sample minimums, 90% one-sided) are initial choices, not tuned against held-out data.
- Buckets are coarse (five capability buckets). A model that is good at one kind of `simple_text` task and poor at another is averaged.
- The router reads the most recent 300 gateway observations and 200 runs, so low-traffic routes decay out of the window.
- Verified outcomes are only as good as the checks that produced them; this change does not add new verifiers.

# ADR 0003: Output-Contract Verification and 1-Hop Bounded Cascade

**Status:** Accepted  
**Components:** `verifiers/output-contract-cascade.ts`, `verifiers/deterministic-canary-verifier.ts`, `runtime/router-runtime.ts`

## Problem

Low-cost models frequently fail strict downstream contracts in two distinct ways:
1. **Formatting wrappers** — emitting correct JSON wrapped in a markdown code fence (` ```json ... ``` `) that breaks `JSON.parse`.
2. **Semantic or structural failure** — emitting truncated JSON, wrong root types (object instead of array), invalid code syntax, or calculation errors.

Retrying formatting failures with a frontier model wastes money; silently accepting semantic failures destroys user trust; unbounded retry loops blow budgets.

## Constraints

- Verification must be deterministic, zero-token, and strictly bounded.
- Every retry or escalation attempt must charge against the parent task's single hard budget and appear in receipts.
- Frozen routes (`forcedRoute`) and benchmark control arms (`contextTrial`) must never cascade automatically.
- Format-compliance canaries (like prepending a magic prefix token) are explicitly rejected as hallucination detectors because formatting compliance does not establish factual accuracy.

## Decision

1. **Contract detection (`detectStrictOutputContract`).** Infers `json_object`, `json_array`, `json_any`, `sql`, `code`, or `none` from the prompt and requested `responseFormat`.
2. **Zero-token deterministic repair (`repairAndVerifyOutputContract`).** Strips a single outer markdown fence verbatim and re-parses + checks exact JSON root type. If valid, the response completes in **1 model call with 0 extra tokens**.
3. **Deterministic integrity canaries (`DeterministicCanaryVerifier`).** Checks grounded source quotes, inline arithmetic equations, and code/delimiter syntax, explicitly reporting unchecked prose as unverified rather than passing.
4. **1-hop bounded cascade escalation.** When deterministic repair fails and remaining task budget permits, `RouterRuntime` constructs a targeted escalation prompt (`buildCascadeEscalationPrompt`), upgrades once to a stronger eligible candidate (`route.verifier_cascade`), and records both attempts in the ledger.

## Trade-offs and failure modes

- **Structural vs semantic coverage.** Deterministic checks catch malformed JSON, wrong root types, unclosed delimiters, arithmetic contradictions, and fabricated quotes, but cannot verify arbitrary open-ended prose quality without an external oracle or human review.
- **Double-pay on hard misses.** When a cheap model fails and cascades to a strong model, total cost equals `cheap + strong`. The offline eval harness (`npm run eval`) explicitly charges both attempts so routing overhead is never hidden.

## Verification

- `verifiers/output-contract-cascade.test.ts`, `verifiers/deterministic-canary-verifier.test.ts`, `runtime/router-runtime.test.ts`
- Offline paired evaluation: `npm run eval` (Contract/Cascade cohort)

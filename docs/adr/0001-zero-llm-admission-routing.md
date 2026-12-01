# ADR 0001: Zero-LLM-Token Admission and Multi-Signal Routing

**Status:** Accepted  
**Components:** `routing/router-optimizer.ts`, `routing/contextual-router-signals.ts`, `routing/system-one-classifier.ts`, `effort/workspace-probe.ts`, `execution/local-arithmetic.ts`

## Problem

Sending every incoming prompt to a frontier model burns cash and quota on routine work. Conversely, calling an LLM "router model" on every turn adds latency, non-determinism, and fixed routing overhead that frequently erases savings on short tasks.

## Constraints

- Admission decisions must incur **0 LLM tokens** and sub-10ms local latency.
- Decisions must be reproducible, inspectable via receipts, and strictly enforce permissions, privacy class, tool capability, context headroom, and hard budgets before inference.
- Calibration evidence from one domain must not silently qualify an unrelated specialized domain.

## Alternatives considered

1. **LLM-as-router (e.g., calling a small LLM to classify every request).** Rejected as the default admission path because it introduces extra network latency, token overhead, and stochastic routing drift before work even begins.
2. **Static prompt-length heuristics.** Rejected because short prompts can require complex reasoning (e.g., SQL aggregation, knapsack optimization) while long prompts can be routine structured extraction.
3. **Unscoped global model rankings.** Rejected because benchmark strength in coding does not establish adequacy in customer-service policy or financial reconciliation.

## Decision

Orchize performs admission in three deterministic local stages:

1. **Deterministic shortcut check (`localArithmetic`, exact workspace lookup).** Exact decimal invoice-vs-PO comparison and integer median calculations finish locally in `<2ms` with `0` model tokens and `$0.00` spend.
2. **Multi-signal contextual extraction (`extractRoutingContextSignals`, `probeWorkspaceTarget`).** Extracts capability bucket (`simple_text`, `structured_extraction`, `reasoning_math_sql`, `code_tool_use`, `long_context_synthesis`), strict output contract (`json_object`, `json_array`, `sql`, `code`), reasoning need, authority risk, and optional workspace scope without calling a model.
3. **Realm-isolated candidate ranking (`RouterOptimizer.createRoutePlan`).** Filters candidates by provider availability, privacy, tools, context, hard budget, and `capabilityDomains` matching, then ranks eligible routes by expected cost per verified outcome while applying time-decayed Beta-Binomial empirical priors (`computeEmpiricalBucketPriors`) when local outcome history exists.

## Trade-offs and failure modes

- **Cold-start conservatism.** When a prompt introduces a specialized capability domain (`customer_service`, `finance`) without calibrated domain profiles, `RouterOptimizer` fails closed (`quality_unproven` / `human_review`) rather than extrapolating blindly.
- **Keyword/structural signal ceilings.** Purely deterministic signals cannot catch every subtle semantic edge case; Orchize relies on downstream output-contract verification and bounded 1-hop cascade escalation (ADR 0003) to recover when an economical initial route underperforms.

## Verification

- `routing/router-optimizer.test.ts`, `routing/contextual-router-signals.test.ts`, `routing/system-one-classifier.test.ts`, `effort/workspace-probe.test.ts`
- Reproducible offline paired evaluation: `npm run eval`

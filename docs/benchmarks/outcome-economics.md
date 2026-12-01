# Optimizing Cost per Accepted Outcome in Multi-Provider AI Execution

**Technical Report & Reproducible Evaluation Protocol** · *Orchize Open-Core (`v0.1.0-preview`, December 2026)*

---

## 1. Objective

Most model routers optimize **cost per token** or **cost per API call**. In real agentic and operational workflows, that metric is misaligned with reality: a cheap model that fails 60% of strict JSON contracts, arithmetic checks, or multi-step reasoning tasks creates hidden retries, human rework, or silent corruption.

Orchize instead optimizes **cost per independently accepted outcome** subject to hard quality, permission, budget, and quota constraints:

$$
\text{Cost per Accepted Outcome} = \frac{\sum_{i=1}^{N} \left(C_{\text{route},i} + C_{\text{exec},i} + C_{\text{verify},i} + C_{\text{retry},i} + \lambda \cdot \mathbf{1}[\neg \text{Accepted}_i]\right)}{\sum_{i=1}^{N} \mathbf{1}[\text{Accepted}_i]}
$$

where $C_{\text{route},i} = 0$ under Orchize's deterministic zero-LLM admission, failed/held/outage attempts remain strictly inside the denominator, and $\lambda \ge 0$ captures the rework or abandonment penalty of an unaccepted task.

---

## 2. Reproducible Offline Evaluation (`npm run eval`, \$0 Spend)

Anyone can reproduce the full 18-case, 4-arm paired study locally with zero API keys:

```sh
npm ci --ignore-scripts --no-audit --no-fund
npm run build
npm run eval          # formatted Markdown report
npm run eval -- --json # complete per-case receipt JSON
```

### Experimental setup
* **Transparency label:** `kind: "synthetic_reproducible_benchmark"` (`actualProviderSpendUsd: 0`). Hypothetical per-call prices (`eval-cheap = $0.008`, `eval-strong = $0.042`, ratio `5.25x`) and deterministic fixture responses exercise the **real production Orchize modules**: `localArithmetic`, `extractRoutingContextSignals`, `RouterOptimizer`, `detectStrictOutputContract`, `repairAndVerifyOutputContract`, bounded 1-hop cascade escalation, and `evaluateThreeArmPairedComparison`.
* **Baselines compared under identical inputs, budgets, and rotated arm order:**
  1. `baseline_strong` — static frontier route on every case.
  2. `baseline_cheap` — static economical route on every case.
  3. `naive_heuristic` — prompt-length threshold (`>140` chars → strong, else cheap).
  4. `orchize_adaptive` — zero-token deterministic shortcut → multi-signal `RouterOptimizer` → zero-token contract repair → 1-hop bounded verifier cascade (charging **both** attempts to Orchize).
* **Honesty controls:** Three of the 18 cases are unsolvable boundary tests (`boundary-outage`, `boundary-budget-hold` below minimum model cost, and `boundary-model-ceiling` where even the strong model fails). All three stay in the denominator.

### Aggregate results (18 cases)

| Policy | Accepted / Total | Sim. Total | Sim. Cost / Accepted | Det. 0-Tok | Contract Repairs | Cascade Recov/Esc | Mean Latency | Budget Violations |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| `baseline_strong` | 15/18 (83.3%) | \$0.714 | \$0.0476 | 0 | 0 | 0/0 | 868.9 ms | 0 |
| `baseline_cheap` | 7/18 (38.9%) | \$0.136 | \$0.0194 | 0 | 0 | 0/0 | 226.7 ms | 0 |
| `naive_heuristic` | 10/18 (55.6%) | \$0.238 | \$0.0238 | 0 | 0 | 0/0 | 340.0 ms | 0 |
| **`orchize_adaptive`** | **15/18 (83.3%)** | **\$0.408** | **\$0.0272** | **3** | **1** | **3/3** | **528.9 ms** | **0** |

### Per-cohort breakdown

| Cohort | `baseline_strong` | `baseline_cheap` | `naive_heuristic` | `orchize_adaptive` |
| --- | ---: | ---: | ---: | ---: |
| `deterministic` (3) | 3/3 (\$0.126) | 2/3 (\$0.024) | 2/3 (\$0.024) | **3/3 (\$0.000)** |
| `routine` (5) | 5/5 (\$0.210) | 5/5 (\$0.040) | 5/5 (\$0.040) | **5/5 (\$0.040)** |
| `contract_cascade` (4) | 4/4 (\$0.168) | 0/4 (\$0.032) | 0/4 (\$0.032) | **4/4 (\$0.158)** |
| `demanding` (3) | 3/3 (\$0.126) | 0/3 (\$0.024) | 3/3 (\$0.126) | **3/3 (\$0.126)** |
| `boundary_honesty` (3) | 0/3 (\$0.084) | 0/3 (\$0.016) | 0/3 (\$0.016) | **0/3 (\$0.084)** |

### Key finding: quality-constrained savings vs. unconstrained cheap-arm paradox

1. **At equal quality parity (`15/18 = 83.3%`)**, `orchize_adaptive` reduces simulated cost per accepted outcome by **-42.9%** (`$0.0272` vs `$0.0476`) and mean latency by **-39.1%** (`528.9 ms` vs `868.9 ms`) versus `baseline_strong`, with zero budget violations.
2. **Contract-cascade trade-off is explicit.** On the 4 `contract_cascade` cases, Orchize saved `$0.034` on the markdown-fenced JSON repair (`$0.008` vs `$0.042`) and paid double (`$0.008 + $0.042 = $0.050`) on the 3 genuine escalations—netting `$0.158` vs `$0.168` while recovering `4/4` where `baseline_cheap` and `naive_heuristic` scored `0/4`.
3. **Why the strict unconstrained 3-arm gate reports `NOT MET` at $\lambda = 0$:** `evaluateThreeArmPairedComparison` requires `orchize_adaptive` to beat *both* `baseline_strong` and `baseline_cheap` on raw `verifiedWorkPerDollar`. Because `baseline_cheap` accepts only `7/18 (38.9%)` while incurring `$0` penalty for abandoning 11 tasks, its raw ratio (`$0.0194/accepted`) beats any policy that pays for strong models on hard tasks.
4. **Abandonment sensitivity:** Solving for the break-even failure penalty $\lambda^*$ yields **$\lambda^* = \$0.0057$ per unaccepted task**. Whenever a failed task costs even **half a cent** in rework, fallback, or human time, `orchize_adaptive` beats every static baseline on total cost per accepted outcome.

---

## 3. Observed Live Multi-Provider Pilot Summary (November 30, 2026)

Separately from the offline fixture above, a 12-task mixed-workload live comparison (`live-2026-11-30-router-v2`) ran single-attempt autonomous execution across two connected subscription backends under rotated arm order and fixed acceptance oracles:

| Arm | Accepted / 12 | Deterministic 0-Token | Raw Input + Output Tokens | Notes |
| --- | ---: | ---: | ---: | --- |
| Direct Provider A (Gemini 4 Neon Low) | 11 / 12 | 0 | ~215k | Missed `allocation` |
| Direct Provider B (GPT-6 Luna Low) | 9 / 12 | 0 | ~225k | Missed `allocation`, `median`, `sql` |
| **Orchize Adaptive** | **11 / 12** | **2** (`median`, `purchase-order`, 0s) | **~183k** | Matched best single arm, beat second arm by +2 tasks; dynamically split tasks across local executor + both providers |

### Honest limitations and engineering lessons from the live runs
* **Shared prompt ambiguity:** All three arms missed `allocation` because *"under a budget of 9"* is ambiguous between strict `< 9` (items P+S, benefit 14) and inclusive `<= 9` (items R+S, benefit 16). The offline v2 suite replaces that with explicit `<= 9`.
* **Subscription seats do not prove metered dollar savings:** Live runs executed inside existing subscriptions (`$0` incremental cash). Raw token counts include differing provider harness prefixes and cache accounting and are **not** interchangeable dollar invoices.
* **Cold-start reserve-failover bug discovered and fixed:** A follow-up live run (`gaps-filled`) hit the 1% reserve floor on Provider A during `reorder` and paused instead of failing over to Provider B because `trySwitchToFallbackRoute` checked `requiresApproval === true` after bounded chat policy had already cleared `requiresApproval`. This has been fixed in `RouterRuntime` with a dedicated regression test (`router-runtime.test.ts`).
* **Sample size:** 12 short single-turn tasks verify end-to-end live mechanics, not production-wide ROI. Independent metered-API replication across larger held-out coding, spreadsheet, document, and multi-turn tool workloads remains an active research milestone.

---

## 4. Protocol for Independent Live Replication

To publish live comparative savings claims on your own workloads:
1. **Preregister before running:** freeze task IDs, input hashes, oracle versions, model/effort identifiers, hard budgets, and quality noninferiority margins.
2. **Separate calibration from held-out evaluation:** never tune routing rules or priors on the held-out test set.
3. **Keep complete denominators:** include timeouts, outages, approval holds, retries, and verifier costs in both arms.
4. **Keep cost units separate:** never mix metered USD cash, cached token discounts, and fixed-window subscription fractions into one column.
5. **Publish negative and inconclusive results plainly.**

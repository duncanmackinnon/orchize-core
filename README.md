# Orchize Open-Core

**Local-first AI execution runtime and zero-LLM-token router optimized for cost per independently accepted outcome.**

**Result:** in the repo's reproducible benchmark (18 synthetic tasks, hypothetical prices, no API keys), Orchize completed as many tasks as always calling the strong model, 15 of 18, at 43% lower simulated cost per completed task ($0.0272 vs $0.0476) and 39% lower mean latency. [Full report and method](docs/benchmarks/outcome-economics.md)

Orchize sits in front of your AI providers, local models, and deterministic code paths. Before inference runs, it classifies work locally in **0 LLM tokens**, chooses deterministic code or an adequate model within hard budgets and quota windows, verifies strict output contracts, escalates bounded failures automatically, and persists auditable receipts in SQLite.

---

## 30-Second Quickstart (\$0 Spend, Zero API Keys)

Requires **Node.js >= 22** (Node.js 24 recommended).

```sh
npm ci --ignore-scripts --no-audit --no-fund
npm run build
npm run demo
```

`npm run demo` starts the real loopback HTTP server (`OrchizeCoreServer`) backed by SQLite WAL and verifies eight subsystems end-to-end with **$0.00** provider spend:

1. **Auth boundary** — rejects unauthenticated receipt reads (`401`).
2. **Deterministic invoice reconciliation** — exact decimal PO-vs-invoice check in `0` tokens, `$0.00`.
3. **Deterministic arithmetic** — exact sorted median in `0` tokens, `$0.00`.
4. **Zero-LLM route admission** — pre-inference multi-signal classification and candidate ranking.
5. **Output-contract cascade** — zero-token deterministic markdown-fence JSON repair + bounded escalation prompt on malformed output.
6. **Opportunity-cost 1% quota reserve hold** — pauses stressed rolling/weekly windows without leaking into paid APIs.
7. **OpenAI-compatible gateway** — serves `/v1/chat/completions` locally against the offline mock adapter.
8. **SQLite restart recovery** — restarts the server on the same DB directory and recovers all persisted task and gateway receipts.

Run the reproducible 18-case, 4-arm outcome-economics benchmark:

```sh
npm run eval
```

Start the local OpenAI-compatible gateway (`http://127.0.0.1:4310/v1`):

```sh
npm run gateway
```

---

## How Execution Works

```mermaid
flowchart LR
    A["Request (HTTP / /v1 Gateway / CLI)"] --> B["Zero-LLM Admission"]
    B -->|exact arithmetic / PO check| C["Deterministic Local Executor (0 tok, $0)"]
    B -->|model needed| D["Multi-Signal Router + Capacity Pacing"]
    D -->|budget or 1% reserve hold| H["Hold / Zero-Cash Pool Failover"]
    D -->|route selected| E["Provider Adapter (OpenAI / Anthropic / Google / Local / Mock)"]
    H -->|permitted fallback| E
    E --> F["Output-Contract Repair & Verifiers"]
    F -->|repaired in 0 tok / accepted| G[("SQLite WAL Receipt Ledger")]
    F -->|rejected & budget allows| D
    C --> G
```

---

## Reproducible Benchmarks & Honest Boundaries

### Offline paired evaluation (`npm run eval` — `synthetic_reproducible_benchmark`, \$0 spend)

18 matched cases across deterministic shortcuts, routine extraction, output-contract repair/cascade, demanding reasoning, and 3 unsolvable honesty boundaries (outage, budget hold, model ceiling), exercising Orchize's real routing, contract-repair, escalation, and paired-gate code:

| Policy | Accepted / 18 | Sim. Total | Sim. Cost / Accepted | Det. 0-Tok | Repairs | Cascade Recov/Esc | Mean Latency | Violations |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| `always_strong` | 15/18 (83.3%) | \$0.714 | \$0.0476 | 0 | 0 | 0/0 | 868.9 ms | 0 |
| `always_cheap` | 7/18 (38.9%) | \$0.136 | \$0.0194 | 0 | 0 | 0/0 | 226.7 ms | 0 |
| `naive_heuristic` | 10/18 (55.6%) | \$0.238 | \$0.0238 | 0 | 0 | 0/0 | 340.0 ms | 0 |
| **`orchize_adaptive`** | **15/18 (83.3%)** | **\$0.408** | **\$0.0272** | **3** | **1** | **3/3** | **528.9 ms** | **0** |

* **-42.9% simulated cost per accepted outcome** and **-39.1% mean latency** vs `always_strong` at identical `15/18` acceptance.
* **Honest strict-gate result:** At `$0` failure penalty, `always_cheap` still beats everyone on raw cost-per-accepted *only* because it abandons 61% of tasks for free. Whenever an unaccepted task costs even **`$0.0057`** in rework or fallback, `orchize_adaptive` beats every static baseline.
* Live multi-provider observations (`11/12` Orchize vs `11/12` Gemini vs `9/12` Codex on a 12-task mixed subscription workload) and full replication methodology are documented in [Outcome Economics Technical Report](docs/benchmarks/outcome-economics.md). Offline fixtures verify system behavior and overhead accounting; they do not guarantee live invoice reductions.

---

## Open-Core Architecture & Extension Seams

Orchize Open-Core is a complete, uncrippled local execution and evaluation engine—not a demo stub. Commercial and organization-scale capabilities plug in cleanly through typed interfaces without modifying core:

| Included in Open-Core (`@orchize/*`) | Extension Seams for Enterprise / Commercial Plugins |
| --- | --- |
| Zero-LLM multi-signal router & realm-isolated optimizer | Live multi-leaderboard benchmark feeds (`CapabilitySourceAdapter`) |
| Opportunity-cost quota pacing, 1% reserve & burn calibration | Custom quota / telemetry readers (`CapacityRateLimitReader`) |
| Output-contract cascade & deterministic canary verifiers | Org-wide SSO, RBAC, policy & audit (`IdentityProvider`, `AuditSink`) |
| Headroom lossless JSON/log/code compaction | Closed-loop policy learning & model specialization (`SpecializationCoordinator`) |
| Loopback HTTP server + OpenAI/Anthropic `/v1` gateway | Hosted control planes & custom routes (`OrchizeServerExtension`) |
| Standard BYOK API + local OpenAI-compatible + mock adapters | Custom / enterprise model & SaaS connectors (`ModelProvider`, `OutcomeNodeExecutor`) |
| Sealed Docker runner & 4-arm paired eval harness | Managed multi-tenant sandboxes & savings certification |

---

## Interactive Zero-LLM Admission Demo

Open [`site/index.html`](site/index.html) locally in any browser to inspect Orchize's local admission policy across deterministic invoice reconciliation, multi-provider routing, and 1% quota reserve holds with zero external network calls.

---

## Documentation & Engineering Deep Dives

* [Architecture, Lifecycle & Extension Points](docs/ARCHITECTURE.md)
* [Outcome Economics Technical Report & Evaluation Protocol](docs/benchmarks/outcome-economics.md)
* [Configuration & Provider Adapters](docs/CONFIGURATION.md)
* [Security Model & Trust Boundary](docs/SECURITY.md)
* [Contributing](docs/CONTRIBUTING.md) · [Changelog](docs/CHANGELOG.md)
* **Architecture Decision Records:**
  * [ADR 0001: Zero-LLM-Token Admission & Multi-Signal Routing](docs/adr/0001-zero-llm-admission-routing.md)
  * [ADR 0002: Separating Cash Spend from Quota Opportunity Cost](docs/adr/0002-cash-vs-quota-opportunity-cost.md)
  * [ADR 0003: Output-Contract Verification & 1-Hop Bounded Cascade](docs/adr/0003-output-contract-cascade.md)
  * [ADR 0004: Strict Open-Core Boundary & Commercial Extension Seams](docs/adr/0004-strict-open-core-boundary.md)

---

## License

Orchize Open-Core is licensed under the [Apache License 2.0](LICENSE) — see [NOTICE](NOTICE) for copyright and brand attribution (prior source notices preserved in [notices/PRIOR-MIT-NOTICE.txt](notices/PRIOR-MIT-NOTICE.txt)).

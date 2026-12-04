# Changelog

All notable changes to Orchize Open-Core are documented here.

## [Unreleased]

### Added
- **More zero-model answers** (`execution/local-answers.ts`): percentage change, weekday and calendar-day counts between ISO dates, and the sum, average, minimum, maximum or range of a listed set of numbers, all in exact decimal arithmetic. A handler answers only when it understands every sentence of the prompt and declines unstated conventions and rounding ties.
- **Exact-response reuse** (`runtime/response-cache.ts`): an identical prompt-only, Read Only request with the same routing settings reuses the earlier checked model answer with zero model calls. The receipt records the source run and the tokens avoided. Time-sensitive and variety-seeking prompts, tool-using answers, failed checks and rejected answers are never reused. Set `ORCHIZE_RESPONSE_CACHE=off` to disable it or `ORCHIZE_RESPONSE_CACHE_MAX_AGE_HOURS` to shorten the seven-day window.

## [0.1.0-preview] — 2026-12-01

### Added
- **Strict Open-Core Architecture**: Decoupled `@orchize/contracts` and `@orchize/core` from private/commercial modules (`OrchizeServerExtension`, `CapacityRateLimitReader`, `SpecializationCoordinator`, `SubscriptionExecutionBridge`, and `enterprise/` local seams) with an automated static import-boundary test.
- **Zero-LLM Admission & Multi-Signal Router**: Deterministic task classification (`TieredTaskClassifier`), capability-bucket & contract extraction (`extractRoutingContextSignals`), workspace probing (`probeWorkspaceTarget`), and realm-isolated `RouterOptimizer`.
- **Opportunity-Cost Quota Pacing & Burn Calibration**: Multi-window (`5h` + weekly) pace inference (`inferCapacityPace`), 1% reserve admission hold (`subscriptionReserveDecision`), reserve failover across permitted pools, and empirical weighted burn-rate calibration (`calibrateProviderBurnRates`).
- **Output-Contract Cascade & Deterministic Verifiers**: Strict JSON/SQL/code contract detection, zero-token markdown-fence repair (`repairAndVerifyOutputContract`), 1-hop bounded escalation prompts, and `DeterministicCanaryVerifier`.
- **Open-Core Server & CLI**: Auditable loopback-only `OrchizeCoreServer` with constant-time bearer auth, deterministic zero-token shortcuts (`localArithmetic`), OpenAI/Anthropic-compatible gateway (`/v1/*`), SQLite WAL receipt persistence, and 30-second offline CLI (`orchize demo`, `orchize eval`, `orchize gateway`, `orchize inspect`).
- **Reproducible Outcome-Economics Benchmark**: 18-case 4-arm offline paired evaluation harness (`orchize eval`) and technical report (`docs/benchmarks/outcome-economics.md`).

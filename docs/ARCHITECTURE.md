# Orchize Open-Core Architecture

Orchize is a local-first AI execution control plane designed to optimize **total cost per independently accepted outcome** rather than raw token price.

## Design principles

1. **Zero-LLM-token admission.** Classification, workspace probing, candidate filtering, and route ranking execute locally in deterministic TypeScript before any model is called.
2. **Separate cash from quota opportunity cost.** Metered API spend (`USD`) and fixed-window subscription/pool allowances (`remaining%`, reset horizon, burn pace) are never collapsed into a single fabricated number.
3. **Verify outputs before accepting them.** Strict structural contracts (JSON object/array, SQL, code syntax, arithmetic/quote canaries) run deterministically; cheap formatting errors (e.g., markdown fences) are repaired in zero extra tokens, and genuine failures trigger a bounded 1-hop cascade escalation within the task's hard budget.
4. **Fail-closed budgets and permissions.** A task's hard cash/token/turn/tool envelope governs every retry, escalation, and child call. Workspace writes and host commands remain strictly brokered by Orchize, never delegated blindly to external model runtimes.
5. **Clean Open-Core extension seams.** Core interfaces (`ModelProvider`, `CapacityRateLimitReader`, `OrchizeServerExtension`, `SpecializationCoordinator`, `IdentityProvider`, `SecretsProvider`, `AuditSink`) let self-hosted teams and commercial extensions plug in without modifying the core runtime.

## Execution lifecycle

```mermaid
flowchart LR
    A["Request (HTTP / OpenAI Gateway / CLI)"] --> B["Zero-LLM Admission"]
    B -->|exact arithmetic / PO check| C["Deterministic Local Executor (0 tok, $0)"]
    B -->|model needed| D["Multi-Signal Router + Capacity Pacing"]
    D -->|budget or 1% reserve hold| H["Hold / Failover to Healthy Pool"]
    D -->|route selected| E["Provider Adapter (API / Local / Mock)"]
    H -->|permitted fallback| E
    E --> F["Output-Contract Repair & Verifiers"]
    F -->|repaired in 0 tok / accepted| G["SQLite WAL Receipt Ledger"]
    F -->|rejected & budget allows| D
    C --> G
```

## Module map (`packages/core/src/`)

| Module | Responsibility |
| --- | --- |
| `routing/` | `RouterOptimizer`, `TieredTaskClassifier`, `extractRoutingContextSignals`, `computeEmpiricalBucketPriors`, `BenchmarkScoreTable`, `TokenDeflationPlanner` |
| `effort/` | `EffortEstimator`, `probeWorkspaceTarget` (workspace-aware difficulty sizing) |
| `capacity/` | `CapacityService`, `inferCapacityPace`, `selectPlanningWindow`, `constrainingCapacityPace`, `subscriptionReserveDecision`, `calibrateProviderBurnRates`, `applyCapacityRoutePreference` |
| `verifiers/` | `output-contract-cascade` (strict contract detection, zero-token fence repair, bounded escalation prompts), `DeterministicCanaryVerifier` |
| `context/` | `HeadroomContextCompressor` (lossless JSON/log/code compaction with reversible content-addressed tickets), `ContextPlanner`, `LocalContextOptimizer` |
| `execution/` | `localArithmetic` (exact decimal invoice reconciliation & median), `step-routing-policy`, `TaskMailbox`, `AgentPortAllocator`, `ModelConferenceRoom` |
| `runtime/` | `RouterRuntime` — durable state machine, hard budget enforcement, approval gates, bounded escalation, crash recovery |
| `server/` | `OrchizeCoreServer` — loopback-only HTTP API (`/orchize/v1/*`) + OpenAI/Anthropic-compatible gateway (`/v1/*`) + `OrchizeServerExtension` plugin host |
| `gateway/` | `GatewayService` — OpenAI/Anthropic request translation, route preview, shadow/route/passthrough modes, savings report |
| `providers/` | `ProviderRegistry`, `MockProvider`, `OpenAIResponsesProvider`, `AnthropicProvider`, `GoogleProvider`, `OpenRouterProvider`, `OpenAICompatibleProvider` |
| `telemetry/` | `TelemetryStore` — Node built-in `node:sqlite` WAL store for runs, append-only events, idempotent model charges, reservations, approvals, and calibrations |
| `benchmarks/` & `evidence/` | `BenchmarkV2Runner`, `PairedPilotGateService`, `evaluateThreeArmPairedComparison`, `BenchmarkEconomicsEstimator` |
| `sandbox/` & `tools/` | `SealedDockerRunner` (fail-closed read-only, network-disabled container runner), `LocalToolExecutor`, `ToolRegistry` |
| `enterprise/` | Local default implementations of `IdentityProvider`, `ManagedConfigurationProvider`, `SecretsProvider`, `AuditSink`, `ArtifactStore` |

## Extension points

* **Custom model providers**: Implement `ModelProvider` (`id`, `isAvailable`, `listModels`, `complete`) and pass via `createOrchizeCore({ extraProviders })`.
* **Quota / capacity readers**: Implement `CapacityRateLimitReader` (`read(sourceId) => Promise<CapacityProviderMeasurement>`) to feed rolling/weekly quota observations into the opportunity-cost pacing engine.
* **Custom HTTP routes**: Implement `OrchizeServerExtension` (`id`, `handle(ctx)`) and register via `createOrchizeCore({ extensions })` or `server.registerExtension(...)`. Extensions execute only after bearer auth succeeds.
* **Capability evidence sources**: Implement `CapabilitySourceAdapter` to feed external or private benchmark suites into `CapabilityEvidenceService`.
* **Enterprise governance**: Replace `LocalIdentityProvider`, `LocalManagedConfigurationProvider`, `PersistentLocalSecretsProvider`, and `LocalAuditSink` with organization-backed implementations.

# ADR 0004: Strict Open-Core Boundary and Commercial Extension Seams

**Status:** Accepted  
**Components:** `packages/core/src/oss-index.ts`, `packages/core/src/server/core-oss-server.ts`, `packages/core/src/oss-boundary.test.ts`, `packages/core/src/enterprise/local-services.ts`

## Problem

An open-source AI infrastructure project fails if it either:
- **Cripples the open-source core** behind artificial paywalls (eroding engineering credibility and developer adoption), or
- **Couples core execution tightly to vendor-specific scrapers, consumer-subscription CLI wrappers, or private hosted infrastructure** (creating Terms-of-Service exposure, fragile undocumented parsers, security-audit friction, and zero commercial separation).

## Decision

Orchize enforces a **strict Open-Core architectural boundary**, verified automatically on every test run by `oss-boundary.test.ts`:

### Public Open-Core (`@orchize/contracts`, `@orchize/core`, `@orchize/cli`)
- Complete local execution engine (`RouterRuntime`), zero-LLM admission & multi-signal router (`RouterOptimizer`, `TieredTaskClassifier`, `extractRoutingContextSignals`), deterministic shortcuts (`localArithmetic`), opportunity-cost quota pacing & burn-rate calibration math (`CapacityService`, `inferCapacityPace`, `calibrateProviderBurnRates`), output-contract cascade & canary verifiers, Headroom lossless context compaction, SQLite WAL receipt ledger, OpenAI/Anthropic-compatible loopback gateway (`OrchizeCoreServer`, `GatewayService`), standard API/local/mock provider adapters, sealed Docker runner, and reproducible outcome-economics benchmark harness.

### Private / Commercial Extension Layer (kept outside the public repository)
- **Live multi-leaderboard benchmark ingestion & curated routing priors** (plugged in via `CapabilitySourceAdapter`).
- **Consumer subscription CLI bridges & local client DB readers** (kept out of OSS due to provider ToS boundaries and undocumented local DB formats; plugged in via `ModelProvider` + `CapacityRateLimitReader`).
- **Enterprise governance & fleet control plane** (SSO/SAML/RBAC, organization spend policies, cross-employee attribution, audit pipelines via `IdentityProvider`, `ManagedConfigurationProvider`, `SecretsProvider`, `AuditSink`).
- **Closed-loop policy learning & weight-space model specialization** (plugged in via `SpecializationCoordinator`).
- **Hosted control surfaces, SaaS business-app connectors, and desktop packaging** (plugged in via `OrchizeServerExtension` and `OutcomeNodeExecutor`).

## Verification

- `oss-boundary.test.ts` statically parses every non-test source file in the OSS core and fails CI if any import references a private/commercial module.
- Clean-room export verification rebuilds and tests the exported OSS tree in an isolated directory with zero access to the private monorepo or its Git history.

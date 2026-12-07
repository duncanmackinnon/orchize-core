/**
 * Orchize Open-Core Public API
 *
 * Clean, strict open-core entrypoint exposing:
 * - Zero-LLM admission & multi-signal routing (`RouterOptimizer`, `TieredTaskClassifier`, `extractRoutingContextSignals`)
 * - Opportunity-cost quota pacing & burn-rate calibration (`CapacityService`, `inferCapacityPace`, `calibrateProviderBurnRates`)
 * - Output-contract cascade & deterministic verifiers (`repairAndVerifyOutputContract`, `DeterministicCanaryVerifier`)
 * - Headroom lossless context compaction (`HeadroomContextCompressor`)
 * - Local execution runtime, SQLite WAL ledger & OpenAI-compatible gateway (`RouterRuntime`, `GatewayService`, `OrchizeCoreServer`)
 * - Reproducible outcome-economics evaluation (`BenchmarkV2Runner`, `evaluateThreeArmPairedComparison`, `PairedPilotGateService`)
 *
 * Strictly zero dependencies on private/commercial modules (live leaderboard scrapers,
 * consumer subscription CLI adapters, local DB ingestors, enterprise connectors,
 * weight-space specialization, hosted mobile relay, or desktop shells).
 */

import { mkdir } from "node:fs/promises";
import path from "node:path";
import type { FusionPanel } from "@orchize/contracts";
import {
  defaultPanels,
  modelsForProvider,
  readConfig,
  type ProviderId,
  type RouterConfig
} from "./config.js";
import type {
  MemorySecretsProvider} from "./enterprise/local-services.js";
import {
  PersistentLocalSecretsProvider
} from "./enterprise/local-services.js";
import { TelemetryStore } from "./telemetry/telemetry-store.js";
import { CapabilityEvidenceService } from "./capabilities/capability-evidence-service.js";
import { WorkspaceService } from "./workspaces/workspace-service.js";
import { ProviderRegistry } from "./providers/provider-registry.js";
import { RegistryProvider } from "./providers/registry-provider.js";
import { MockProvider } from "./providers/mock-provider.js";
import { OpenAIResponsesProvider } from "./providers/openai-responses-provider.js";
import { AnthropicProvider } from "./providers/anthropic-provider.js";
import { GoogleProvider } from "./providers/google-provider.js";
import { OpenRouterProvider } from "./providers/openrouter-provider.js";
import { OpenAICompatibleProvider } from "./providers/openai-compatible-provider.js";
import type { ModelProvider } from "./providers/model-provider.js";
import { RouterRuntime } from "./runtime/router-runtime.js";
import { GatewayService } from "./gateway/gateway-service.js";
import { CapacityService } from "./capacity/capacity-service.js";
import {
  OrchizeCoreServer,
  type OrchizeServerExtension
} from "./server/core-oss-server.js";

export interface CreateOrchizeCoreOptions {
  dataDir: string;
  host?: string;
  port?: number;
  authToken?: string;
  defaultProvider?: ProviderId;
  maxTaskBudgetUsd?: number;
  dailySpendLimitUsd?: number;
  monthlySpendLimitUsd?: number;
  defaultWorkspacePath?: string;
  /** Additional custom or commercial provider adapters. */
  extraProviders?: ModelProvider[];
  /** Include standard API providers (OpenAI, Anthropic, Google, OpenRouter, local). Default: true. */
  includeStandardProviders?: boolean;
  /** Include deterministic offline MockProvider. Default: true. */
  includeMockProvider?: boolean;
  /** Additional server route extensions (commercial or custom). */
  extensions?: OrchizeServerExtension[];
  panels?: FusionPanel[];
}

export interface OrchizeCoreInstance {
  config: RouterConfig;
  telemetry: TelemetryStore;
  secrets: MemorySecretsProvider;
  providers: ProviderRegistry;
  capacity: CapacityService;
  workspaces: WorkspaceService;
  capabilityEvidence: CapabilityEvidenceService;
  runtime: RouterRuntime;
  gateway: GatewayService;
  server: OrchizeCoreServer;
  start(): Promise<{ host: string; port: number; url: string; token: string }>;
  close(): Promise<void>;
}

/**
 * Bootstrap a complete, self-contained local Orchize Open-Core runtime and
 * loopback HTTP server backed by SQLite WAL persistence.
 */
export async function createOrchizeCore(
  options: CreateOrchizeCoreOptions
): Promise<OrchizeCoreInstance> {
  await mkdir(options.dataDir, { recursive: true });
  const base = readConfig();
  const config: RouterConfig = {
    ...base,
    host: options.host ?? "127.0.0.1",
    port: options.port ?? 0,
    mobileToken: options.authToken ?? base.mobileToken,
    dataDir: options.dataDir,
    defaultProvider: options.defaultProvider ?? "mock",
    defaultWorkspacePath: options.defaultWorkspacePath ?? options.dataDir,
    maxTaskBudgetUsd: options.maxTaskBudgetUsd ?? base.maxTaskBudgetUsd,
    spendLimits: {
      dailyUsd: options.dailySpendLimitUsd ?? base.spendLimits.dailyUsd,
      monthlyUsd: options.monthlySpendLimitUsd ?? base.spendLimits.monthlyUsd
    }
  };

  const telemetry = await TelemetryStore.open(
    path.join(config.dataDir, "telemetry.sqlite")
  );
  const secrets = await PersistentLocalSecretsProvider.open(
    path.join(config.dataDir, "secrets.local.json")
  );
  const getSecret = (name: string) => secrets.get(name);
  const capabilityEvidence = new CapabilityEvidenceService(telemetry);
  const workspaces = new WorkspaceService(telemetry, config.defaultWorkspacePath);
  await workspaces.initialize();

  const adapterList: ModelProvider[] = [];
  const mock =
    options.includeMockProvider !== false ? new MockProvider() : undefined;
  if (mock) adapterList.push(mock);
  if (options.includeStandardProviders !== false) {
    adapterList.push(
      new OpenRouterProvider(getSecret),
      new OpenAIResponsesProvider({
        baseUrl: process.env.OPENAI_BASE_URL ?? "https://api.openai.com/v1",
        getSecret,
        defaultModels: modelsForProvider(config, "openai")
      }),
      new AnthropicProvider(getSecret),
      new GoogleProvider(getSecret),
      new OpenAICompatibleProvider({
        id: "local",
        baseUrl: () =>
          process.env.ORCHIZE_LOCAL_MODEL_URL ??
          process.env.ALTCANVAS_LOCAL_MODEL_URL ??
          "http://127.0.0.1:1234/v1",
        getSecret,
        privacyClass: "workspace",
        defaultModels: [
          process.env.ORCHIZE_LOCAL_MODEL?.trim() || "local-model"
        ],
        local: true
      })
    );
  }
  if (options.extraProviders?.length) {
    adapterList.push(...options.extraProviders);
  }

  const providers = new ProviderRegistry(adapterList);
  if (mock) providers.seedModels(await mock.listModels());
  for (const extra of options.extraProviders ?? []) {
    if (extra.isAvailable()) {
      providers.seedModels(await extra.listModels());
    }
  }
  providers.seedModels(config.modelCatalog ?? []);

  const registryProvider = new RegistryProvider(
    providers,
    config.defaultProvider
  );
  const panels = options.panels ?? defaultPanels(config);
  const capacity = new CapacityService(telemetry);
  const executableProviderIds = () =>
    providers
      .listProviders()
      .filter((provider) => provider.isAvailable())
      .map((provider) => provider.id);

  const runtime = new RouterRuntime(
    config,
    registryProvider,
    panels,
    telemetry,
    providers,
    () => ({}),
    executableProviderIds,
    capacity,
    () => workspaces.snapshot().activeWorkspacePath,
    capabilityEvidence
  );
  runtime.recoverRuns();

  const gateway = new GatewayService(
    config,
    providers,
    panels,
    telemetry,
    capacity,
    executableProviderIds,
    capabilityEvidence
  );

  const server = new OrchizeCoreServer({
    config,
    runtime,
    telemetry,
    providers,
    gateway,
    capacity,
    workspaces,
    extensions: options.extensions
  });

  return {
    config,
    telemetry,
    secrets,
    providers,
    capacity,
    workspaces,
    capabilityEvidence,
    runtime,
    gateway,
    server,
    async start() {
      const bound = await server.listen();
      return { ...bound, token: server.token };
    },
    async close() {
      await server.close();
      telemetry.close();
    }
  };
}

// --- Core Routing & Admission ---
export {
  RouterOptimizer,
  applyBoundedChatPolicy,
  type RouteConstraints
} from "./routing/router-optimizer.js";
export { TieredTaskClassifier } from "./routing/system-one-classifier.js";
export {
  extractRoutingContextSignals,
  computeEmpiricalBucketPriors,
  mapTaskTypeToCapabilityBucket,
  type RoutingCapabilityBucket,
  type RoutingContextSignals,
  type EmpiricalModelPrior
} from "./routing/contextual-router-signals.js";
export { BenchmarkScoreTable } from "./routing/benchmark-score-table.js";
export { TokenDeflationPlanner } from "./routing/token-deflation-planner.js";
export { EffortEstimator, workspaceEnvironmentSignals } from "./effort/effort-estimator.js";
export { probeWorkspaceTarget, extractTargetTerms } from "./effort/workspace-probe.js";
export { TaskCompiler } from "./agent/task-compiler.js";
export { localArithmetic } from "./execution/local-arithmetic.js";

// --- Capacity Pacing & Quota Calibration ---
export { CapacityService } from "./capacity/capacity-service.js";
export { CapacityResetWatcher } from "./capacity/capacity-reset-watcher.js";
export {
  inferCapacityPace,
  selectPlanningWindow,
  constrainingCapacityPace,
  defaultResolveQuotaPool,
  defaultSubscriptionPlanProfile,
  type CapacityRateLimitReader,
  type QuotaPoolResolver,
  type SubscriptionPlanProfile,
  type SubscriptionPlanProfileResolver
} from "./capacity/capacity-pace.js";
export {
  SUBSCRIPTION_RESERVE_FRACTION,
  SubscriptionReserveError,
  subscriptionReserveDecision,
  subscriptionCapacityOpportunityPrice,
  capacityScarcityMultiplier
} from "./capacity/subscription-reserve.js";
export {
  calibrateProviderBurnRates,
  buildUsageLedgerReport,
  weightedUsageTokens,
  rawUsageTokens
} from "./capacity/quota-burn-calibrator.js";
export { applyCapacityRoutePreference } from "./capacity/pace-route-choice.js";

// --- Verifiers & Context Compaction ---
export {
  detectStrictOutputContract,
  repairAndVerifyOutputContract,
  buildCascadeEscalationPrompt,
  type StrictOutputContract,
  type ContractRepairResult
} from "./verifiers/output-contract-cascade.js";
export { DeterministicCanaryVerifier } from "./verifiers/deterministic-canary-verifier.js";
export {
  HeadroomContextCompressor,
  HeadroomJsonCrusher,
  HeadroomLogCollapser,
  HeadroomCodeOutlineCompressor,
  HeadroomCcrStore
} from "./context/headroom-compressor.js";

// --- Runtime, Gateway, Providers & Persistence ---
export { RouterRuntime, type SubmitTaskOptions } from "./runtime/router-runtime.js";
export {
  OrchizeCoreServer,
  type OrchizeCoreServerOptions,
  type OrchizeServerExtension,
  type OrchizeServerExtensionContext
} from "./server/core-oss-server.js";
export { GatewayService } from "./gateway/gateway-service.js";
export { TelemetryStore } from "./telemetry/telemetry-store.js";
export { ProviderRegistry } from "./providers/provider-registry.js";
export { RegistryProvider } from "./providers/registry-provider.js";
export { MockProvider } from "./providers/mock-provider.js";
export { OpenAIResponsesProvider } from "./providers/openai-responses-provider.js";
export { AnthropicProvider } from "./providers/anthropic-provider.js";
export { GoogleProvider } from "./providers/google-provider.js";
export { OpenRouterProvider } from "./providers/openrouter-provider.js";
export { OpenAICompatibleProvider } from "./providers/openai-compatible-provider.js";
export type { ModelProvider } from "./providers/model-provider.js";
export type {
  SubscriptionAuthenticationState,
  SubscriptionExecutionBridge,
  SubscriptionLoginStartResult
} from "./providers/subscription-bridge.js";

// --- Outcomes, Evaluation & Enterprise Extension Seams ---
export { OutcomeService, type OutcomeServiceOptions } from "./outcomes/outcome-service.js";
export {
  registerDefaultSpecializationFactory,
  type SpecializationCoordinator
} from "./outcomes/specialization-hook.js";
export {
  PairedPilotGateService,
  evaluateThreeArmPairedComparison,
  loadPairedPilotPreregistration
} from "./evidence/paired-pilot-gate.js";
export { BenchmarkV2Runner } from "./benchmarks/benchmark-v2-runner.js";
export { BenchmarkEconomicsEstimator } from "./benchmarks/benchmark-economics.js";
export { SealedDockerRunner } from "./sandbox/sealed-runner.js";
export { CapabilityEvidenceService } from "./capabilities/capability-evidence-service.js";
export { capabilityRequirementsForTask, inferCapabilityRequirements } from "./capabilities/capability-taxonomy.js";
export {
  LocalIdentityProvider,
  LocalManagedConfigurationProvider,
  MemorySecretsProvider,
  PersistentLocalSecretsProvider,
  LocalAuditSink,
  LocalArtifactStore
} from "./enterprise/local-services.js";
export { hashJson, sha256, stableStringify } from "./utils/stable-json.js";

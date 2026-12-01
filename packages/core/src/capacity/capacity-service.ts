import { randomUUID } from "node:crypto";
import type {
  CapacityHandoffOutcomeRequest,
  CapacityHandoffOutcomeResponse,
  CapacityAutopilotDecision,
  CapacityIntegrationMode,
  CapacityLearningSnapshot,
  CapacityNeedInference,
  CapacityOptimizationPolicy,
  CapacityPreset,
  CapacityProviderMeasurement,
  CapacityQuotaUnit,
  CapacityRecommendation,
  CapacityRouteAdvice,
  CapacityRouteSourceDetail,
  CapacitySubscriptionAwareness,
  CapacitySubscriptionRecommendation,
  CapacitySnapshot,
  CapacitySourceDisposition,
  CapacitySource,
  CapacitySourceKind,
  CapacitySourceUtilization,
  CapacityUsageConfidence,
  CapacityUsageImportRecord,
  CapacityUsageLeftSource,
  CapacityUsageObservation,
  CapacityUsageState,
  EffortEstimate,
  GatewayUsageObservation,
  OrchizeProductIdentity,
  PrivacyClass,
  RoutePlan,
  TaskDomain,
  TaskSpec,
  TaskType
} from "@orchize/contracts";
import { TASK_TYPES } from "@orchize/contracts";
import { TaskCompiler } from "../agent/task-compiler.js";
import type { TelemetryStore } from "../telemetry/telemetry-store.js";
import {
  defaultResolveQuotaPool,
  defaultSubscriptionPlanProfile,
  type CapacityRateLimitReader,
  type QuotaPoolResolver,
  type SubscriptionPlanProfileResolver
} from "./capacity-pace.js";
import {
  SUBSCRIPTION_RESERVE_FRACTION,
  SubscriptionReserveError,
  subscriptionReserveDecision,
  type SubscriptionReserveProvider
} from "./subscription-reserve.js";

const DOMAINS: TaskDomain[] = [
  "software",
  "business",
  "finance",
  "research",
  "operations",
  "general"
];

const QUOTA_UNITS: CapacityQuotaUnit[] = [
  "requests",
  "credits",
  "tokens",
  "minutes",
  "tasks",
  "seat"
];

const SOURCE_KINDS: CapacitySourceKind[] = [
  "api_provider",
  "subscription_seat",
  "bundled_tool",
  "local_model",
  "enterprise_gateway",
  "credit_pool"
];

const INTEGRATION_MODES: CapacityIntegrationMode[] = [
  "direct_api",
  "official_mcp",
  "extension_bridge",
  "assisted_saas",
  "manual_import",
  "admin_usage_import"
];

const PRIVACY_RANK: Record<PrivacyClass, number> = {
  public: 0,
  workspace: 1,
  confidential: 2,
  restricted: 3
};

const COMMON_WORK_TASKS: TaskType[] = [
  "planning",
  "business_analysis",
  "financial_analysis",
  "research_synthesis",
  "document_work",
  "spreadsheet_analysis",
  "extraction_classification",
  "review_judging"
];

const CAPACITY_LOOKBACK_DAYS = 30;
const API_ONLY_QUALIFICATION_WINDOW_DAYS = 21;
const MIN_API_ONLY_EVIDENCE_SAMPLES = 3;
const API_ONLY_ACTIVATION_WINDOW_DAYS = 60;
const MIN_API_ONLY_ACTIVATION_EVIDENCE_SAMPLES = 8;
const UNKNOWN_QUOTA_EXPECTED_MONTHLY_TASKS = 10;
const PROVIDER_MEASUREMENT_MAX_AGE_MS = 30 * 60 * 1000;
const PROVIDER_MEASUREMENT_KNOWN_AGE_MS = 10 * 60 * 1000;

export interface RuntimeCapacityOutcome {
  runId: string;
  sourceId?: string;
  provider: string;
  modelIds: string[];
  taskType: TaskType;
  domain: TaskDomain;
  outcome: CapacityUsageObservation["outcome"];
  inputTokens: number;
  cachedInputTokens: number;
  outputTokens: number;
  /** Actual incremental provider charge when this was a metered API route. */
  actualCostUsd?: number;
  verificationPassed?: boolean;
}

const SOFTWARE_TASKS: TaskType[] = [
  "code_editing",
  "bug_fixing",
  "test_repair",
  "repo_qa",
  "refactoring",
  "review_judging",
  "planning",
  "completion"
];

const CAPACITY_PRESETS: CapacityPreset[] = [
  {
    id: "chatgpt-plus",
    name: "ChatGPT Plus / Team seat",
    badge: "Subscription",
    description:
      "Use this for meaningful general, business, finance, research, and document work before incremental API spend. Human-in-loop unless connected through an official API or approved integration.",
    source: {
      id: "capacity:chatgpt-plus",
      name: "ChatGPT Plus / Team seat",
      kind: "subscription_seat",
      integrationMode: "manual_import",
      provider: "openai",
      planName: "ChatGPT Plus / Team",
      paidBy: "unknown",
      monthlyCostUsd: 20,
      quotaUnit: "tasks",
      allowedTaskTypes: [
        ...new Set([...COMMON_WORK_TASKS, ...SOFTWARE_TASKS])
      ],
      domains: ["general", "business", "finance", "research", "operations", "software"],
      privacyClass: "workspace",
      supportsAutomation: false,
      canExecuteProgrammatically: false,
      humanInLoopRequired: true,
      notes:
        "Preset only records already-paid capacity. Orchize should use official APIs/connectors and human-in-loop handoff; it must not automate a consumer web UI against provider terms.",
      metadata: { presetId: "chatgpt-plus", subscriptionFirst: true }
    }
  },
  {
    id: "claude-pro",
    name: "Claude Pro / Team seat",
    badge: "Subscription",
    description:
      "Use this for writing, research, long-context synthesis, planning, review, and business/document tasks when the user or employer already pays for the seat.",
    source: {
      id: "capacity:claude-pro",
      name: "Claude Pro / Team seat",
      kind: "subscription_seat",
      integrationMode: "manual_import",
      provider: "anthropic",
      planName: "Claude Pro / Team",
      paidBy: "unknown",
      monthlyCostUsd: 20,
      quotaUnit: "tasks",
      allowedTaskTypes: [
        "planning",
        "business_analysis",
        "research_synthesis",
        "long_context_synthesis",
        "document_work",
        "review_judging",
        "repo_qa"
      ],
      domains: ["general", "business", "research", "operations", "software"],
      privacyClass: "workspace",
      supportsAutomation: false,
      canExecuteProgrammatically: false,
      humanInLoopRequired: true,
      notes:
        "Preset only records already-paid capacity. Orchize should package prompts/context for user-approved use unless an official API or enterprise integration is configured.",
      metadata: { presetId: "claude-pro", subscriptionFirst: true }
    }
  },
  {
    id: "cursor-pro",
    name: "Cursor Pro / Business",
    badge: "Developer tool",
    description:
      "Use this for software tasks when a developer already has bundled coding-agent capacity. Tracks adoption and compares it against Orchize-routed API execution.",
    source: {
      id: "capacity:cursor-pro",
      name: "Cursor Pro / Business",
      kind: "bundled_tool",
      integrationMode: "manual_import",
      provider: "cursor",
      planName: "Cursor Pro / Business",
      paidBy: "unknown",
      monthlyCostUsd: 20,
      quotaUnit: "tasks",
      allowedTaskTypes: SOFTWARE_TASKS,
      domains: ["software", "general"],
      privacyClass: "workspace",
      supportsAutomation: false,
      canExecuteProgrammatically: false,
      humanInLoopRequired: true,
      notes:
        "Tracks an already-paid developer tool. Orchize should measure real outcomes and avoid duplicating spend when the seat is underused.",
      metadata: { presetId: "cursor-pro", subscriptionFirst: true }
    }
  },
  {
    id: "gemini-advanced",
    name: "Gemini Advanced / Workspace",
    badge: "Subscription",
    description:
      "Use this for Google-adjacent research, document, spreadsheet, and general work when the subscription or workspace plan is already paid.",
    source: {
      id: "capacity:gemini-advanced",
      name: "Gemini Advanced / Workspace",
      kind: "subscription_seat",
      integrationMode: "manual_import",
      provider: "google",
      planName: "Gemini Advanced / Workspace",
      paidBy: "unknown",
      monthlyCostUsd: 20,
      quotaUnit: "tasks",
      allowedTaskTypes: [
        "planning",
        "business_analysis",
        "financial_analysis",
        "research_synthesis",
        "document_work",
        "spreadsheet_analysis",
        "extraction_classification",
        "long_context_synthesis"
      ],
      domains: ["general", "business", "finance", "research", "operations"],
      privacyClass: "workspace",
      supportsAutomation: false,
      canExecuteProgrammatically: false,
      humanInLoopRequired: true,
      notes:
        "Records paid Google AI capacity. Programmatic execution should use official Google APIs or approved Workspace integrations.",
      metadata: { presetId: "gemini-advanced", subscriptionFirst: true }
    }
  },
  {
    id: "google-ai-pro",
    name: "Google AI Pro / Ultra (Antigravity)",
    badge: "Subscription",
    description:
      "Google AI plan capacity used through the signed-in Antigravity CLI. Orchize reads its 5-hour rolling and weekly quota windows, keeps a 1% reserve, and resumes held work automatically after a measured reset.",
    source: {
      id: "capacity:google-ai-pro",
      name: "Google AI Pro / Ultra (Antigravity)",
      kind: "subscription_seat",
      integrationMode: "extension_bridge",
      provider: "google",
      planName: "Google AI Pro",
      paidBy: "unknown",
      monthlyCostUsd: 19.99,
      quotaUnit: "tasks",
      allowedTaskTypes: [...new Set([...COMMON_WORK_TASKS, ...SOFTWARE_TASKS])],
      domains: ["general", "business", "finance", "research", "operations", "software"],
      privacyClass: "workspace",
      supportsAutomation: false,
      canExecuteProgrammatically: false,
      humanInLoopRequired: true,
      notes:
        "Measured automatically from Google AI plan 5-hour and weekly windows once Antigravity is signed in. Writes stay behind Orchize approvals.",
      metadata: {
        presetId: "google-ai-pro",
        subscriptionFirst: true,
        integrationId: "google_ai_plan_status",
        executionProvider: "antigravity"
      }
    }
  },
  {
    id: "openrouter-api",
    name: "OpenRouter BYOK API",
    badge: "API fallback",
    description:
      "Use this as a direct programmable API route when existing subscriptions cannot execute, verification needs automation, or the measured subscription value is consistently poor.",
    source: {
      id: "capacity:openrouter-api",
      name: "OpenRouter BYOK API",
      kind: "api_provider",
      integrationMode: "direct_api",
      provider: "openrouter",
      planName: "BYOK API",
      paidBy: "user",
      monthlyCostUsd: 0,
      quotaUnit: "tasks",
      allowedTaskTypes: [...TASK_TYPES],
      domains: ["software", "business", "finance", "research", "operations", "general"],
      privacyClass: "workspace",
      supportsAutomation: true,
      canExecuteProgrammatically: true,
      humanInLoopRequired: false,
      notes:
        "Direct programmable fallback. Orchize should still compare cost and quality against already-paid subscriptions.",
      metadata: { presetId: "openrouter-api", apiFallback: true }
    }
  },
  {
    id: "local-model",
    name: "Local model endpoint",
    badge: "$0 marginal",
    description:
      "Use this for low-risk or private tasks when a local OpenAI-compatible endpoint is available. It is programmable and has no incremental API spend.",
    source: {
      id: "capacity:local-model",
      name: "Local model endpoint",
      kind: "local_model",
      integrationMode: "direct_api",
      provider: "local",
      planName: "OpenAI-compatible local endpoint",
      paidBy: "user",
      monthlyCostUsd: 0,
      quotaUnit: "tasks",
      allowedTaskTypes: [...TASK_TYPES],
      domains: ["software", "business", "finance", "research", "operations", "general"],
      privacyClass: "restricted",
      supportsAutomation: true,
      canExecuteProgrammatically: true,
      humanInLoopRequired: false,
      notes:
        "Best for cheap/private first attempts when local quality is benchmarked as sufficient.",
      metadata: { presetId: "local-model", localFirst: true }
    }
  },
  {
    id: "enterprise-gateway",
    name: "Company AI gateway",
    badge: "Enterprise",
    description:
      "Use this when the employer provides a managed AI gateway, MCP server, admin usage export, or approved internal model service.",
    source: {
      id: "capacity:enterprise-gateway",
      name: "Company AI gateway",
      kind: "enterprise_gateway",
      integrationMode: "admin_usage_import",
      provider: "enterprise",
      planName: "Managed company AI",
      paidBy: "employer",
      monthlyCostUsd: 0,
      quotaUnit: "tasks",
      allowedTaskTypes: [...TASK_TYPES],
      domains: ["software", "business", "finance", "research", "operations", "general"],
      privacyClass: "confidential",
      supportsAutomation: true,
      canExecuteProgrammatically: true,
      humanInLoopRequired: false,
      notes:
        "Represents employer-paid approved capacity. Enterprise policy still controls what can be sent and executed.",
      metadata: { presetId: "enterprise-gateway", enterpriseFirst: true }
    }
  }
];

export class CapacityService {
  private readonly compiler = new TaskCompiler();
  private codexRefresh?: Promise<CapacityProviderMeasurement>;
  private googleAiRefresh?: Promise<CapacityProviderMeasurement>;
  private readonly latestMeasurements = new Map<
    SubscriptionReserveProvider,
    CapacityProviderMeasurement
  >();
  private reserveCacheMaxAgeMs = 0;
  private reserveMinSafeRemaining = 0.05;
  private onSubscriptionMeasurement?: (
    providerId: SubscriptionReserveProvider,
    measurement: CapacityProviderMeasurement
  ) => Promise<void> | void;

  constructor(
    private readonly telemetry: TelemetryStore,
    private readonly codexRateLimits?: CapacityRateLimitReader,
    private readonly codexExecutionReady?: () => boolean | Promise<boolean>,
    private readonly googleAiRateLimits?: CapacityRateLimitReader,
    private readonly antigravityExecutionReady?: () => boolean | Promise<boolean>,
    private readonly quotaPoolResolver: QuotaPoolResolver = defaultResolveQuotaPool,
    private readonly planProfileResolver: SubscriptionPlanProfileResolver = defaultSubscriptionPlanProfile
  ) {}

  setReserveCachePolicy(options: {
    maxAgeMs: number;
    minSafeRemaining?: number;
  }): void {
    this.reserveCacheMaxAgeMs = Math.max(
      0,
      Number.isFinite(options.maxAgeMs) ? Math.floor(options.maxAgeMs) : 0
    );
    if (
      options.minSafeRemaining !== undefined &&
      Number.isFinite(options.minSafeRemaining)
    ) {
      this.reserveMinSafeRemaining = Math.max(
        SUBSCRIPTION_RESERVE_FRACTION,
        Math.min(1, options.minSafeRemaining)
      );
    }
  }

  invalidateSubscriptionCache(providerId: SubscriptionReserveProvider): void {
    this.latestMeasurements.delete(providerId);
  }

  setOnSubscriptionMeasurement(
    listener:
      | ((
          providerId: SubscriptionReserveProvider,
          measurement: CapacityProviderMeasurement
        ) => Promise<void> | void)
      | undefined
  ): void {
    this.onSubscriptionMeasurement = listener;
  }

  hasSafeSubscriptionHeadroom(
    providerId: SubscriptionReserveProvider,
    minSafeRemaining = 0.05
  ): boolean {
    const integrationId =
      providerId === "codex"
        ? "codex_app_server_status"
        : "google_ai_plan_status";
    const measurement =
      this.latestMeasurements.get(providerId) ??
      this.telemetry
        .listCapacityProviderMeasurements(50)
        .find((item) => item.integrationId === integrationId);
    if (!measurement || measurement.status !== "connected") {
      return false;
    }
    const ageMs = Date.now() - Date.parse(measurement.observedAt);
    if (!Number.isFinite(ageMs) || ageMs < 0 || ageMs > 10 * 60_000) {
      return false;
    }
    if (measurement.pools?.length) {
      const activePools = measurement.pools.filter(
        (pool) =>
          Number.isFinite(pool.minRemainingPercent) &&
          pool.minRemainingPercent > SUBSCRIPTION_RESERVE_FRACTION
      );
      if (activePools.length === 0) {
        return false;
      }
      return activePools.every(
        (pool) => pool.minRemainingPercent > minSafeRemaining
      );
    }
    if (
      measurement.pace?.status === "exhausted" ||
      !measurement.windows.length
    ) {
      return false;
    }
    const windowMin = Math.min(
      ...measurement.windows.map((window) => window.remainingPercent)
    );
    return Number.isFinite(windowMin) && windowMin > minSafeRemaining;
  }

  /**
   * Reads the Google AI plan's 5-hour rolling and weekly quota windows, the
   * same way `refreshCodexUsage` reads Codex. The result feeds the shared 1%
   * reserve gate and automatic post-reset resume in RouterRuntime.
   */
  async refreshGoogleAiUsage(): Promise<CapacityProviderMeasurement> {
    if (!this.googleAiRateLimits) {
      return {
        id: randomUUID(),
        sourceId: "capacity:google-ai-pro",
        provider: "google",
        integrationId: "google_ai_plan_status",
        status: "unavailable",
        windows: [],
        observedAt: new Date().toISOString(),
        errorCode: "reader_not_configured",
        message: "Google AI plan status reading is not configured in this process."
      };
    }
    if (this.googleAiRefresh) return this.googleAiRefresh;
    this.googleAiRefresh = this.performGoogleAiRefresh().finally(() => {
      this.googleAiRefresh = undefined;
    });
    return this.googleAiRefresh;
  }

  private async performGoogleAiRefresh(): Promise<CapacityProviderMeasurement> {
    const existing = this.telemetry
      .listCapacitySources()
      .find(isGoogleAiSubscriptionSource);
    const previous = this.telemetry
      .listCapacityProviderMeasurements(50)
      .find(
        (item) =>
          item.integrationId === "google_ai_plan_status" &&
          item.status === "connected" &&
          item.windows.length > 0
      );
    const measurement = await this.googleAiRateLimits!.read(
      existing?.id ?? "capacity:google-ai-pro"
    );
    if (
      measurement.status !== "connected" &&
      measurement.errorCode === "timeout" &&
      previous
    ) {
      const ageMs = Date.now() - Date.parse(previous.observedAt);
      if (Number.isFinite(ageMs) && ageMs >= 0 && ageMs < 10 * 60_000) {
        return previous;
      }
    }
    const executionReady = this.antigravityExecutionReady
      ? await Promise.resolve(this.antigravityExecutionReady()).catch(() => false)
      : Boolean(
          existing?.supportsAutomation && existing?.canExecuteProgrammatically
        );
    let source = existing;
    if (measurement.status === "connected") {
      const preset = CAPACITY_PRESETS.find((item) => item.id === "google-ai-pro")!;
      const profile = this.planProfileResolver(measurement.planType);
      source = await this.upsertSource({
        ...preset.source,
        id: existing?.id ?? "capacity:google-ai-pro",
        name: existing?.name ?? `${profile.displayName} (Antigravity)`,
        integrationMode: "extension_bridge",
        provider: "google",
        planName: profile.displayName,
        paidBy: existing?.paidBy ?? "user",
        monthlyCostUsd: existing?.monthlyCostUsd ?? profile.monthlyCostUsd,
        allowedTaskTypes: [
          ...new Set([
            ...(existing?.allowedTaskTypes ?? []),
            ...COMMON_WORK_TASKS,
            ...SOFTWARE_TASKS
          ])
        ],
        domains: [
          ...new Set([
            ...(existing?.domains ?? []),
            "general" as const,
            "business" as const,
            "finance" as const,
            "research" as const,
            "operations" as const,
            "software" as const
          ])
        ],
        supportsAutomation: executionReady,
        canExecuteProgrammatically: executionReady,
        humanInLoopRequired: existing?.humanInLoopRequired ?? true,
        enabled: true,
        notes: executionReady
          ? "Orchize reads Google AI plan 5-hour and weekly quota windows and can execute eligible work through the signed-in Antigravity CLI. Orchize approvals govern every write or sensitive action."
          : "Orchize can read Google AI plan quota pacing, but Antigravity CLI execution is not signed in yet.",
        metadata: {
          ...(existing?.metadata ?? {}),
          capacityPresetId: "google-ai-pro",
          subscriptionFirst: true,
          integrationId: "google_ai_plan_status",
          usageMeasurement: "automatic",
          executionProvider: "antigravity",
          executionSurface: "agy_print_json",
          executionReady,
          writeAuthority: "orchize_tool_broker",
          planProMultiplier: profile.proMultiplier,
          hasFiveHourRefresh: profile.hasFiveHourRefresh,
          hasWeeklyCeiling: profile.hasWeeklyCeiling
        }
      });
    }
    const persisted = {
      ...measurement,
      sourceId: source?.id ?? measurement.sourceId
    };
    this.latestMeasurements.set("antigravity", persisted);
    await this.telemetry.saveCapacityProviderMeasurement(persisted);
    await Promise.resolve(
      this.onSubscriptionMeasurement?.("antigravity", persisted)
    ).catch(() => undefined);
    return persisted;
  }

  async refreshCodexUsage(): Promise<CapacityProviderMeasurement> {
    if (!this.codexRateLimits) {
      return {
        id: randomUUID(),
        sourceId: "capacity:chatgpt-plus",
        provider: "openai",
        integrationId: "codex_app_server_status",
        status: "unavailable",
        windows: [],
        observedAt: new Date().toISOString(),
        errorCode: "reader_not_configured",
        message: "Codex status reading is not configured in this process."
      };
    }
    if (this.codexRefresh) return this.codexRefresh;
    this.codexRefresh = this.performCodexRefresh().finally(() => {
      this.codexRefresh = undefined;
    });
    return this.codexRefresh;
  }

  private async performCodexRefresh(): Promise<CapacityProviderMeasurement> {
    const existing = this.telemetry
      .listCapacitySources()
      .find(isCodexSubscriptionSource);
    const measurement = await this.codexRateLimits!.read(
      existing?.id ?? "capacity:chatgpt-plus"
    );
    const executionReady = this.codexExecutionReady
      ? await Promise.resolve(this.codexExecutionReady()).catch(() => false)
      : Boolean(
          existing?.supportsAutomation && existing?.canExecuteProgrammatically
        );
    let source = existing;
    if (measurement.status === "connected") {
      const preset = CAPACITY_PRESETS.find((item) => item.id === "chatgpt-plus")!;
      source = await this.upsertSource({
        ...preset.source,
        id: existing?.id ?? "capacity:chatgpt-plus",
        name:
          existing?.name ??
          `Codex (${humanPlanName(measurement.planType)})`,
        integrationMode: "extension_bridge",
        provider: "openai",
        planName: `Codex ${humanPlanName(measurement.planType)}`,
        paidBy: existing?.paidBy ?? "user",
        monthlyCostUsd:
          existing?.monthlyCostUsd ?? preset.source.monthlyCostUsd,
        allowedTaskTypes: [
          ...new Set([
            ...(existing?.allowedTaskTypes ?? []),
            ...COMMON_WORK_TASKS,
            ...SOFTWARE_TASKS
          ])
        ],
        domains: [
          ...new Set([
            ...(existing?.domains ?? []),
            "general" as const,
            "business" as const,
            "finance" as const,
            "research" as const,
            "operations" as const,
            "software" as const
          ])
        ],
        supportsAutomation: executionReady,
        canExecuteProgrammatically: executionReady,
        humanInLoopRequired: existing?.humanInLoopRequired ?? true,
        enabled: true,
        notes: executionReady
          ? "Orchize reads official local Codex rate limits and can execute eligible work through the signed-in official Codex CLI. Codex remains read-only; Orchize approvals govern every write or sensitive action."
          : "Orchize can read official local Codex rate-limit pacing, but CLI execution is not signed in yet. Connect Codex from the controller to enable the supported read-only execution bridge.",
        metadata: {
          ...(existing?.metadata ?? {}),
          capacityPresetId: "chatgpt-plus",
          subscriptionFirst: true,
          integrationId: "codex_app_server_status",
          usageMeasurement: "automatic",
          executionProvider: "codex",
          executionSurface: "codex_exec",
          executionReady,
          writeAuthority: "orchize_tool_broker",
          apiEquivalentPricing: {
            comparatorModel: "gpt-5.3-codex",
            inputPerMillionUsd: 1.75,
            cachedInputPerMillionUsd: 0.175,
            outputPerMillionUsd: 14,
            observedAt: "2026-09-04",
            source:
              "https://developers.openai.com/api/docs/models/gpt-5.3-codex"
          }
        }
      });
    }
    const persisted = {
      ...measurement,
      sourceId: source?.id ?? measurement.sourceId
    };
    this.latestMeasurements.set("codex", persisted);
    await this.telemetry.saveCapacityProviderMeasurement(persisted);
    await Promise.resolve(
      this.onSubscriptionMeasurement?.("codex", persisted)
    ).catch(() => undefined);
    return persisted;
  }

  private cachedReserveMeasurement(
    providerId: SubscriptionReserveProvider,
    modelId?: string
  ): { measurement: CapacityProviderMeasurement; ageMs: number } | undefined {
    if (this.reserveCacheMaxAgeMs <= 0) return undefined;
    const cached = this.latestMeasurements.get(providerId);
    if (!cached || cached.status !== "connected") {
      return undefined;
    }
    const nowMs = Date.now();
    const ageMs = nowMs - Date.parse(cached.observedAt);
    if (!Number.isFinite(ageMs) || ageMs < 0 || ageMs > this.reserveCacheMaxAgeMs) {
      return undefined;
    }
    const hasSafeWindows = (
      windows: CapacityProviderMeasurement["windows"]
    ): boolean =>
      windows.length > 0 &&
      windows.every((window) => {
        const windowAge = nowMs - Date.parse(window.observedAt);
        const resetOk =
          window.resetsAt === undefined ||
          (Number.isFinite(Date.parse(window.resetsAt)) &&
            Date.parse(window.resetsAt) > nowMs);
        return (
          Number.isFinite(window.remainingPercent) &&
          window.remainingPercent > this.reserveMinSafeRemaining &&
          Number.isFinite(windowAge) &&
          windowAge >= 0 &&
          windowAge <= this.reserveCacheMaxAgeMs &&
          resetOk
        );
      });

    if (providerId === "antigravity" && cached.pools?.length) {
      if (modelId && modelId !== "antigravity-subscription-auto") {
        const poolId = this.quotaPoolResolver(
          modelId,
          undefined,
          cached.pools
        );
        const pool = cached.pools.find((candidate) => candidate.id === poolId);
        if (pool?.windows.length) {
          return hasSafeWindows(pool.windows)
            ? { measurement: cached, ageMs }
            : undefined;
        }
      }
      const populatedPools = cached.pools.filter(
        (pool) => pool.windows.length > 0
      );
      if (populatedPools.length > 0) {
        const activePools = populatedPools.filter(
          (pool) =>
            Number.isFinite(pool.minRemainingPercent) &&
            pool.minRemainingPercent > SUBSCRIPTION_RESERVE_FRACTION
        );
        return activePools.length > 0 &&
          activePools.every((pool) => hasSafeWindows(pool.windows))
          ? { measurement: cached, ageMs }
          : undefined;
      }
    }

    if (cached.pace?.status === "exhausted") {
      return undefined;
    }
    return hasSafeWindows(cached.windows)
      ? { measurement: cached, ageMs }
      : undefined;
  }

  async assertSubscriptionReserve(
    providerId: string,
    modelId?: string,
    options?: { forceLive?: boolean }
  ): Promise<void> {
    if (providerId !== "codex" && providerId !== "antigravity") return;
    const cachedHit = !options?.forceLive
      ? this.cachedReserveMeasurement(providerId, modelId)
      : undefined;
    if (
      cachedHit &&
      cachedHit.ageMs > Math.floor(this.reserveCacheMaxAgeMs / 2)
    ) {
      void (providerId === "codex"
        ? this.refreshCodexUsage()
        : this.refreshGoogleAiUsage()
      ).catch(() => undefined);
    }
    const measurement = cachedHit
      ? cachedHit.measurement
      : providerId === "codex"
        ? await this.refreshCodexUsage()
        : await this.refreshGoogleAiUsage();
    if (providerId === "antigravity" && measurement.pools?.length) {
      if (modelId && modelId !== "antigravity-subscription-auto") {
        const poolId = this.quotaPoolResolver(
          modelId,
          undefined,
          measurement.pools
        );
        const pool = measurement.pools.find((candidate) => candidate.id === poolId);
        if (pool?.windows.length) {
          const poolReserve = subscriptionReserveDecision({
            ...measurement,
            windows: pool.windows
          });
          if (poolReserve.state === "held") {
            throw new SubscriptionReserveError(poolReserve.hold);
          }
          return;
        }
      }
      const poolDecisions = measurement.pools
        .filter((pool) => pool.windows.length > 0)
        .map((pool) =>
          subscriptionReserveDecision({
            ...measurement,
            windows: pool.windows
          })
        );
      if (poolDecisions.some((decision) => decision.state === "available")) {
        return;
      }
      const firstHeld = poolDecisions.find(
        (decision): decision is { state: "held"; hold: ReturnType<typeof subscriptionReserveDecision> extends { state: "held"; hold: infer H } ? H : never } =>
          decision.state === "held"
      );
      if (firstHeld) {
        throw new SubscriptionReserveError(firstHeld.hold);
      }
    }
    const reserve = subscriptionReserveDecision(measurement);
    if (reserve.state === "held") {
      throw new SubscriptionReserveError(reserve.hold);
    }
  }

  presets(): CapacityPreset[] {
    return CAPACITY_PRESETS.map(clonePreset);
  }

  async applyPreset(id: string): Promise<CapacitySource> {
    const preset = CAPACITY_PRESETS.find((item) => item.id === id);
    if (!preset) {
      throw new Error(`Unknown capacity preset: ${id}`);
    }
    const source = preset.source;
    return this.upsertSource({
      ...source,
      metadata: {
        ...(source.metadata ?? {}),
        capacityPresetId: preset.id,
        createdBy: "capacity_preset"
      }
    });
  }

  async upsertSource(input: Partial<CapacitySource>): Promise<CapacitySource> {
    const now = new Date().toISOString();
    const existing =
      typeof input.id === "string" && input.id.trim()
        ? this.telemetry.getCapacitySource(input.id.trim())
        : undefined;
    const source: CapacitySource = {
      id: existing?.id ?? input.id?.trim() ?? randomUUID(),
      name:
        stringOrUndefined(input.name) ??
        existing?.name ??
        defaultSourceName(input.kind, input.provider),
      kind: validSourceKind(input.kind) ?? existing?.kind ?? "subscription_seat",
      integrationMode:
        validIntegrationMode(input.integrationMode) ??
        existing?.integrationMode ??
        "manual_import",
      provider: stringOrUndefined(input.provider) ?? existing?.provider,
      planName: stringOrUndefined(input.planName) ?? existing?.planName,
      seatOwner: stringOrUndefined(input.seatOwner) ?? existing?.seatOwner,
      paidBy:
        input.paidBy === "user" ||
        input.paidBy === "employer" ||
        input.paidBy === "team" ||
        input.paidBy === "unknown"
          ? input.paidBy
          : existing?.paidBy ?? "unknown",
      monthlyCostUsd: Math.max(
        0,
        Number(input.monthlyCostUsd ?? existing?.monthlyCostUsd ?? 0)
      ),
      monthlyQuota:
        input.monthlyQuota === undefined && existing?.monthlyQuota !== undefined
          ? existing.monthlyQuota
          : finitePositive(input.monthlyQuota),
      quotaUnit:
        validQuotaUnit(input.quotaUnit) ?? existing?.quotaUnit ?? "tasks",
      resetDayOfMonth:
        input.resetDayOfMonth === undefined &&
        existing?.resetDayOfMonth !== undefined
          ? existing.resetDayOfMonth
          : validResetDay(input.resetDayOfMonth),
      allowedTaskTypes:
        validTaskTypes(input.allowedTaskTypes) ??
        existing?.allowedTaskTypes ??
        [...TASK_TYPES],
      domains: validDomains(input.domains) ?? existing?.domains ?? ["general"],
      privacyClass:
        input.privacyClass === "public" ||
        input.privacyClass === "workspace" ||
        input.privacyClass === "confidential" ||
        input.privacyClass === "restricted"
          ? input.privacyClass
          : existing?.privacyClass ?? "workspace",
      supportsAutomation: Boolean(
        input.supportsAutomation ?? existing?.supportsAutomation ?? false
      ),
      canExecuteProgrammatically: Boolean(
        input.canExecuteProgrammatically ??
          existing?.canExecuteProgrammatically ??
          input.integrationMode === "direct_api"
      ),
      humanInLoopRequired: Boolean(
        input.humanInLoopRequired ??
          existing?.humanInLoopRequired ??
          (input.integrationMode === "assisted_saas" ||
            input.integrationMode === "manual_import")
      ),
      enabled: Boolean(input.enabled ?? existing?.enabled ?? true),
      notes: stringOrUndefined(input.notes) ?? existing?.notes,
      metadata:
        input.metadata && typeof input.metadata === "object"
          ? input.metadata
          : existing?.metadata,
      createdAt: existing?.createdAt ?? validTimestamp(input.createdAt) ?? now,
      updatedAt: now
    };
    await this.telemetry.saveCapacitySource(source);
    return source;
  }

  listSources(): CapacitySource[] {
    return this.telemetry.listCapacitySources();
  }

  async deleteSource(id: string): Promise<void> {
    await this.telemetry.deleteCapacitySource(id);
  }

  async importUsage(
    records: CapacityUsageImportRecord[]
  ): Promise<{ imported: number }> {
    let imported = 0;
    for (const record of records) {
      const source = this.telemetry.getCapacitySource(record.sourceId);
      if (!source) {
        throw new Error(`Capacity source not found: ${record.sourceId}`);
      }
      const compiled = record.prompt
        ? this.compiler.compile(record.prompt, {
            requireConfirmationAboveAmbiguity: 1.1
          })
        : undefined;
      const unitsUsed = Math.max(0, Number(record.unitsUsed ?? 1));
      const quotaUnit = validQuotaUnit(record.quotaUnit) ?? source.quotaUnit;
      const equivalentCostUsd =
        record.equivalentCostUsd === undefined
          ? amortizedCost(source, unitsUsed)
          : Math.max(0, Number(record.equivalentCostUsd));
      const observation: CapacityUsageObservation = {
        id: record.id ?? randomUUID(),
        sourceId: source.id,
        sourceName: source.name,
        sourceKind: source.kind,
        taskType:
          validTaskType(record.taskType) ??
          compiled?.taskType ??
          source.allowedTaskTypes[0] ??
          "planning",
        domain:
          validDomain(record.domain) ??
          compiled?.domain ??
          source.domains[0] ??
          "general",
        unitsUsed,
        quotaUnit,
        equivalentCostUsd,
        directApiCostUsd:
          record.directApiCostUsd === undefined
            ? undefined
            : Math.max(0, Number(record.directApiCostUsd)),
        outcome: validOutcome(record.outcome) ?? "completed",
        userValueScore:
          record.userValueScore === undefined
            ? undefined
            : clamp(Number(record.userValueScore), 0, 1),
        timestamp: record.timestamp ?? new Date().toISOString(),
        metadata: record.metadata
      };
      await this.telemetry.saveCapacityUsageObservation(observation);
      imported++;
    }
    return { imported };
  }

  async recordRuntimeOutcome(
    input: RuntimeCapacityOutcome
  ): Promise<CapacityUsageObservation | undefined> {
    const sources = this.telemetry.listCapacitySources();
    const source =
      (input.sourceId
        ? sources.find((candidate) => candidate.id === input.sourceId)
        : undefined) ??
      sources.find(
        (candidate) =>
          candidate.enabled &&
          String(
            candidate.metadata?.executionProvider ?? candidate.provider ?? ""
          ) === input.provider
      );
    if (!source || !source.enabled) return undefined;
    const executionProvider = String(
      source.metadata?.executionProvider ?? source.provider ?? ""
    );
    if (executionProvider !== input.provider) return undefined;

    const directApiCostUsd = apiEquivalentCost(source, input);
    const observation: CapacityUsageObservation = {
      id: `runtime:${input.runId}:${source.id}`,
      sourceId: source.id,
      sourceName: source.name,
      sourceKind: source.kind,
      taskType: input.taskType,
      domain: input.domain,
      unitsUsed: 1,
      quotaUnit: "tasks",
      equivalentCostUsd: 0,
      directApiCostUsd,
      outcome: input.outcome,
      userValueScore:
        input.outcome === "accepted"
          ? 1
          : input.outcome === "completed"
            ? 0.75
            : input.outcome === "rejected"
              ? 0
              : undefined,
      timestamp: new Date().toISOString(),
      metadata: {
        source: "runtime_execution",
        runId: input.runId,
        provider: input.provider,
        modelIds: input.modelIds,
        inputTokens: input.inputTokens,
        cachedInputTokens: input.cachedInputTokens,
        outputTokens: input.outputTokens,
        verificationPassed: input.verificationPassed,
        apiEquivalentPricing: source.metadata?.apiEquivalentPricing
      }
    };
    await this.telemetry.saveCapacityUsageObservation(observation);
    return observation;
  }

  async recordHandoffOutcome(
    input: CapacityHandoffOutcomeRequest
  ): Promise<CapacityHandoffOutcomeResponse> {
    const source = this.telemetry.getCapacitySource(input.sourceId);
    if (!source) {
      throw new Error(`Capacity source not found: ${input.sourceId}`);
    }
    const compiled = input.prompt
      ? this.compiler.compile(input.prompt, {
          requireConfirmationAboveAmbiguity: 1.1
        })
      : undefined;
    const unitsUsed = Math.max(0, Number(input.unitsUsed ?? 1));
    const quotaUnit = validQuotaUnit(input.quotaUnit) ?? source.quotaUnit;
    const equivalentCostUsd =
      input.equivalentCostUsd === undefined
        ? amortizedCost(source, unitsUsed)
        : Math.max(0, Number(input.equivalentCostUsd));
    const now = new Date().toISOString();
    const observation: CapacityUsageObservation = {
      id: randomUUID(),
      sourceId: source.id,
      sourceName: source.name,
      sourceKind: source.kind,
      taskType:
        validTaskType(input.taskType) ??
        compiled?.taskType ??
        source.allowedTaskTypes[0] ??
        "planning",
      domain:
        validDomain(input.domain) ??
        compiled?.domain ??
        source.domains[0] ??
        "general",
      unitsUsed,
      quotaUnit,
      equivalentCostUsd,
      directApiCostUsd:
        input.directApiCostUsd === undefined
          ? undefined
          : Math.max(0, Number(input.directApiCostUsd)),
      outcome: validOutcome(input.outcome) ?? "completed",
      userValueScore:
        input.userValueScore === undefined
          ? undefined
          : clamp(Number(input.userValueScore), 0, 1),
      timestamp: now,
      metadata: {
        ...(input.metadata ?? {}),
        source: "capacity_handoff",
        packageId: input.packageId,
        notes: stringOrUndefined(input.notes),
        prompt: stringOrUndefined(input.prompt)
      }
    };
    await this.telemetry.saveCapacityUsageObservation(observation);
    return {
      observation,
      capacity: this.snapshot()
    };
  }

  recentUsage(limit = 100): CapacityUsageObservation[] {
    return this.telemetry.listCapacityUsageObservations(limit);
  }

  snapshot(): CapacitySnapshot {
    const sources = this.telemetry.listCapacitySources();
    const usage = this.telemetry.listCapacityUsageObservations(10_000);
    const gateway = this.telemetry.listGatewayObservations(10_000);
    const providerMeasurementHistory =
      this.telemetry.listCapacityProviderMeasurements(500);
    const providerMeasurements = latestProviderMeasurements(
      providerMeasurementHistory
    );
    const recentUsage = usage.slice(0, 25);
    const monthlyUsage = usage.filter((item) =>
      withinLastDays(item.timestamp, CAPACITY_LOOKBACK_DAYS)
    );
    const monthlyGateway = gateway.filter(
      (item) =>
        isExecutableGatewayObservation(item) &&
        withinLastDays(item.timestamp, CAPACITY_LOOKBACK_DAYS)
    );
    const monthlyRoutePreviews = gateway.filter(
      (item) =>
        isPreSpendGatewayObservation(item) &&
        withinLastDays(item.timestamp, CAPACITY_LOOKBACK_DAYS)
    );
    const enabledSources = sources.filter((source) => source.enabled);
    const sourceUsage = usageBySource(monthlyUsage);
    const utilization = buildUtilization(
      enabledSources,
      sourceUsage,
      monthlyGateway,
      providerMeasurementHistory
    );
    const underusedMonthlyCommitmentUsd = sum(
      utilization.map((item) => item.underusedCommitmentUsd)
    );
    const gatewaySpendUsd = sum(
      monthlyGateway.map((item) => Math.max(0, item.totalCostUsd))
    );
    const gatewayApiDisplacementUsd = sum(
      monthlyGateway.map((item) =>
        matchingCapacitySources(enabledSources, item).length
          ? Math.max(0, item.totalCostUsd)
          : 0
      )
    );
    const runtimeApiDisplacementUsd = sum(
      monthlyUsage.map((item) => Math.max(0, item.directApiCostUsd ?? 0))
    );
    const estimatedApiDisplacementUsd =
      gatewayApiDisplacementUsd + runtimeApiDisplacementUsd;
    const apiOnlyCandidateSavingsUsd = sum(
      utilization
        .filter((item) => item.disposition === "api_only_candidate")
        .map((item) =>
          Math.max(0, item.monthlyCostUsd - item.observedDirectApiCostUsd)
        )
    );
    const duplicateSavingsUsd = duplicateSourceSavings(enabledSources);
    const coverageByTaskType = [...TASK_TYPES]
      .map((taskType) => ({
        taskType,
        sourceCount: enabledSources.filter((source) =>
          sourceCoversTask(source, taskType, "general")
        ).length,
        observedUses: monthlyUsage.filter((item) => item.taskType === taskType)
          .length
      }))
      .filter((item) => item.sourceCount > 0 || item.observedUses > 0);
    const metrics = {
      totalSources: sources.length,
      enabledSources: enabledSources.length,
      totalMonthlyCommittedUsd: roundMoney(
        sum(enabledSources.map((source) => source.monthlyCostUsd))
      ),
      measuredMonthlyUsageUnits: roundNumber(
        sum(monthlyUsage.map((item) => item.unitsUsed))
      ),
      underusedMonthlyCommitmentUsd: roundMoney(underusedMonthlyCommitmentUsd),
      gatewaySpendUsd: roundMoney(gatewaySpendUsd),
      estimatedApiDisplacementUsd: roundMoney(estimatedApiDisplacementUsd),
      estimatedMonthlySavingsUsd: roundMoney(
        estimatedApiDisplacementUsd +
          apiOnlyCandidateSavingsUsd +
          duplicateSavingsUsd
      ),
      adoptionScore: adoptionScore(enabledSources, sourceUsage, utilization),
      coverageByTaskType
    };
    const optimizationPolicy = buildOptimizationPolicy(
      enabledSources,
      utilization,
      monthlyGateway
    );
    const recommendations = buildRecommendations(
      enabledSources,
      sourceUsage,
      monthlyGateway,
      utilization
    );
    const learning = buildLearningSnapshot({
      sources: enabledSources,
      usage: monthlyUsage,
      routePreviews: monthlyRoutePreviews,
      executedGateway: monthlyGateway,
      utilization,
      policy: optimizationPolicy
    });
    const autopilot = buildGlobalAutopilotDecision({
      policy: optimizationPolicy,
      learning,
      utilization,
      metrics
    });
    return {
      product: orchizeProductIdentity(sources),
      presets: this.presets(),
      sources,
      recentUsage,
      providerMeasurements,
      utilization,
      optimizationPolicy,
      recommendations,
      metrics,
      learning,
      autopilot,
      proof: proofStatements(
        metrics,
        sources,
        monthlyUsage,
        monthlyGateway,
        optimizationPolicy
      ),
      updatedAt: new Date().toISOString()
    };
  }

  recommendations(): CapacityRecommendation[] {
    return this.snapshot().recommendations;
  }

  routeAdvice(
    taskSpec: TaskSpec,
    effortEstimate: EffortEstimate,
    routePlan: RoutePlan
  ): CapacityRouteAdvice {
    return buildRouteAdvice(
      this.snapshot(),
      taskSpec,
      effortEstimate,
      routePlan
    );
  }
}

export function buildRouteAdvice(
  snapshot: CapacitySnapshot,
  taskSpec: TaskSpec,
  effortEstimate: EffortEstimate,
  routePlan: RoutePlan
): CapacityRouteAdvice {
  const policy = snapshot.optimizationPolicy;
  const sourceById = new Map(snapshot.sources.map((source) => [source.id, source]));
  const coveredUtilization = snapshot.utilization.filter((item) => {
    const source = sourceById.get(item.sourceId);
    return source
      ? sourceCoversTask(source, taskSpec.taskType, taskSpec.domain)
      : false;
  });
  const sourceDetails = coveredUtilization
    .map((item) => {
      const source = sourceById.get(item.sourceId);
      return source ? routeSourceDetail(source, item) : undefined;
    })
    .filter(
      (item): item is CapacityRouteSourceDetail => Boolean(item)
    );
  const existingCapacity = coveredUtilization.filter(
    (item) =>
      item.disposition === "prefer_existing_capacity" &&
      capacityHasUsageLeft(item)
  );
  const exhaustedCapacity = coveredUtilization.filter(
    (item) =>
      item.disposition === "prefer_existing_capacity" &&
      !capacityHasUsageLeft(item)
  );
  const apiOnlyCandidates = coveredUtilization.filter(
    (item) => item.disposition === "api_only_candidate" && isPaidNonApiCapacity(item)
  );
  const apiOnlyActive = coveredUtilization.filter(
    (item) => item.disposition === "api_only" && isPaidNonApiCapacity(item)
  );
  const coveredPaidCapacity = coveredUtilization.filter(isPaidNonApiCapacity);
  const meaningfulTask = Boolean(
    effortEstimate.subscriptionCapacityRecommended &&
      effortEstimate.meaningfulness !== "low"
  );
  const taskEligibleExistingCapacity = existingCapacity
    .filter((item) =>
      capacityFitsTaskPace(item, effortEstimate.meaningfulness)
    )
    .sort((a, b) => {
      const aOverusing = a.pace?.status === "overusing" ? 1 : 0;
      const bOverusing = b.pace?.status === "overusing" ? 1 : 0;
      if (aOverusing !== bOverusing) return aOverusing - bOverusing;

      const aLeft = a.usageLeftPercent ?? 0.5;
      const bLeft = b.usageLeftPercent ?? 0.5;
      if (Math.abs(bLeft - aLeft) >= 0.05) {
        return bLeft - aLeft;
      }

      const confidenceRank = (c: CapacitySourceUtilization) =>
        c.usageConfidence === "known" ? 2 : c.usageConfidence === "estimated" ? 1 : 0;
      return confidenceRank(b) - confidenceRank(a);
    });
  const paceConstrainedCapacity = existingCapacity.filter(
    (item) => !taskEligibleExistingCapacity.includes(item)
  );
  const existingSources = taskEligibleExistingCapacity
    .map((item) => sourceById.get(item.sourceId))
    .filter((source): source is CapacitySource => Boolean(source));
  const routeCanExecuteProgrammatically = existingSources.some(
    (source) => source.supportsAutomation && source.canExecuteProgrammatically
  );
  const humanInLoopRequired =
    existingSources.length > 0 &&
    (!routeCanExecuteProgrammatically ||
      existingSources.some((source) => source.humanInLoopRequired));
  const estimatedApiCostUsd = roundMoney(routePlan.expectedCostUsd);
  const estimatedExistingCapacityMarginalCostUsd = roundMoney(
    taskEligibleExistingCapacity.length
      ? Math.min(...taskEligibleExistingCapacity.map(marginalCapacityCost))
      : 0
  );
  const awareness = (
    recommendation: CapacitySubscriptionRecommendation,
    primary: CapacitySourceUtilization | undefined,
    rationale: string
  ): CapacitySubscriptionAwareness =>
    subscriptionAwareness({
      recommendation,
      primary,
      fallbackSource: coveredPaidCapacity[0],
      policy,
      rationale
    });
  const base = {
    id: randomUUID(),
    taskType: taskSpec.taskType,
    domain: taskSpec.domain,
    meaningfulTask,
    policyMode: policy.mode,
    recommendedDefault: policy.recommendedDefault,
    sourceDetails,
    estimatedApiCostUsd,
    estimatedExistingCapacityMarginalCostUsd,
    createdAt: new Date().toISOString()
  };
  const finalize = (
    advice: Omit<CapacityRouteAdvice, "autopilot">
  ): CapacityRouteAdvice => ({
    ...advice,
    autopilot: buildTaskAutopilotDecision(
      advice,
      taskSpec,
      effortEstimate,
      routePlan
    )
  });
  const selectedRouteProviders = new Set(
    routePlan.models.map((model) => model.provider)
  );
  if (routePlan.cashCostBasis === "subscription_included" && selectedRouteProviders.size > 0) {
    const providerMatches = (item: CapacitySourceUtilization) => {
      const provider = sourceById.get(item.sourceId)?.metadata?.executionProvider;
      return typeof provider === "string" && selectedRouteProviders.has(provider);
    };
    const matchedInCovered = coveredUtilization.filter(providerMatches);
    const selectedCapacity = matchedInCovered.length > 0
      ? matchedInCovered
      : snapshot.utilization.filter(providerMatches);
    const selectedIds = new Set(selectedCapacity.map(item => item.sourceId));
    const selectedDetails = sourceDetails.filter(detail => selectedIds.has(detail.sourceId));
    const matchedProviders = new Set(selectedCapacity.map(item => sourceById.get(item.sourceId)?.metadata?.executionProvider));
    const completeMatch = selectedCapacity.length === selectedRouteProviders.size && matchedProviders.size === selectedRouteProviders.size;
    const available = completeMatch && selectedCapacity.every(item => {
      const source = sourceById.get(item.sourceId);
      const measurement = snapshot.providerMeasurements?.find(observation => observation.sourceId === item.sourceId);
      return source?.supportsAutomation && source.canExecuteProgrammatically && measurement &&
        subscriptionReserveDecision(measurement).state === "available";
    });
    const names = selectedCapacity.map(item => item.sourceName);
    const label = [...selectedRouteProviders].join(", ");
    const status = available
      ? selectedCapacity.map(remainingSummary).filter(Boolean).join(". ")
      : "Check the selected subscription's readiness and capacity before dispatch.";
    const rationale = `The selected ${label} route uses subscription allowance with $0 additional API charges. ${status}`;
    return finalize({
      ...base,
      decision: available ? "existing_capacity_first" : "measure_more",
      sourceIds: [...selectedIds],
      sourceNames: names,
      sourceDetails: [
        ...selectedDetails,
        ...sourceDetails.filter((detail) => !selectedIds.has(detail.sourceId))
      ],
      subscriptionAwareness: subscriptionAwareness({
        recommendation: available ? "use_selected_subscription" : "measure_more",
        primary: selectedCapacity[0], fallbackSource: undefined, policy, rationale
      }),
      estimatedExistingCapacityMarginalCostUsd: 0,
      routeCanExecuteProgrammatically: available,
      humanInLoopRequired: Boolean(routePlan.requiresApproval || selectedDetails.some(source => source.humanInLoopRequired)),
      confidence: effortEstimate.confidence,
      title: `Selected ${label} subscription route`,
      rationale,
      recommendedAction: available
        ? `Use ${names.join(", ")} within the task's approval and allowance limits.`
        : "Refresh the selected subscription's capacity and connection before running."
    });
  }
  const selectedPaceConstrainedCapacity = paceConstrainedCapacity.filter(
    (item) => {
      const source = sourceById.get(item.sourceId);
      const executionProvider = String(
        source?.metadata?.executionProvider ?? ""
      );
      return Boolean(
        executionProvider && selectedRouteProviders.has(executionProvider)
      );
    }
  );

  if (!meaningfulTask) {
    const rationaleText =
      "The effort estimator classified this as low-value or trivial, so Orchize avoids burning paid subscription capacity.";
    return finalize({
      ...base,
      decision: "api_route",
      sourceIds: [],
      sourceNames: [],
      sourceDetails,
      subscriptionAwareness: awareness(
        "use_api_because_low_value",
        coveredPaidCapacity[0],
        rationaleText
      ),
      routeCanExecuteProgrammatically: true,
      humanInLoopRequired: false,
      confidence: Math.max(0.5, effortEstimate.confidence),
      title: "Use API route for low-meaningfulness task",
      rationale: rationaleText,
      recommendedAction:
        "Use the cheapest verified API/local route and keep subscription capacity for meaningful work."
    });
  }

  if (
    meaningfulTask &&
    selectedPaceConstrainedCapacity.length > 0 &&
    taskEligibleExistingCapacity.length === 0
  ) {
    const primary = selectedPaceConstrainedCapacity[0]!;
    const source = sourceById.get(primary.sourceId);
    const left = Math.round((primary.usageLeftPercent ?? 0) * 100);
    const rationaleText = `${primary.sourceName} is ahead of its measured pace with ${left}% left, so Orchize assigned it a scarcity opportunity cost before route selection. It still won the constrained route—normally because no verified alternative met quality, budget, privacy, and execution requirements—so reporting this as an API fallback would be false.`;
    return finalize({
      ...base,
      estimatedExistingCapacityMarginalCostUsd: marginalCapacityCost(primary),
      decision: "existing_capacity_first",
      sourceIds: selectedPaceConstrainedCapacity.map((item) => item.sourceId),
      sourceNames: selectedPaceConstrainedCapacity.map((item) => item.sourceName),
      subscriptionAwareness: awareness(
        "use_existing_capacity_for_meaningful_task",
        primary,
        rationaleText
      ),
      routeCanExecuteProgrammatically: Boolean(
        source?.supportsAutomation && source.canExecuteProgrammatically
      ),
      humanInLoopRequired: source?.humanInLoopRequired ?? true,
      confidence: Math.max(0.7, effortEstimate.confidence * 0.85),
      title: "Use Codex after scarcity-aware comparison",
      rationale: rationaleText,
      recommendedAction:
        "Run the selected read-only Codex integration, verify the result, and fall back if execution or verification fails."
    });
  }

  if (
    meaningfulTask &&
    paceConstrainedCapacity.length > 0 &&
    taskEligibleExistingCapacity.length === 0
  ) {
    const primary = paceConstrainedCapacity[0]!;
    const pace = primary.pace;
    const left = Math.round((primary.usageLeftPercent ?? 0) * 100);
    const rationaleText = `${primary.sourceName} has ${left}% of its measured window left, but consumption is ahead of the time elapsed${pace?.hoursUntilReset === undefined ? "" : ` with ${Math.round(pace.hoursUntilReset)} hours until reset`}. This ${effortEstimate.meaningfulness}-meaningfulness task should use the cheapest verified API/local route so the paid seat remains available for high-value work.`;
    return finalize({
      ...base,
      decision: "api_route",
      sourceIds: paceConstrainedCapacity.map((item) => item.sourceId),
      sourceNames: paceConstrainedCapacity.map((item) => item.sourceName),
      subscriptionAwareness: awareness(
        "use_api_to_preserve_capacity",
        primary,
        rationaleText
      ),
      routeCanExecuteProgrammatically: true,
      humanInLoopRequired: false,
      confidence: Math.max(0.7, effortEstimate.confidence * 0.85),
      title: "Preserve Codex capacity for higher-value work",
      rationale: rationaleText,
      recommendedAction:
        "Use the cheapest benchmark-qualified API or local route now. Reconsider Codex for high or critical work, or when the measured window is close to reset."
    });
  }

  if (
    (policy.meaningfulTaskDefault === "existing_capacity_first" ||
      effortEstimate.meaningfulness === "high" ||
      effortEstimate.meaningfulness === "critical") &&
    taskEligibleExistingCapacity.length > 0
  ) {
    const names = taskEligibleExistingCapacity.map((item) => item.sourceName);
    const capacitySummary = taskEligibleExistingCapacity
      .map(remainingSummary)
      .filter(Boolean)
      .join("; ");
    const usageConfidence = routeUsageConfidence(taskEligibleExistingCapacity);
    const primaryExistingCapacity =
      taskEligibleExistingCapacity.find(isPaidNonApiCapacity) ??
      taskEligibleExistingCapacity[0];
    const rationaleText = `${names[0]} covers ${taskSpec.taskType} and has paid capacity remaining${capacitySummary ? ` (${capacitySummary})` : ""}. The API route remains the fallback when usage is exhausted, verification fails, privacy blocks handoff, or programmatic execution is required.`;
    return finalize({
      ...base,
      decision: "existing_capacity_first",
      sourceIds: taskEligibleExistingCapacity.map((item) => item.sourceId),
      sourceNames: names,
      subscriptionAwareness: awareness(
        "use_existing_capacity_for_meaningful_task",
        primaryExistingCapacity,
        rationaleText
      ),
      routeCanExecuteProgrammatically,
      humanInLoopRequired,
      confidence: Math.min(
        0.9,
        Math.max(policy.confidence, effortEstimate.confidence * usageConfidence)
      ),
      title: "Use existing paid AI capacity first",
      rationale: rationaleText,
      recommendedAction: routeCanExecuteProgrammatically
        ? `Run the approved ${names[0]} integration first; fall back to the selected API route if it fails verification.`
        : `Package this task for ${names[0]} or continue with the API route only when the user wants immediate programmatic execution.`
    });
  }

  if (
    meaningfulTask &&
    exhaustedCapacity.length > 0 &&
    !taskEligibleExistingCapacity.length &&
    !paceConstrainedCapacity.length
  ) {
    const names = exhaustedCapacity.map((item) => item.sourceName);
    const primaryExhaustedCapacity =
      exhaustedCapacity.find(isPaidNonApiCapacity) ?? exhaustedCapacity[0];
    const rationaleText = `${names[0]} covers ${taskSpec.taskType}, but the tracked quota has no remaining units in the current window.`;
    return finalize({
      ...base,
      decision: "api_route",
      sourceIds: exhaustedCapacity.map((item) => item.sourceId),
      sourceNames: names,
      subscriptionAwareness: awareness(
        "use_api_because_exhausted",
        primaryExhaustedCapacity,
        rationaleText
      ),
      routeCanExecuteProgrammatically: true,
      humanInLoopRequired: false,
      confidence: Math.max(0.62, effortEstimate.confidence * 0.8),
      title: "Use API route; paid capacity appears exhausted",
      rationale: rationaleText,
      recommendedAction:
        "Use the selected Orchize API/local route now and continue tracking the source after its quota resets."
    });
  }

  if (
    policy.meaningfulTaskDefault === "orchize_api_first" ||
    apiOnlyActive.length > 0 ||
    apiOnlyCandidates.length > 0
  ) {
    const apiOnlySources = apiOnlyActive.length
      ? apiOnlyActive
      : apiOnlyCandidates;
    const sourceIds = apiOnlySources.map((item) => item.sourceId);
    const sourceNames = apiOnlySources.map((item) => item.sourceName);
    const primaryApiOnlyActive = apiOnlyActive[0];
    const primaryApiOnlyCandidate = apiOnlyCandidates[0];
    const rationaleText = primaryApiOnlyActive
      ? `${primaryApiOnlyActive.sourceName} has crossed the Orchize API-only evidence threshold; meaningful tasks should use the API/local optimizer by default unless policy or workflow requires the seat.`
      : apiOnlyCandidates.length
      ? `${sourceNames[0]} appears underused and more expensive than direct API equivalents over the current lookback window.`
      : "No better existing paid capacity is currently measured for this task.";
    return finalize({
      ...base,
      decision: primaryApiOnlyActive
        ? "orchize_api_only"
        : apiOnlyCandidates.length
          ? "api_only_candidate"
          : "api_route",
      sourceIds,
      sourceNames,
      subscriptionAwareness: awareness(
        primaryApiOnlyActive
          ? "use_api_because_api_only_active"
          : apiOnlyCandidates.length
          ? "use_api_because_api_only_candidate"
          : "use_api_because_no_existing_capacity",
        primaryApiOnlyActive ?? primaryApiOnlyCandidate ?? coveredPaidCapacity[0],
        rationaleText
      ),
      routeCanExecuteProgrammatically: true,
      humanInLoopRequired: false,
      confidence: primaryApiOnlyActive
        ? Math.max(policy.confidence, 0.74)
        : Math.max(policy.confidence, 0.55),
      title: primaryApiOnlyActive
        ? "Use Orchize API-only; paid seat is no longer default"
        : apiOnlyCandidates.length
        ? "Use Orchize API route; paid seat is API-only candidate"
        : "Use Orchize API route",
      rationale: rationaleText,
      recommendedAction: primaryApiOnlyActive
        ? "Use the selected API/fusion route for this task. Re-check the paid seat only if adoption, quality, compliance, or usage-left evidence changes."
        : "Use the selected API/fusion route and keep logging outcomes until the confidence bound is strong enough to enforce the default."
    });
  }

  const rationaleText =
    "Orchize does not yet have enough source usage, API cost, and outcome evidence to prefer existing capacity or API-only execution.";
  return finalize({
    ...base,
    decision: "measure_more",
    sourceIds: existingCapacity.map((item) => item.sourceId),
    sourceNames: existingCapacity.map((item) => item.sourceName),
    subscriptionAwareness: awareness(
      existingCapacity.length
        ? "measure_more"
        : "use_api_because_no_existing_capacity",
      existingCapacity.find(isPaidNonApiCapacity) ??
        coveredPaidCapacity[0] ??
        existingCapacity[0],
      rationaleText
    ),
    routeCanExecuteProgrammatically,
    humanInLoopRequired,
    confidence: Math.min(0.55, policy.confidence),
    title: "Measure before enforcing a default",
    rationale: rationaleText,
    recommendedAction:
      "Run the selected route, record the result, and compare against imported subscription or bundled-tool usage."
  });
}

function routeSourceDetail(
  source: CapacitySource,
  utilization: CapacitySourceUtilization
): CapacityRouteSourceDetail {
  return {
    sourceId: source.id,
    sourceName: source.name,
    sourceKind: source.kind,
    provider: source.provider,
    disposition: utilization.disposition,
    quotaUnit: utilization.quotaUnit,
    monthlyQuota: utilization.monthlyQuota,
    remainingUnits: utilization.remainingUnits,
    estimatedRemainingMeaningfulTasks:
      utilization.estimatedRemainingMeaningfulTasks,
    usageLeftPercent: utilization.usageLeftPercent,
    usageLeftSource: utilization.usageLeftSource,
    usageState: utilization.usageState,
    usageConfidence: utilization.usageConfidence,
    usedRatio: utilization.usedRatio,
    quotaWindow: utilization.quotaWindow,
    pace: utilization.pace,
    windowPaces: utilization.windowPaces,
    need: utilization.need,
    monthlyCostUsd: utilization.monthlyCostUsd,
    canExecuteProgrammatically:
      source.supportsAutomation && source.canExecuteProgrammatically,
    humanInLoopRequired: source.humanInLoopRequired,
    apiOnlyEligibleAt: utilization.apiOnlyEligibleAt,
    apiOnlyEvidenceSamples: utilization.apiOnlyEvidenceSamples,
    apiOnlySavingsUsd: utilization.apiOnlySavingsUsd
  };
}

function capacityHasUsageLeft(item: CapacitySourceUtilization): boolean {
  return item.usageState !== "known_exhausted";
}

function capacityFitsTaskPace(
  item: CapacitySourceUtilization,
  meaningfulness: EffortEstimate["meaningfulness"]
): boolean {
  if (!capacityHasUsageLeft(item)) return false;
  if (item.pace?.status !== "overusing") return true;
  if (meaningfulness === "high" || meaningfulness === "critical") return true;
  if (1 - item.pace.usageConsumedPercent >= 0.75) return true;
  const nearResetHours = Math.min(12, (item.pace.windowDurationMinutes ?? item.quotaWindow?.windowDurationMinutes ?? 10080) / 600);
  if ((item.pace.hoursUntilReset ?? Number.POSITIVE_INFINITY) <= nearResetHours) return true;
  return false;
}

function routeUsageConfidence(items: CapacitySourceUtilization[]): number {
  if (!items.length) return 0.65;
  const values = items.map((item) => {
    if (item.usageConfidence === "known") return 0.9;
    if (item.usageConfidence === "estimated") return 0.78;
    return 0.68;
  });
  return Math.max(...values);
}

function remainingSummary(item: CapacitySourceUtilization): string {
  if (item.usageState === "unmetered_or_unlimited") {
    return "unmetered or unlimited capacity";
  }
  if (item.quotaWindow) {
    const left = Math.round(item.quotaWindow.remainingPercent * 100);
    const reset = item.quotaWindow.resetsAt
      ? `; resets ${item.quotaWindow.resetsAt}`
      : "";
    const pace = item.pace ? `; ${item.pace.status.replaceAll("_", " ")}` : "";
    const measuredFrom =
      item.usageLeftSource === "codex_status"
        ? "measured from Codex /status"
        : `measured ${usageLeftSourceLabel(item.usageLeftSource)}`;
    return `${left}% ${item.quotaWindow.kind} capacity remaining${reset}${pace}; ${measuredFrom}`;
  }
  if (item.usageState === "unknown_assumed_available") {
    const source = usageLeftSourceLabel(item.usageLeftSource);
    const percent =
      item.usageLeftPercent === undefined
        ? ""
        : ` (${Math.round(item.usageLeftPercent * 100)}% estimated left)`;
    if (item.estimatedRemainingMeaningfulTasks !== undefined) {
      return `about ${item.estimatedRemainingMeaningfulTasks} meaningful tasks remaining${percent}; ${source}; assumed available until measured`;
    }
    return `usage left unknown; ${source}; assumed available until measured`;
  }
  if (item.remainingUnits === undefined) return "";
  const percent =
    item.usageLeftPercent === undefined
      ? ""
      : ` (${Math.round(item.usageLeftPercent * 100)}% left)`;
  return `${item.remainingUnits} ${item.quotaUnit} remaining${percent}`;
}

function usageLeftSourceLabel(source: CapacityUsageLeftSource): string {
  if (source === "provider_api") return "from provider API";
  if (source === "codex_status") return "from Codex /status rate limits";
  if (source === "google_ai_status") {
    return "from Google AI plan 5-hour / weekly quota";
  }
  if (source === "admin_usage_import") return "from admin usage import";
  if (source === "observed_outcomes") return "estimated from observed outcomes";
  if (source === "manual_import") return "from manual usage import";
  if (source === "estimated_from_plan") return "estimated from plan limits";
  if (source === "unmetered") return "unmetered";
  if (source === "unknown_assumed_available") {
    return "unknown quota heuristic";
  }
  return "no usage-left source";
}

function isPaidNonApiCapacity(item: CapacitySourceUtilization): boolean {
  return (
    item.monthlyCostUsd > 0 &&
    (item.sourceKind === "subscription_seat" ||
      item.sourceKind === "bundled_tool" ||
      item.sourceKind === "credit_pool")
  );
}

function subscriptionAwareness(input: {
  recommendation: CapacitySubscriptionRecommendation;
  primary: CapacitySourceUtilization | undefined;
  fallbackSource: CapacitySourceUtilization | undefined;
  policy: CapacityOptimizationPolicy;
  rationale: string;
}): CapacitySubscriptionAwareness {
  const source = input.primary ?? input.fallbackSource;
  const promotionStatus = apiOnlyPromotionStatus(
    source,
    input.recommendation,
    input.policy
  );
  return {
    stage: "pre_prompt_capacity_gate",
    knownProvider: Boolean(source),
    provider: source?.provider,
    sourceId: source?.sourceId,
    sourceName: source?.sourceName,
    sourceKind: source?.sourceKind,
    usageState: source?.usageState ?? "none",
    usageConfidence: source?.usageConfidence ?? "none",
    usageLeftSummary: source
      ? remainingSummary(source) || "usage left unknown"
      : "no subscription, bundled tool, or credit pool currently matches this task",
    usageLeftPercent: source?.usageLeftPercent,
    usageLeftSource: source?.usageLeftSource ?? "none",
    estimatedRemainingMeaningfulTasks:
      source?.estimatedRemainingMeaningfulTasks,
    quotaWindow: source?.quotaWindow,
    pace: source?.pace,
    need: source?.need,
    recommendation: input.recommendation,
    apiOnlyPromotionStatus: promotionStatus,
    apiOnlyEvidenceSamples: source?.apiOnlyEvidenceSamples ?? 0,
    apiOnlyQualificationWindowDays:
      input.policy.apiOnlyQualificationWindowDays,
    apiOnlyEligibleAt: source?.apiOnlyEligibleAt,
    rationale: input.rationale
  };
}

function apiOnlyPromotionStatus(
  source: CapacitySourceUtilization | undefined,
  recommendation: CapacitySubscriptionRecommendation,
  policy: CapacityOptimizationPolicy
): CapacitySubscriptionAwareness["apiOnlyPromotionStatus"] {
  if (
    source?.disposition === "api_only" &&
    source.monthlyCostUsd > 0 &&
    source.sourceKind !== "api_provider" &&
    source.sourceKind !== "local_model" &&
    source.sourceKind !== "enterprise_gateway"
  ) {
    return "active";
  }
  if (recommendation === "use_api_because_api_only_candidate") {
    return "candidate";
  }
  if (
    recommendation === "use_api_because_no_existing_capacity" &&
    policy.meaningfulTaskDefault === "orchize_api_first"
  ) {
    return "active";
  }
  if (!source || !isPaidNonApiCapacity(source)) {
    return "not_applicable";
  }
  if (source.disposition === "api_only_candidate") return "candidate";
  if (source.apiOnlyEligibleAt || source.apiOnlyEvidenceSamples > 0) {
    return "watching";
  }
  return "not_applicable";
}

function buildRecommendations(
  sources: CapacitySource[],
  sourceUsage: Map<string, CapacityUsageObservation[]>,
  gateway: GatewayUsageObservation[],
  utilization: CapacitySourceUtilization[]
): CapacityRecommendation[] {
  const recommendations: CapacityRecommendation[] = [];
  for (const source of sources) {
    if (
      source.kind === "api_provider" ||
      source.kind === "local_model" ||
      source.monthlyCostUsd <= 0
    ) {
      continue;
    }
    const usage = sourceUsage.get(source.id) ?? [];
    const measured = utilization.find((item) => item.sourceId === source.id);
    if (measured?.pace?.status === "overusing") {
      recommendations.push({
        id: `pace:${source.id}`,
        kind: "rebalance_capacity_pace",
        severity: "warning",
        title: `${source.name} usage is ahead of weekly pace`,
        recommendation:
          "Reserve this paid capacity for high-value or difficult tasks. Route routine work through the cheapest benchmark-qualified API or local model until usage returns to pace or the window nears reset.",
        estimatedMonthlySavingsUsd: 0,
        confidence: measured.usageConfidence === "known" ? 0.9 : 0.72,
        evidence: [
          `${Math.round((measured.usageLeftPercent ?? 0) * 100)}% measured capacity left`,
          `${Math.round((measured.pace.elapsedPercent ?? 0) * 100)}% of the current window elapsed`,
          measured.pace.hoursUntilReset === undefined
            ? "Reset time unavailable"
            : `${Math.round(measured.pace.hoursUntilReset)} hours until reset`,
          "Source: Codex /status rate limits"
        ],
        sourceIds: [source.id],
        taskTypes: source.allowedTaskTypes.slice(0, 8)
      });
      continue;
    }
    const underusedUsd =
      measured?.underusedCommitmentUsd ?? underusedCommitment(source, usage);
    if (underusedUsd < Math.max(1, source.monthlyCostUsd * 0.2)) continue;
    recommendations.push({
      id: `underused:${source.id}`,
      kind: usage.length ? "increase_adoption" : "activate_underused_seat",
      severity: "opportunity",
      title: `${source.name} is underused`,
      recommendation: usage.length
        ? `Route more ${taskList(source.allowedTaskTypes)} work to ${source.name} before buying incremental API capacity.`
        : `Start with a one-click playbook: package prompts and context for ${source.name}, then import usage so Orchize can prove whether the seat is creating value.`,
      estimatedMonthlySavingsUsd: roundMoney(underusedUsd),
      confidence: usage.length ? 0.55 : 0.4,
      evidence: [
        `$${source.monthlyCostUsd.toFixed(2)} monthly commitment`,
        source.monthlyQuota
          ? `${roundNumber(sum(usage.map((item) => item.unitsUsed)))} / ${source.monthlyQuota} ${source.quotaUnit} observed in the last 30 days`
          : `${usage.length} observed uses in the last 30 days`
      ],
      sourceIds: [source.id],
      taskTypes: source.allowedTaskTypes.slice(0, 8)
    });
  }

  const gatewayByTask = groupBy(
    gateway.filter((item) => item.totalCostUsd > 0),
    (item) => item.taskType
  );
  for (const [taskType, observations] of gatewayByTask) {
    const matching = sources.filter((source) =>
      observations.some((observation) =>
        matchingCapacitySources([source], observation).length > 0
      )
    );
    if (!matching.length) continue;
    const spend = sum(observations.map((item) => item.totalCostUsd));
    recommendations.push({
      id: `api-to-capacity:${taskType}`,
      kind: "route_api_to_existing_capacity",
      severity: "opportunity",
      title: `Existing capacity can cover ${taskType}`,
      recommendation: `Before making paid API calls for ${taskType}, package the task for ${matching[0]!.name} or run an approved integration. Keep API fallback only when verification or privacy requires it.`,
      estimatedMonthlySavingsUsd: roundMoney(spend),
      confidence: Math.min(0.85, 0.35 + observations.length / 25),
      evidence: [
        `$${spend.toFixed(4)} observed API spend in the last 30 days`,
        `${matching.length} enabled source${matching.length === 1 ? "" : "s"} can cover this task type`
      ],
      sourceIds: matching.map((source) => source.id),
      taskTypes: [taskType as TaskType]
    });
  }

  for (const group of duplicateGroups(sources)) {
    const savings = sum(group.map((source) => source.monthlyCostUsd)) -
      Math.max(...group.map((source) => source.monthlyCostUsd));
    if (savings <= 0) continue;
    recommendations.push({
      id: `duplicate:${group[0]!.provider ?? group[0]!.kind}`,
      kind: "consolidate_duplicate_capacity",
      severity: "info",
      title: `Possible duplicate ${group[0]!.provider ?? group[0]!.kind} capacity`,
      recommendation:
        "Compare usage and benchmark outcomes before keeping overlapping paid plans. Consolidate only after coverage and privacy requirements are satisfied.",
      estimatedMonthlySavingsUsd: roundMoney(savings),
      confidence: 0.35,
      evidence: group.map(
        (source) => `${source.name}: $${source.monthlyCostUsd.toFixed(2)}/mo`
      ),
      sourceIds: group.map((source) => source.id),
      taskTypes: [...new Set(group.flatMap((source) => source.allowedTaskTypes))]
    });
  }

  for (const candidate of utilization.filter(
    (item) =>
      item.disposition === "api_only_candidate" ||
      (item.disposition === "api_only" && isPaidNonApiCapacity(item))
  )) {
    const active =
      candidate.disposition === "api_only" && isPaidNonApiCapacity(candidate);
    recommendations.push({
      id: `api-only:${candidate.sourceId}`,
      kind: "move_to_orchize_api_only",
      severity: "warning",
      title: active
        ? `${candidate.sourceName} should default to Orchize API-only`
        : `${candidate.sourceName} may be cheaper as Orchize API-only`,
      recommendation: active
        ? "This source crossed the activation threshold. Stop defaulting meaningful tasks to this paid seat; use Orchize API-only routing unless adoption, quality, compliance, or workflow evidence changes."
        : "Keep measuring for another billing window. If this pattern holds, stop defaulting meaningful tasks to this paid seat and use Orchize API-only routing unless a compliance or workflow reason keeps the subscription.",
      estimatedMonthlySavingsUsd: roundMoney(
        Math.max(
          0,
          candidate.monthlyCostUsd - candidate.observedDirectApiCostUsd
        )
      ),
      confidence: active ? 0.78 : 0.62,
      evidence: [
        `$${candidate.monthlyCostUsd.toFixed(2)} monthly commitment`,
        `$${candidate.observedDirectApiCostUsd.toFixed(4)} observed direct API equivalent in the last 30 days`,
        `$${candidate.underusedCommitmentUsd.toFixed(2)} unused commitment estimate`,
        `${candidate.apiOnlyEvidenceSamples} API-equivalent evidence sample${candidate.apiOnlyEvidenceSamples === 1 ? "" : "s"} over ${candidate.billingWindowsObserved.toFixed(1)} billing window${candidate.billingWindowsObserved === 1 ? "" : "s"}`
      ],
      sourceIds: [candidate.sourceId],
      taskTypes: candidate.taskTypes.slice(0, 8)
    });
  }

  for (const source of sources) {
    if (
      source.humanInLoopRequired &&
      (source.integrationMode === "assisted_saas" ||
        source.integrationMode === "manual_import")
    ) {
      recommendations.push({
        id: `integration:${source.id}`,
        kind: "official_integration_required",
        severity: "info",
        title: `${source.name} should stay human-in-the-loop`,
        recommendation:
          "Use Orchize to prepare context, prompts, and measurement exports. Do not automate consumer SaaS quotas unless the provider exposes an approved API, MCP server, or enterprise integration.",
        estimatedMonthlySavingsUsd: 0,
        confidence: 0.8,
        evidence: [
          `Integration mode is ${source.integrationMode}`,
          "This preserves compliance while still measuring adoption and cost displacement."
        ],
        sourceIds: [source.id],
        taskTypes: source.allowedTaskTypes.slice(0, 8)
      });
    }
  }

  return recommendations.sort(
    (left, right) =>
      right.estimatedMonthlySavingsUsd - left.estimatedMonthlySavingsUsd ||
      right.confidence - left.confidence
  );
}

function buildUtilization(
  sources: CapacitySource[],
  sourceUsage: Map<string, CapacityUsageObservation[]>,
  gateway: GatewayUsageObservation[],
  providerMeasurements: CapacityProviderMeasurement[]
): CapacitySourceUtilization[] {
  return sources.map((source) => {
    const usage = sourceUsage.get(source.id) ?? [];
    const providerMeasurement = activeProviderMeasurement(
      source.id,
      providerMeasurements
    );
    const quotaWindow = providerMeasurement?.selectedWindow;
    const pace = providerMeasurement?.pace;
    const unitsUsed = sum(usage.map((item) => item.unitsUsed));
    const matchingGateway = gateway.filter(
      (item) => matchingCapacitySources([source], item).length > 0
    );
    const gatewayEquivalentSpend = sum(
      matchingGateway.map((item) => Math.max(0, item.totalCostUsd))
    );
    const importedDirectApiSpend = sum(
      usage.map((item) => Math.max(0, item.directApiCostUsd ?? 0))
    );
    const observedDirectApiCostUsd = roundMoney(
      gatewayEquivalentSpend + importedDirectApiSpend
    );
    const equivalentSubscriptionCostUsd = roundMoney(
      source.monthlyQuota && source.monthlyQuota > 0
        ? (source.monthlyCostUsd / source.monthlyQuota) * unitsUsed
        : usage.length
          ? Math.min(source.monthlyCostUsd, source.monthlyCostUsd / usage.length)
          : 0
    );
    const planRemainingUnits =
      source.monthlyQuota && source.monthlyQuota > 0
        ? roundNumber(Math.max(0, source.monthlyQuota - unitsUsed))
        : undefined;
    const remainingUnits = quotaWindow ? undefined : planRemainingUnits;
    const unknownQuotaEstimatedRemainingUnits =
      source.monthlyQuota === undefined &&
      isUnknownQuotaMeaningfulTaskSource(source)
        ? roundNumber(
            Math.max(0, UNKNOWN_QUOTA_EXPECTED_MONTHLY_TASKS - unitsUsed)
          )
        : undefined;
    const anyQuotaWindowExhausted = Boolean(
      providerMeasurement?.windows.some(
        (window) => window.remainingPercent <= 0.01
      )
    );
    const hasIndependentAvailablePool = Boolean(
      providerMeasurement?.pools?.some(
        (pool) => pool.minRemainingPercent > 0.01
      )
    );
    const fallbackPoolRemaining =
      providerMeasurement?.pools?.length
        ? Math.max(...providerMeasurement.pools.map((pool) => pool.minRemainingPercent))
        : 0;
    const usageLeftPercent =
      quotaWindow
        ? anyQuotaWindowExhausted
          ? hasIndependentAvailablePool
            ? fallbackPoolRemaining
            : 0
          : quotaWindow.remainingPercent
        : source.monthlyQuota && source.monthlyQuota > 0
        ? roundNumber(
            clamp((planRemainingUnits ?? 0) / source.monthlyQuota, 0, 1)
          )
        : unknownQuotaEstimatedRemainingUnits !== undefined
          ? roundNumber(
              clamp(
                unknownQuotaEstimatedRemainingUnits /
                  UNKNOWN_QUOTA_EXPECTED_MONTHLY_TASKS,
                0,
                1
              )
            )
        : undefined;
    const usageState = quotaWindow
      ? (quotaWindow.remainingPercent <= 0.01 || anyQuotaWindowExhausted) &&
        !hasIndependentAvailablePool
        ? "known_exhausted"
        : "known_available"
      : capacityUsageState(source, remainingUnits);
    const usageConfidence = quotaWindow
      ? providerMeasurementConfidence(providerMeasurement)
      : capacityUsageConfidence(source, usageState, usage);
    const usageLeftSource = quotaWindow
      ? providerMeasurement?.integrationId === "google_ai_plan_status"
        ? "google_ai_status"
        : "codex_status"
      : capacityUsageLeftSource(source, usageState, usage);
    const estimatedRemainingMeaningfulTasks = quotaWindow
      ? undefined
      : meaningfulTaskCapacityUnits(
          source,
          remainingUnits ?? unknownQuotaEstimatedRemainingUnits,
          usageState
        );
    const usedRatio =
      quotaWindow
        ? quotaWindow.usedPercent
        : source.monthlyQuota && source.monthlyQuota > 0
        ? clamp(unitsUsed / source.monthlyQuota, 0, 1)
        : usage.length
          ? clamp(unitsUsed / UNKNOWN_QUOTA_EXPECTED_MONTHLY_TASKS, 0, 1)
          : 0;
    const underusedCommitmentUsd = roundMoney(
      providerMeasurement
        ? measuredUnderusedCommitment(source, providerMeasurement)
        : underusedCommitment(source, usage)
    );
    const need = providerMeasurement
      ? inferCapacityNeed(
          source,
          providerMeasurements.filter(
            (measurement) => measurement.sourceId === source.id
          ),
          providerMeasurement,
          observedDirectApiCostUsd
        )
      : undefined;
    const averageDirectApiCostUsd =
      usage.length + matchingGateway.length > 0
        ? roundMoney(
            observedDirectApiCostUsd / (usage.length + matchingGateway.length)
          )
        : undefined;
    const averageSubscriptionCostUsd =
      usage.length > 0
        ? roundMoney(
            source.monthlyQuota && source.monthlyQuota > 0
              ? source.monthlyCostUsd / source.monthlyQuota
              : source.monthlyCostUsd / usage.length
          )
        : undefined;
    const apiOnlyEvidenceSamples =
      usage.filter((item) => Math.max(0, item.directApiCostUsd ?? 0) > 0)
        .length +
      matchingGateway.filter((item) => Math.max(0, item.totalCostUsd) > 0)
        .length;
    const sourceAgeDays = daysSince(source.createdAt);
    const billingWindowsObserved = sourceAgeDays / CAPACITY_LOOKBACK_DAYS;
    const apiOnlyEligibleAt =
      source.kind === "subscription_seat" ||
      source.kind === "bundled_tool" ||
      source.kind === "credit_pool"
        ? addDays(source.createdAt, API_ONLY_QUALIFICATION_WINDOW_DAYS)
        : undefined;
    const apiOnlySavingsUsd = roundMoney(
      Math.max(0, source.monthlyCostUsd - observedDirectApiCostUsd)
    );
    const disposition = sourceDisposition({
      source,
      matchingGateway,
      underusedCommitmentUsd,
      observedDirectApiCostUsd,
      usedRatio,
      sourceAgeDays,
      apiOnlyEvidenceSamples
    });
    return {
      sourceId: source.id,
      sourceName: source.name,
      sourceKind: source.kind,
      provider: source.provider,
      monthlyCostUsd: roundMoney(source.monthlyCostUsd),
      monthlyQuota: source.monthlyQuota,
      quotaUnit: source.quotaUnit,
      unitsUsedLast30Days: roundNumber(unitsUsed),
      remainingUnits,
      estimatedRemainingMeaningfulTasks,
      usageLeftPercent,
      usageLeftSource,
      usageState,
      usageConfidence,
      usedRatio: roundNumber(usedRatio),
      quotaWindow,
      pace,
      windowPaces: providerMeasurement?.windowPaces,
      need,
      underusedCommitmentUsd,
      observedDirectApiCostUsd,
      equivalentSubscriptionCostUsd,
      averageDirectApiCostUsd,
      averageSubscriptionCostUsd,
      measurementWindowDays: CAPACITY_LOOKBACK_DAYS,
      billingWindowsObserved: roundNumber(billingWindowsObserved),
      apiOnlyEvidenceSamples,
      apiOnlyEligibleAt,
      apiOnlySavingsUsd,
      disposition,
      rationale: [
        pace?.recommendation,
        sourceDispositionRationale(
          source,
          disposition,
          remainingUnits,
          usageState,
          usageConfidence,
          underusedCommitmentUsd,
          observedDirectApiCostUsd,
          apiOnlyEvidenceSamples,
          sourceAgeDays
        )
      ]
        .filter(Boolean)
        .join(" "),
      taskTypes: source.allowedTaskTypes.slice(0, 12)
    };
  });
}

function latestProviderMeasurements(
  measurements: CapacityProviderMeasurement[]
): CapacityProviderMeasurement[] {
  const latest = new Map<string, CapacityProviderMeasurement>();
  for (const measurement of measurements) {
    const key = `${measurement.sourceId}\t${measurement.integrationId}`;
    if (!latest.has(key)) latest.set(key, measurement);
  }
  return [...latest.values()];
}

function activeProviderMeasurement(
  sourceId: string,
  measurements: CapacityProviderMeasurement[]
): CapacityProviderMeasurement | undefined {
  const now = Date.now();
  return measurements.find((measurement) => {
    if (
      measurement.sourceId !== sourceId ||
      measurement.status !== "connected" ||
      !measurement.selectedWindow
    ) {
      return false;
    }
    const observed = new Date(measurement.observedAt).getTime();
    if (!Number.isFinite(observed) || now - observed > PROVIDER_MEASUREMENT_MAX_AGE_MS) {
      return false;
    }
    const reset = measurement.selectedWindow.resetsAt
      ? new Date(measurement.selectedWindow.resetsAt).getTime()
      : undefined;
    return reset === undefined || !Number.isFinite(reset) || reset > now;
  });
}

function providerMeasurementConfidence(
  measurement: CapacityProviderMeasurement | undefined
): CapacityUsageConfidence {
  if (!measurement) return "unknown";
  const age = Date.now() - new Date(measurement.observedAt).getTime();
  return age <= PROVIDER_MEASUREMENT_KNOWN_AGE_MS ? "known" : "estimated";
}

function measuredUnderusedCommitment(
  source: CapacitySource,
  measurement: CapacityProviderMeasurement
): number {
  if (source.monthlyCostUsd <= 0 || !measurement.selectedWindow) return 0;
  if (measurement.pace?.status === "underusing") {
    return (
      source.monthlyCostUsd *
      clamp(
        measurement.pace.projectedUnusedPercent ??
          measurement.selectedWindow.remainingPercent,
        0,
        1
      )
    );
  }
  if (measurement.pace?.status === "near_reset") {
    return (
      source.monthlyCostUsd *
      clamp(measurement.selectedWindow.remainingPercent, 0, 1)
    );
  }
  return 0;
}

function inferCapacityNeed(
  source: CapacitySource,
  measurements: CapacityProviderMeasurement[],
  current: CapacityProviderMeasurement,
  observedDirectApiCostUsd: number
): CapacityNeedInference {
  const windowPeaks = new Map<
    string,
    { usedPercent: number; resetsAt?: string }
  >();
  for (const measurement of measurements) {
    if (measurement.status !== "connected" || !measurement.selectedWindow) {
      continue;
    }
    const window = measurement.selectedWindow;
    const key =
      window.resetsAt ??
      `${window.id}:${measurement.observedAt.slice(0, 10)}`;
    const existing = windowPeaks.get(key);
    if (!existing || existing.usedPercent < window.usedPercent) {
      windowPeaks.set(key, {
        usedPercent: window.usedPercent,
        resetsAt: window.resetsAt
      });
    }
  }
  const now = Date.now();
  const completed = [...windowPeaks.values()].filter((window) => {
    if (!window.resetsAt) return false;
    const reset = new Date(window.resetsAt).getTime();
    return Number.isFinite(reset) && reset <= now;
  });
  const averagePeakUsagePercent = completed.length
    ? roundNumber(
        sum(completed.map((window) => window.usedPercent)) / completed.length
      )
    : undefined;
  const currentUsagePercent = current.selectedWindow?.usedPercent;

  let status: CapacityNeedInference["status"] = "learning";
  let confidence: CapacityUsageConfidence = "estimated";
  let recommendation =
    "Keep measuring complete weekly windows before changing this subscription. Current activity is useful signal, but it is not yet a cancellation decision.";

  if (
    current.pace?.status === "overusing" &&
    (currentUsagePercent ?? 0) >= 0.25
  ) {
    status = "active_demand";
    recommendation =
      "There is clear current demand for Codex. Optimize which tasks consume the seat; do not interpret this window as evidence that the subscription is unnecessary.";
  } else if (
    completed.length >= 4 &&
    (averagePeakUsagePercent ?? 1) < 0.25 &&
    observedDirectApiCostUsd < source.monthlyCostUsd * 0.5
  ) {
    status = "api_candidate";
    confidence = "known";
    recommendation =
      "Several completed windows stayed lightly used and API-equivalent spend is lower. Validate quality and compliance, then consider moving this source to Orchize API-only.";
  } else if (
    completed.length >= 2 &&
    (averagePeakUsagePercent ?? 1) < 0.35
  ) {
    status = "adoption_opportunity";
    confidence = completed.length >= 4 ? "known" : "estimated";
    recommendation =
      "The seat is not yet being fully adopted. Route more eligible meaningful work to it before deciding that the subscription is unnecessary.";
  } else if (
    completed.length >= 2 &&
    (averagePeakUsagePercent ?? 0) >= 0.55
  ) {
    status = "well_utilized";
    confidence = completed.length >= 4 ? "known" : "estimated";
    recommendation =
      "Completed windows show sustained use. Keep the subscription and optimize low-value work away from constrained periods.";
  } else if ((currentUsagePercent ?? 0) >= 0.5) {
    status = "active_demand";
    recommendation =
      "The current window shows meaningful demand. Continue measuring complete windows before making a long-term subscription decision.";
  }

  return {
    status,
    confidence,
    observedWindows: windowPeaks.size,
    completedWindows: completed.length,
    averagePeakUsagePercent,
    currentUsagePercent,
    recommendation,
    evidence: [
      `${windowPeaks.size} distinct rate-limit window${windowPeaks.size === 1 ? "" : "s"} observed`,
      `${completed.length} completed window${completed.length === 1 ? "" : "s"}`,
      currentUsagePercent === undefined
        ? "Current utilization unavailable"
        : `${Math.round(currentUsagePercent * 100)}% used in the current window`,
      averagePeakUsagePercent === undefined
        ? "Long-run average pending"
        : `${Math.round(averagePeakUsagePercent * 100)}% average completed-window peak`,
      `$${observedDirectApiCostUsd.toFixed(4)} observed API-equivalent spend`
    ]
  };
}

function capacityUsageState(
  source: CapacitySource,
  remainingUnits: number | undefined
): CapacityUsageState {
  if (
    source.kind === "local_model" ||
    source.kind === "enterprise_gateway" ||
    source.monthlyQuota === undefined
  ) {
    if (source.monthlyQuota === undefined && source.monthlyCostUsd > 0) {
      return "unknown_assumed_available";
    }
    return "unmetered_or_unlimited";
  }
  return remainingUnits !== undefined && remainingUnits <= 0
    ? "known_exhausted"
    : "known_available";
}

function capacityUsageConfidence(
  source: CapacitySource,
  usageState: CapacityUsageState,
  usage: CapacityUsageObservation[]
): CapacityUsageConfidence {
  if (usageState === "known_available" || usageState === "known_exhausted") {
    return "known";
  }
  if (usageState === "unmetered_or_unlimited") return "known";
  return usage.length ? "estimated" : "unknown";
}

function capacityUsageLeftSource(
  source: CapacitySource,
  usageState: CapacityUsageState,
  usage: CapacityUsageObservation[]
): CapacityUsageLeftSource {
  if (usageState === "unmetered_or_unlimited") return "unmetered";
  const metadataSources = usage
    .map((item) => String(item.metadata?.source ?? ""))
    .filter(Boolean);
  if (
    source.integrationMode === "direct_api" ||
    metadataSources.some((item) => item === "provider_api")
  ) {
    return "provider_api";
  }
  if (
    source.integrationMode === "admin_usage_import" ||
    metadataSources.some((item) => item === "admin_usage_import")
  ) {
    return "admin_usage_import";
  }
  if (usage.length > 0) {
    return usage.some((item) => item.metadata?.source === "capacity_handoff")
      ? "observed_outcomes"
      : "manual_import";
  }
  if (usageState === "unknown_assumed_available") {
    return "unknown_assumed_available";
  }
  return source.monthlyQuota && source.monthlyQuota > 0
    ? "estimated_from_plan"
    : "none";
}

function meaningfulTaskCapacityUnits(
  source: CapacitySource,
  remainingUnits: number | undefined,
  usageState: CapacityUsageState
): number | undefined {
  if (usageState === "known_exhausted") return 0;
  if (remainingUnits === undefined) return undefined;
  if (
    source.quotaUnit === "tasks" ||
    source.quotaUnit === "requests" ||
    source.quotaUnit === "credits"
  ) {
    return Math.floor(remainingUnits);
  }
  return undefined;
}

function buildOptimizationPolicy(
  sources: CapacitySource[],
  utilization: CapacitySourceUtilization[],
  gateway: GatewayUsageObservation[]
): CapacityOptimizationPolicy {
  const paidCapacity = utilization.filter(isPaidNonApiCapacity);
  const existingCapacity = paidCapacity.filter(
    (item) =>
      item.disposition === "prefer_existing_capacity" &&
      capacityHasUsageLeft(item)
  );
  const defaultExistingCapacity = existingCapacity.filter(
    (item) => item.pace?.status !== "overusing"
  );
  const paceConstrainedCapacity = existingCapacity.filter(
    (item) => item.pace?.status === "overusing"
  );
  const apiOnlyCandidates = paidCapacity.filter(
    (item) => item.disposition === "api_only_candidate"
  );
  const apiOnlyActive = paidCapacity.filter(
    (item) => item.disposition === "api_only"
  );
  const subscriptionFirstTaskTypes = [
    ...new Set(defaultExistingCapacity.flatMap((item) => item.taskTypes))
  ] as TaskType[];
  const apiSources = sources.filter(
    (source) =>
      source.enabled &&
      (source.kind === "api_provider" || source.kind === "enterprise_gateway")
  );
  const mode: CapacityOptimizationPolicy["mode"] =
    apiOnlyActive.length > 0 &&
    apiOnlyActive.length === paidCapacity.length
      ? "orchize_api_only"
      : apiOnlyCandidates.length > 0 &&
          apiOnlyCandidates.length + apiOnlyActive.length === paidCapacity.length
      ? "orchize_api_only_candidate"
      : paceConstrainedCapacity.length > 0 &&
          paceConstrainedCapacity.length === existingCapacity.length
        ? "balanced"
      : subscriptionFirstTaskTypes.length > 0
        ? "subscription_first"
        : apiSources.length > 0
          ? "orchize_api_only"
          : "balanced";
  const recommendedDefault: CapacityOptimizationPolicy["recommendedDefault"] =
    mode === "orchize_api_only" || mode === "orchize_api_only_candidate"
      ? "orchize_api_only"
      : mode === "subscription_first"
        ? "subscription_first"
        : "hybrid";
  const meaningfulTaskDefault: CapacityOptimizationPolicy["meaningfulTaskDefault"] =
    recommendedDefault === "subscription_first"
      ? "existing_capacity_first"
      : recommendedDefault === "orchize_api_only"
        ? "orchize_api_first"
        : "measure_then_decide";
  const sampleCount =
    gateway.length +
    sum(
      utilization.map((item) =>
        item.usageLeftSource === "codex_status" ||
        item.usageLeftSource === "google_ai_status"
          ? Math.max(10, item.unitsUsedLast30Days)
          : item.unitsUsedLast30Days
      )
    );
  const confidence = clamp(0.3 + sampleCount / 80, 0.3, 0.82);
  return {
    mode,
    recommendedDefault,
    meaningfulTaskDefault,
    lookbackDays: 30,
    confidence: roundNumber(confidence),
    rationale: optimizationRationale({
      mode,
      existingCapacityCount: existingCapacity.length,
      apiOnlyCandidateCount: apiOnlyCandidates.length,
      apiOnlyActiveCount: apiOnlyActive.length,
      apiSourceCount: apiSources.length,
      paceConstrainedCount: paceConstrainedCapacity.length
    }),
    subscriptionFirstTaskTypes,
    apiOnlyCandidateSourceIds: apiOnlyCandidates.map((item) => item.sourceId),
    existingCapacitySourceIds: existingCapacity.map((item) => item.sourceId),
    apiOnlyQualificationWindowDays: API_ONLY_QUALIFICATION_WINDOW_DAYS,
    minimumApiOnlyEvidenceSamples: MIN_API_ONLY_EVIDENCE_SAMPLES,
    apiOnlyActiveSourceIds: apiOnlyActive.map((item) => item.sourceId),
    apiOnlyActivationWindowDays: API_ONLY_ACTIVATION_WINDOW_DAYS,
    minimumApiOnlyActivationEvidenceSamples:
      MIN_API_ONLY_ACTIVATION_EVIDENCE_SAMPLES
  };
}

function buildLearningSnapshot(input: {
  sources: CapacitySource[];
  usage: CapacityUsageObservation[];
  routePreviews: GatewayUsageObservation[];
  executedGateway: GatewayUsageObservation[];
  utilization: CapacitySourceUtilization[];
  policy: CapacityOptimizationPolicy;
}): CapacityLearningSnapshot {
  const learnedTaskTypes = [
    ...new Set([
      ...input.usage.map((item) => item.taskType),
      ...input.routePreviews.map((item) => item.taskType),
      ...input.executedGateway.map((item) => item.taskType),
      ...input.utilization.flatMap((item) => item.taskTypes)
    ])
  ] as TaskType[];
  const signalCount =
    input.routePreviews.length +
    input.executedGateway.length * 2 +
    input.usage.length * 2 +
    input.sources.length;
  const confidence = roundNumber(clamp(0.18 + signalCount / 90, 0.18, 0.9));
  const hasExistingCapacity = input.policy.existingCapacitySourceIds.length > 0;
  const hasApiOnlyCandidate =
    input.policy.apiOnlyCandidateSourceIds.length > 0 ||
    input.policy.apiOnlyActiveSourceIds.length > 0;
  const mode: CapacityLearningSnapshot["mode"] =
    input.policy.meaningfulTaskDefault === "existing_capacity_first" &&
    hasExistingCapacity
      ? "subscription_first"
      : input.policy.meaningfulTaskDefault === "orchize_api_first"
        ? "orchize_api_only"
        : signalCount >= 3
          ? "learning"
          : "needs_signal";
  const automaticDefault: CapacityLearningSnapshot["automaticDefault"] =
    mode === "subscription_first"
      ? "existing_capacity_for_meaningful_tasks"
      : mode === "orchize_api_only"
        ? "orchize_api_for_meaningful_tasks"
        : input.policy.recommendedDefault === "hybrid"
          ? "hybrid"
          : "observe_first";
  const userBurden: CapacityLearningSnapshot["userBurden"] = "none";
  return {
    mode,
    automaticDefault,
    confidence,
    observedRoutePreviews: input.routePreviews.length,
    observedExecutedRequests: input.executedGateway.length,
    observedCapacityUses: input.usage.length,
    learnedTaskTypes: learnedTaskTypes.slice(0, 12),
    userBurden,
    nextAutomaticAction: learningNextAction({
      mode,
      sources: input.sources,
      routePreviews: input.routePreviews,
      executedGateway: input.executedGateway,
      usage: input.usage,
      hasApiOnlyCandidate
    }),
    evidence: learningEvidence({
      sources: input.sources,
      routePreviews: input.routePreviews,
      executedGateway: input.executedGateway,
      usage: input.usage,
      utilization: input.utilization,
      policy: input.policy
    })
  };
}

function learningNextAction(input: {
  mode: CapacityLearningSnapshot["mode"];
  sources: CapacitySource[];
  routePreviews: GatewayUsageObservation[];
  executedGateway: GatewayUsageObservation[];
  usage: CapacityUsageObservation[];
  hasApiOnlyCandidate: boolean;
}): string {
  if (input.mode === "subscription_first") {
    return "For meaningful covered tasks, Orchize will prefer already-paid capacity and keep BYOK API routes as fallback for speed, verification, or automation.";
  }
  if (input.mode === "orchize_api_only") {
    return input.hasApiOnlyCandidate
      ? "Orchize will use API/local routes for meaningful tasks while continuing to check whether underused subscriptions become worthwhile."
      : "Orchize will use API/local routes by default because no better paid capacity is currently measured.";
  }
  if (!input.sources.length && !input.executedGateway.length) {
    return "Start any task or run a route preview. Orchize will classify effort before prompt optimization, choose the best known route automatically, and learn from the result.";
  }
  if (input.routePreviews.length > input.executedGateway.length && !input.usage.length) {
    return "Run or approve one previewed task so Orchize can compare predicted savings against an actual outcome.";
  }
  if (input.sources.length && !input.usage.length) {
    return "No usage math is required. Orchize will assume already-paid covered capacity is worth using for meaningful tasks until enough evidence proves API-only is cheaper.";
  }
  return "Keep using the tool. Orchize will update the default as route previews, executed requests, and accepted outcomes accumulate.";
}

function learningEvidence(input: {
  sources: CapacitySource[];
  routePreviews: GatewayUsageObservation[];
  executedGateway: GatewayUsageObservation[];
  usage: CapacityUsageObservation[];
  utilization: CapacitySourceUtilization[];
  policy: CapacityOptimizationPolicy;
}): string[] {
  const evidence = [
    `${input.routePreviews.length} pre-spend route preview${input.routePreviews.length === 1 ? "" : "s"} observed`,
    `${input.executedGateway.length} executed/imported API request${input.executedGateway.length === 1 ? "" : "s"} observed`,
    `${input.usage.length} optional subscription/tool outcome observation${input.usage.length === 1 ? "" : "s"} observed`,
    `${input.sources.length} enabled capacity source${input.sources.length === 1 ? "" : "s"} configured`
  ];
  const remainingKnown = input.utilization.filter(
    (item) => item.remainingUnits !== undefined
  ).length;
  if (remainingKnown) {
    evidence.push(
      `${remainingKnown} source${remainingKnown === 1 ? " has" : "s have"} known remaining quota`
    );
  }
  if (input.policy.apiOnlyCandidateSourceIds.length) {
    evidence.push(
      `${input.policy.apiOnlyCandidateSourceIds.length} source${input.policy.apiOnlyCandidateSourceIds.length === 1 ? " is" : "s are"} API-only candidate after the measurement window`
    );
  }
  if (input.policy.apiOnlyActiveSourceIds.length) {
    evidence.push(
      `${input.policy.apiOnlyActiveSourceIds.length} source${input.policy.apiOnlyActiveSourceIds.length === 1 ? " has" : "s have"} crossed the API-only activation threshold`
    );
  }
  return evidence;
}

function buildGlobalAutopilotDecision(input: {
  policy: CapacityOptimizationPolicy;
  learning: CapacityLearningSnapshot;
  utilization: CapacitySourceUtilization[];
  metrics: CapacitySnapshot["metrics"];
}): CapacityAutopilotDecision {
  const primary = primaryAutopilotSource(input.policy, input.utilization);
  const mode = capacityAutopilotMode(input.policy);
  const paceConstrained = primary?.pace?.status === "overusing";
  const action: CapacityAutopilotDecision["action"] =
    paceConstrained
      ? "measure_then_decide"
      : input.policy.meaningfulTaskDefault === "existing_capacity_first"
      ? "use_existing_paid_capacity"
      : input.policy.meaningfulTaskDefault === "orchize_api_first"
        ? "use_orchize_api_route"
        : input.utilization.length
          ? "measure_then_decide"
          : "discover_capacity";
  const userEffort: CapacityAutopilotDecision["userEffort"] =
    action === "discover_capacity" ? "optional_setup" : "none";
  const summary =
    paceConstrained
      ? `Pacing-aware hybrid: reserve ${primary?.sourceName ?? "constrained paid AI capacity"} for high-value work and route routine tasks through the cheapest sufficient alternative.`
      : action === "use_existing_paid_capacity"
      ? `Meaningful covered work will default to ${primary?.sourceName ?? "existing paid AI capacity"} before incremental API spend.`
      : action === "use_orchize_api_route"
        ? "Meaningful work will default to Orchize API/local routing because current evidence does not justify spending a paid seat first."
        : action === "measure_then_decide"
          ? "Orchize will route work, observe outcomes, and adjust defaults automatically as evidence accumulates."
          : "Orchize can start in autopilot now; adding known AI seats or providers improves routing but usage math is not required.";
  return {
    stage: "global_capacity_policy",
    mode,
    action,
    userEffort,
    requiresManualUsageInput: false,
    sourceId: primary?.sourceId,
    sourceName: primary?.sourceName,
    provider: primary?.provider,
    confidence: input.learning.confidence,
    summary,
    rationale: input.policy.rationale,
    nextAction:
      primary?.pace?.recommendation ?? input.learning.nextAutomaticAction,
    evidence: [
      ...input.learning.evidence.slice(0, 5),
      ...(primary?.pace
        ? [
            `${Math.round(primary.pace.usageConsumedPercent * 100)}% used versus ${Math.round((primary.pace.elapsedPercent ?? 0) * 100)}% of the measured window elapsed`
          ]
        : []),
      `$${input.metrics.estimatedMonthlySavingsUsd.toFixed(4)} projected monthly savings currently measured`,
      `${input.metrics.adoptionScore}/100 adoption score from local observations`
    ],
    safeguards: autopilotSafeguards(input.policy)
  };
}

function buildTaskAutopilotDecision(
  advice: Omit<CapacityRouteAdvice, "autopilot">,
  taskSpec: TaskSpec,
  effortEstimate: EffortEstimate,
  routePlan: RoutePlan
): CapacityAutopilotDecision {
  const awareness = advice.subscriptionAwareness;
  const mode =
    advice.decision === "existing_capacity_first"
      ? "subscription_first"
      : advice.decision === "api_only_candidate" ||
          advice.decision === "orchize_api_only" ||
          advice.decision === "api_route"
        ? "api_first"
        : "learning";
  const action: CapacityAutopilotDecision["action"] =
    advice.decision === "existing_capacity_first"
      ? advice.routeCanExecuteProgrammatically
        ? "run_official_integration"
        : "package_human_handoff"
      : advice.decision === "measure_more"
        ? "measure_then_decide"
        : "use_orchize_api_route";
  const userEffort: CapacityAutopilotDecision["userEffort"] =
    action === "package_human_handoff"
      ? "handoff_required"
      : action === "run_official_integration"
        ? "approval_only"
        : "none";
  const source = advice.sourceDetails[0];
  const routeLabel = routePlan.models
    .map((model) => `${model.provider}:${model.id}`)
    .join(", ");
  const selectedSubscription = routePlan.cashCostBasis === "subscription_included" && routePlan.models.length > 0;
  const summary =
    action === "package_human_handoff"
      ? `Use ${advice.sourceNames[0] ?? "existing paid AI"} first for this meaningful task; Orchize packages the prompt and keeps the API route as fallback.`
      : action === "run_official_integration"
        ? `Run the approved ${advice.sourceNames[0] ?? "existing paid AI"} integration first, then fall back only if verification needs it.`
        : action === "measure_then_decide"
          ? "Use the cheapest executable route now and learn from the outcome."
          : `Use Orchize API/local routing for this task at an estimated $${routePlan.expectedCostUsd.toFixed(4)}.`;
  const nextAction =
    action === "package_human_handoff"
      ? "Prepare the handoff package automatically; the user only records the outcome if they want faster confidence."
      : action === "run_official_integration"
        ? "Run through the official integration and log outcome/cost automatically."
        : action === "measure_then_decide"
          ? "Execute the selected route and record result telemetry for future routing."
          : "Execute the selected API/local route and log cost, latency, model, and outcome.";
  return {
    stage: "pre_prompt_task_gate",
    mode,
    action,
    userEffort,
    requiresManualUsageInput: false,
    sourceId: awareness.sourceId ?? source?.sourceId,
    sourceName: awareness.sourceName ?? source?.sourceName,
    provider: awareness.provider ?? source?.provider,
    confidence: roundNumber(advice.confidence),
    summary: selectedSubscription ? advice.recommendedAction : summary,
    rationale: advice.rationale,
    nextAction: selectedSubscription ? advice.recommendedAction : nextAction,
    evidence: [
      `${taskSpec.domain}/${taskSpec.taskType} classified before prompt optimization`,
      `${effortEstimate.effortClass} effort and ${effortEstimate.meaningfulness} meaningfulness`,
      awareness.usageLeftSummary,
      routeLabel ? `${selectedSubscription ? "Selected" : "Fallback"} route: ${routeLabel}` : `Fallback strategy: ${routePlan.strategy}`,
      selectedSubscription ? "Subscription allowance, $0 additional API charges" : `Estimated API/local cost: $${routePlan.expectedCostUsd.toFixed(4)}`
    ].filter(Boolean),
    safeguards: autopilotSafeguards({
      apiOnlyQualificationWindowDays:
        awareness.apiOnlyQualificationWindowDays,
      minimumApiOnlyEvidenceSamples: 3,
      apiOnlyActivationWindowDays: 60,
      minimumApiOnlyActivationEvidenceSamples: 8
    })
  };
}

function capacityAutopilotMode(
  policy: CapacityOptimizationPolicy
): CapacityAutopilotDecision["mode"] {
  if (policy.meaningfulTaskDefault === "existing_capacity_first") {
    return "subscription_first";
  }
  if (policy.meaningfulTaskDefault === "orchize_api_first") {
    return "api_first";
  }
  return policy.recommendedDefault === "hybrid" ? "hybrid" : "learning";
}

function primaryAutopilotSource(
  policy: CapacityOptimizationPolicy,
  utilization: CapacitySourceUtilization[]
): CapacitySourceUtilization | undefined {
  const preferredIds = [
    ...policy.existingCapacitySourceIds,
    ...policy.apiOnlyActiveSourceIds,
    ...policy.apiOnlyCandidateSourceIds
  ];
  for (const id of preferredIds) {
    const source = utilization.find((item) => item.sourceId === id);
    if (source) return source;
  }
  return utilization[0];
}

function autopilotSafeguards(
  policy: Pick<
    CapacityOptimizationPolicy,
    | "apiOnlyQualificationWindowDays"
    | "minimumApiOnlyEvidenceSamples"
    | "apiOnlyActivationWindowDays"
    | "minimumApiOnlyActivationEvidenceSamples"
  >
): string[] {
  return [
    "Manual usage entry is never required for autopilot; it only improves confidence.",
    "Consumer SaaS quotas stay human-in-loop unless an official API, MCP server, extension bridge, or enterprise integration exists.",
    `API-only candidate status requires at least ${policy.minimumApiOnlyEvidenceSamples} economic samples over ${policy.apiOnlyQualificationWindowDays} days.`,
    `API-only default activation requires at least ${policy.minimumApiOnlyActivationEvidenceSamples} samples over ${policy.apiOnlyActivationWindowDays} days.`
  ];
}

function proofStatements(
  metrics: CapacitySnapshot["metrics"],
  sources: CapacitySource[],
  usage: CapacityUsageObservation[],
  gateway: GatewayUsageObservation[],
  policy: CapacityOptimizationPolicy
): CapacitySnapshot["proof"] {
  return [
    {
      claim: "Orchize can reduce avoidable API spend.",
      currentEvidence: gateway.length
        ? `It observed $${metrics.gatewaySpendUsd.toFixed(4)} of gateway/import spend in the last 30 days and matched $${metrics.estimatedApiDisplacementUsd.toFixed(4)} to existing paid capacity.`
        : "No 30-day API/gateway baseline has been imported yet.",
      requiredEvidence:
        "Import at least one billing window of API/tool usage, run shadow routing, and compare accepted outcomes before enforcing automatic routing.",
      scalableBecause:
        "The calculation is source-agnostic: each connector normalizes into the same capacity and usage observation schema."
    },
    {
      claim: "Orchize can drive adoption, not only savings.",
      currentEvidence: `${metrics.enabledSources} enabled source${metrics.enabledSources === 1 ? "" : "s"}, ${usage.length} observed uses, adoption score ${metrics.adoptionScore}/100.`,
      requiredEvidence:
        "Track accepted outputs, abandoned tasks, user corrections, and repeated use per seat or team.",
      scalableBecause:
        "Adoption scoring is computed from local observations and does not depend on a specific IDE or provider."
    },
    {
      claim: "The system scales beyond developers.",
      currentEvidence: `${sources.length} source${sources.length === 1 ? "" : "s"} cover ${metrics.coverageByTaskType.length} task categories across software, business, finance, research, operations, and general work.`,
      requiredEvidence:
        "Add task-specific benchmark suites and admin usage imports for business, finance, documents, spreadsheets, and research workflows.",
      scalableBecause:
        "Task types, domains, capacity sources, and providers are independent dimensions; new tools attach through interfaces instead of hard-coded UI paths."
    },
    {
      claim: "Meaningful tasks are routed before prompt optimization spend.",
      currentEvidence: `Current policy is ${policy.mode}; meaningful task default is ${policy.meaningfulTaskDefault}; confidence ${Math.round(policy.confidence * 100)}%.`,
      requiredEvidence:
        `Record effort estimates, outcomes, accepted work, remaining subscription capacity, and direct API equivalents over at least ${policy.apiOnlyQualificationWindowDays} days before recommending Orchize API-only.`,
      scalableBecause:
        "The policy is computed from normalized task effort, source utilization, and gateway observations, not from one vendor-specific plan."
    }
  ];
}

function sourceDisposition(input: {
  source: CapacitySource;
  matchingGateway: GatewayUsageObservation[];
  underusedCommitmentUsd: number;
  observedDirectApiCostUsd: number;
  usedRatio: number;
  sourceAgeDays: number;
  apiOnlyEvidenceSamples: number;
}): CapacitySourceDisposition {
  const {
    source,
    matchingGateway,
    underusedCommitmentUsd,
    observedDirectApiCostUsd,
    usedRatio,
    sourceAgeDays,
    apiOnlyEvidenceSamples
  } = input;
  if (!source.enabled) return "disabled";
  if (source.kind === "api_provider" || source.kind === "enterprise_gateway") {
    return "api_only";
  }
  if (source.kind === "local_model") return "prefer_existing_capacity";
  const hasEnoughEconomicSignal =
    apiOnlyEvidenceSamples >= MIN_API_ONLY_EVIDENCE_SAMPLES ||
    matchingGateway.filter((item) => item.totalCostUsd > 0).length >= 2;
  const hasEnoughTimeSignal =
    sourceAgeDays >= API_ONLY_QUALIFICATION_WINDOW_DAYS;
  const hasEnoughActivationTimeSignal =
    sourceAgeDays >= API_ONLY_ACTIVATION_WINDOW_DAYS;
  const hasEnoughActivationSignal =
    apiOnlyEvidenceSamples >= MIN_API_ONLY_ACTIVATION_EVIDENCE_SAMPLES;
  const apiLooksCheaper =
    observedDirectApiCostUsd > 0 &&
    observedDirectApiCostUsd < source.monthlyCostUsd * 0.5;
  const subscriptionIsUnderused =
    source.monthlyCostUsd > 0 &&
    (underusedCommitmentUsd >= source.monthlyCostUsd * 0.6 ||
      usedRatio <= 0.25);
  if (
    hasEnoughActivationTimeSignal &&
    hasEnoughActivationSignal &&
    apiLooksCheaper &&
    subscriptionIsUnderused
  ) {
    return "api_only";
  }
  if (
    hasEnoughTimeSignal &&
    hasEnoughEconomicSignal &&
    apiLooksCheaper &&
    subscriptionIsUnderused
  ) {
    return "api_only_candidate";
  }
  if (
    source.kind === "subscription_seat" ||
    source.kind === "bundled_tool" ||
    source.kind === "credit_pool"
  ) {
    return "prefer_existing_capacity";
  }
  return "measure_more";
}

function marginalCapacityCost(item: CapacitySourceUtilization): number {
  if (
    item.usageState === "known_available" ||
    item.usageState === "unknown_assumed_available" ||
    item.usageState === "unmetered_or_unlimited"
  ) {
    return 0;
  }
  return Math.max(
    0,
    item.averageSubscriptionCostUsd ?? item.equivalentSubscriptionCostUsd ?? 0
  );
}

function sourceDispositionRationale(
  source: CapacitySource,
  disposition: CapacitySourceDisposition,
  remainingUnits: number | undefined,
  usageState: CapacityUsageState,
  usageConfidence: CapacityUsageConfidence,
  underusedCommitmentUsd: number,
  observedDirectApiCostUsd: number,
  apiOnlyEvidenceSamples: number,
  sourceAgeDays: number
): string {
  if (disposition === "api_only_candidate") {
    return `API-equivalent spend is $${observedDirectApiCostUsd.toFixed(4)} while $${underusedCommitmentUsd.toFixed(2)} of ${source.name} appears unused across ${apiOnlyEvidenceSamples} samples and ${Math.floor(sourceAgeDays)} days; move toward Orchize API-only unless adoption or compliance improves.`;
  }
  if (
    disposition === "api_only" &&
    source.kind !== "api_provider" &&
    source.kind !== "enterprise_gateway"
  ) {
    return `${source.name} has crossed the Orchize API-only activation threshold: API-equivalent work is cheaper across ${apiOnlyEvidenceSamples} samples and ${Math.floor(sourceAgeDays)} days while the paid commitment remains underused.`;
  }
  if (disposition === "prefer_existing_capacity") {
    const remaining =
      usageState === "unmetered_or_unlimited"
        ? "it is unmetered or unlimited"
        : usageState === "unknown_assumed_available"
          ? "usage left is unknown, so Orchize assumes the already-paid commitment should be tried before incremental API spend"
          : remainingUnits === undefined
        ? "paid capacity is available"
        : `${remainingUnits} ${source.quotaUnit} remain`;
    const apiOnlyWait =
      source.monthlyCostUsd > 0 &&
      sourceAgeDays < API_ONLY_QUALIFICATION_WINDOW_DAYS
        ? ` API-only evaluation starts after ${API_ONLY_QUALIFICATION_WINDOW_DAYS} days of evidence.`
        : "";
    const confidenceNote =
      usageConfidence === "known"
        ? ""
        : " Manual or official usage sync can raise confidence, but is not required for autopilot.";
    return `Use ${source.name} first for meaningful covered tasks because ${remaining} and the commitment is already paid.${apiOnlyWait}${confidenceNote}`;
  }
  if (disposition === "api_only") {
    return `${source.name} is already an API/gateway source and can be used for Orchize-routed execution.`;
  }
  if (disposition === "disabled") return `${source.name} is disabled.`;
  return `Collect more usage and outcome data before changing the default for ${source.name}.`;
}

function optimizationRationale(input: {
  mode: CapacityOptimizationPolicy["mode"];
  existingCapacityCount: number;
  apiOnlyCandidateCount: number;
  apiOnlyActiveCount: number;
  apiSourceCount: number;
  paceConstrainedCount: number;
}): string {
  if (input.mode === "balanced" && input.paceConstrainedCount > 0) {
    return `${input.paceConstrainedCount} paid capacity source${input.paceConstrainedCount === 1 ? " is" : "s are"} ahead of its measured usage pace. Reserve constrained capacity for high-value work and use the cheapest sufficient route for routine tasks.`;
  }
  if (input.mode === "subscription_first") {
    return `${input.existingCapacityCount} paid capacity source${input.existingCapacityCount === 1 ? "" : "s"} should be used before incremental API spend for meaningful covered tasks.`;
  }
  if (input.mode === "orchize_api_only_candidate") {
    return `${input.apiOnlyCandidateCount} paid capacity source${input.apiOnlyCandidateCount === 1 ? " is" : "s are"} underused and appears more expensive than direct API equivalents.`;
  }
  if (input.mode === "orchize_api_only") {
    if (input.apiOnlyActiveCount > 0) {
      return `${input.apiOnlyActiveCount} paid capacity source${input.apiOnlyActiveCount === 1 ? " has" : "s have"} crossed the Orchize API-only activation threshold.`;
    }
    return `${input.apiSourceCount} API or gateway source${input.apiSourceCount === 1 ? "" : "s"} available and no better paid subscription capacity is currently measured.`;
  }
  return "Not enough measured capacity or API evidence exists; keep routing in measurement mode.";
}

function matchingCapacitySources(
  sources: CapacitySource[],
  observation: GatewayUsageObservation
): CapacitySource[] {
  return sources.filter(
    (source) =>
      source.kind !== "api_provider" &&
      source.enabled &&
      sourceCoversTask(source, observation.taskType, observation.domain)
  );
}

function sourceCoversTask(
  source: CapacitySource,
  taskType: TaskType,
  domain: TaskDomain,
  privacyClass: PrivacyClass = "workspace"
): boolean {
  const coversTask =
    source.allowedTaskTypes.length === 0 ||
    source.allowedTaskTypes.includes(taskType);
  const coversDomain =
    source.domains.length === 0 ||
    source.domains.includes("general") ||
    domain === "general" ||
    source.domains.includes(domain);
  const coversPrivacy =
    PRIVACY_RANK[source.privacyClass] >= PRIVACY_RANK[privacyClass];
  return coversTask && coversDomain && coversPrivacy;
}

function orchizeProductIdentity(
  sources: CapacitySource[]
): OrchizeProductIdentity {
  const envEdition = String(process.env.ORCHIZE_EDITION ?? "").toLowerCase();
  const enterprise =
    envEdition === "enterprise" ||
    sources.some(
      (source) =>
        source.kind === "enterprise_gateway" ||
        source.paidBy === "team" ||
        source.paidBy === "employer"
    );
  return {
    name: "Orchize.ai",
    edition: enterprise ? "enterprise" : "user",
    tierLabel: enterprise ? "Orchize Enterprise" : "Orchize User"
  };
}

function isCodexSubscriptionSource(source: CapacitySource): boolean {
  if (source.metadata?.integrationId === "google_ai_plan_status") return false;
  if (source.metadata?.integrationId === "codex_app_server_status") return true;
  if (source.id === "capacity:chatgpt-plus") return true;
  if (source.provider?.toLowerCase() !== "openai") return false;
  if (source.kind !== "subscription_seat" && source.kind !== "bundled_tool") {
    return false;
  }
  return /codex|chatgpt/i.test(`${source.name} ${source.planName ?? ""}`);
}

function isGoogleAiSubscriptionSource(source: CapacitySource): boolean {
  if (source.metadata?.integrationId === "google_ai_plan_status") return true;
  if (source.id === "capacity:google-ai-pro") return true;
  return source.metadata?.executionProvider === "antigravity";
}

function humanPlanName(planType: string | undefined): string {
  if (!planType) return "ChatGPT subscription";
  return planType
    .split("_")
    .filter(Boolean)
    .map((part) => `${part[0]?.toUpperCase() ?? ""}${part.slice(1)}`)
    .join(" ");
}

function usageBySource(
  usage: CapacityUsageObservation[]
): Map<string, CapacityUsageObservation[]> {
  return groupBy(usage, (item) => item.sourceId);
}

function underusedCommitment(
  source: CapacitySource,
  usage: CapacityUsageObservation[] | undefined
): number {
  if (!source.enabled || source.monthlyCostUsd <= 0) return 0;
  const observed = usage ?? [];
  const unitsUsed = sum(observed.map((item) => item.unitsUsed));
  if (source.monthlyQuota && source.monthlyQuota > 0) {
    return source.monthlyCostUsd * Math.max(0, 1 - unitsUsed / source.monthlyQuota);
  }
  if (isUnknownQuotaMeaningfulTaskSource(source)) {
    return (
      source.monthlyCostUsd *
      Math.max(0, 1 - unitsUsed / UNKNOWN_QUOTA_EXPECTED_MONTHLY_TASKS)
    );
  }
  return observed.length ? 0 : source.monthlyCostUsd;
}

function isUnknownQuotaMeaningfulTaskSource(source: CapacitySource): boolean {
  return (
    source.monthlyQuota === undefined &&
    source.monthlyCostUsd > 0 &&
    (source.kind === "subscription_seat" ||
      source.kind === "bundled_tool" ||
      source.kind === "credit_pool") &&
    (source.quotaUnit === "tasks" ||
      source.quotaUnit === "requests" ||
      source.quotaUnit === "credits")
  );
}

function adoptionScore(
  sources: CapacitySource[],
  sourceUsage: Map<string, CapacityUsageObservation[]>,
  utilization: CapacitySourceUtilization[]
): number {
  if (!sources.length) return 0;
  const scores = sources.map((source) => {
    const measured = utilization.find((item) => item.sourceId === source.id);
    if (
      measured?.usageLeftSource === "codex_status" ||
      measured?.usageLeftSource === "google_ai_status"
    ) {
      return clamp(measured.usedRatio ?? 0, 0, 1);
    }
    const usage = sourceUsage.get(source.id) ?? [];
    if (source.monthlyQuota && source.monthlyQuota > 0) {
      return clamp(sum(usage.map((item) => item.unitsUsed)) / source.monthlyQuota, 0, 1);
    }
    return usage.length ? 0.75 : 0;
  });
  return Math.round((sum(scores) / scores.length) * 100);
}

function duplicateSourceSavings(sources: CapacitySource[]): number {
  return sum(
    duplicateGroups(sources).map((group) => {
      const total = sum(group.map((source) => source.monthlyCostUsd));
      return total - Math.max(...group.map((source) => source.monthlyCostUsd));
    })
  );
}

function duplicateGroups(sources: CapacitySource[]): CapacitySource[][] {
  return [...groupBy(
    sources.filter(
      (source) =>
        source.enabled &&
        source.monthlyCostUsd > 0 &&
        source.kind !== "api_provider" &&
        Boolean(source.provider)
    ),
    (source) => `${source.provider}\t${source.kind}`
  ).values()].filter((group) => group.length > 1);
}

function amortizedCost(source: CapacitySource, unitsUsed: number): number {
  if (source.monthlyQuota && source.monthlyQuota > 0) {
    return (source.monthlyCostUsd / source.monthlyQuota) * unitsUsed;
  }
  return 0;
}

function apiEquivalentCost(
  source: CapacitySource,
  input: RuntimeCapacityOutcome
): number | undefined {
  if (
    source.kind === "api_provider" &&
    input.actualCostUsd !== undefined &&
    Number.isFinite(input.actualCostUsd)
  ) {
    return roundMoney(Math.max(0, input.actualCostUsd));
  }
  const pricing = source.metadata?.apiEquivalentPricing;
  if (!pricing || typeof pricing !== "object" || Array.isArray(pricing)) {
    return undefined;
  }
  const values = pricing as Record<string, unknown>;
  const inputRate = finiteNonnegative(values.inputPerMillionUsd);
  const cachedRate = finiteNonnegative(values.cachedInputPerMillionUsd);
  const outputRate = finiteNonnegative(values.outputPerMillionUsd);
  if (inputRate === undefined || outputRate === undefined) return undefined;
  const cachedTokens = Math.min(
    Math.max(0, input.cachedInputTokens),
    Math.max(0, input.inputTokens)
  );
  const uncachedTokens = Math.max(0, input.inputTokens - cachedTokens);
  return roundMoney(
    (uncachedTokens / 1_000_000) * inputRate +
      (cachedTokens / 1_000_000) * (cachedRate ?? inputRate) +
      (Math.max(0, input.outputTokens) / 1_000_000) * outputRate
  );
}

function finiteNonnegative(value: unknown): number | undefined {
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : undefined;
}

function clonePreset(preset: CapacityPreset): CapacityPreset {
  return {
    ...preset,
    source: {
      ...preset.source,
      allowedTaskTypes: [...preset.source.allowedTaskTypes],
      domains: [...preset.source.domains],
      metadata:
        preset.source.metadata && typeof preset.source.metadata === "object"
          ? { ...preset.source.metadata }
          : undefined
    }
  };
}

function defaultSourceName(
  kind: CapacitySourceKind | undefined,
  provider: string | undefined
): string {
  return provider ? `${provider} capacity` : `${kind ?? "AI"} capacity`;
}

function validTaskTypes(value: unknown): TaskType[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const accepted = value.filter(validTaskType);
  return accepted.length ? accepted : undefined;
}

function validTaskType(value: unknown): TaskType | undefined {
  return typeof value === "string" &&
    (TASK_TYPES as readonly string[]).includes(value)
    ? (value as TaskType)
    : undefined;
}

function validDomains(value: unknown): TaskDomain[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const accepted = value.filter(validDomain);
  return accepted.length ? accepted : undefined;
}

function validDomain(value: unknown): TaskDomain | undefined {
  return typeof value === "string" && (DOMAINS as readonly string[]).includes(value)
    ? (value as TaskDomain)
    : undefined;
}

function validQuotaUnit(value: unknown): CapacityQuotaUnit | undefined {
  return typeof value === "string" &&
    (QUOTA_UNITS as readonly string[]).includes(value)
    ? (value as CapacityQuotaUnit)
    : undefined;
}

function validSourceKind(value: unknown): CapacitySourceKind | undefined {
  return typeof value === "string" &&
    (SOURCE_KINDS as readonly string[]).includes(value)
    ? (value as CapacitySourceKind)
    : undefined;
}

function validIntegrationMode(
  value: unknown
): CapacityIntegrationMode | undefined {
  return typeof value === "string" &&
    (INTEGRATION_MODES as readonly string[]).includes(value)
    ? (value as CapacityIntegrationMode)
    : undefined;
}

function validResetDay(value: unknown): number | undefined {
  const numeric = Number(value);
  return Number.isFinite(numeric) && numeric >= 1 && numeric <= 31
    ? Math.round(numeric)
    : undefined;
}

function validTimestamp(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const time = new Date(value).getTime();
  return Number.isFinite(time) ? new Date(time).toISOString() : undefined;
}

function validOutcome(
  value: unknown
): CapacityUsageObservation["outcome"] | undefined {
  return value === "accepted" ||
    value === "completed" ||
    value === "rejected" ||
    value === "abandoned" ||
    value === "unknown"
    ? value
    : undefined;
}

function finitePositive(value: unknown): number | undefined {
  const numeric = Number(value);
  return Number.isFinite(numeric) && numeric > 0 ? numeric : undefined;
}

function stringOrUndefined(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

function withinLastDays(timestamp: string, days: number): boolean {
  const value = new Date(timestamp).getTime();
  return Number.isFinite(value) && value >= Date.now() - days * 24 * 60 * 60 * 1000;
}

function daysSince(timestamp: string): number {
  const value = new Date(timestamp).getTime();
  if (!Number.isFinite(value)) return 0;
  return Math.max(0, (Date.now() - value) / (24 * 60 * 60 * 1000));
}

function addDays(timestamp: string, days: number): string | undefined {
  const value = new Date(timestamp).getTime();
  if (!Number.isFinite(value)) return undefined;
  return new Date(value + days * 24 * 60 * 60 * 1000).toISOString();
}

function isExecutableGatewayObservation(
  observation: GatewayUsageObservation
): boolean {
  return observation.status !== "failed" && !isPreSpendGatewayObservation(observation);
}

function isPreSpendGatewayObservation(
  observation: GatewayUsageObservation
): boolean {
  return (
    observation.source === "route_preview" ||
    observation.source === "pre_prompt_estimate"
  );
}

function taskList(tasks: TaskType[]): string {
  return tasks.slice(0, 3).join(", ") || "high-value";
}

function roundMoney(value: number): number {
  return Math.round((Number.isFinite(value) ? value : 0) * 10_000) / 10_000;
}

function roundNumber(value: number): number {
  return Math.round((Number.isFinite(value) ? value : 0) * 100) / 100;
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, Number.isFinite(value) ? value : min));
}

function sum(values: number[]): number {
  return values.reduce((total, value) => total + value, 0);
}

function groupBy<T>(
  values: T[],
  key: (value: T) => string
): Map<string, T[]> {
  const groups = new Map<string, T[]>();
  for (const value of values) {
    const group = key(value);
    groups.set(group, [...(groups.get(group) ?? []), value]);
  }
  return groups;
}

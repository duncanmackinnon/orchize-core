import type {
  ContextTransformMode,
  FusionPanel,
  ModelDescriptor,
  ModelProfileRole,
  ModelReference,
  TaskType
} from "@orchize/contracts";
import path from "node:path";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { openAiOfficialModelProfile } from "./providers/openai-model-catalog.js";
import { lookupModelPricing } from "./providers/pricing-snapshots.js";
import { responseCacheOptionsFromEnv, type ResponseCacheOptions } from "./runtime/response-cache.js";

const VALID_TENANT_ID =
  /^[A-Za-z0-9](?:[A-Za-z0-9_-]|(?:\.[A-Za-z0-9_-])){0,63}$/;

export function validateTenantId(tenantId: string): string {
  const normalized = tenantId.trim();
  if (!VALID_TENANT_ID.test(normalized)) {
    throw new Error(
      "Invalid tenantId: expected 1-64 alphanumeric characters with '-', '_', or single '.' separators."
    );
  }
  return normalized;
}

export function resolveTenantDataDir(
  tenantId: string,
  baseDir?: string
): string {
  const validTenant = validateTenantId(tenantId);
  const root = path.resolve(baseDir ?? path.join(homedir(), ".orchize"));
  return path.join(root, "users", validTenant);
}

export const PROVIDER_IDS = [
  "mock",
  "codex",
  "antigravity",
  "claude",
  "openrouter",
  "openai",
  "anthropic",
  "google",
  "local"
] as const;

export type ProviderId = (typeof PROVIDER_IDS)[number];

export interface RouterConfig {
  host: string;
  port: number;
  mobileToken: string;
  defaultProvider: ProviderId;
  tenantId?: string;
  dataDir: string;
  mobileRoot: string;
  runtimeDir: string;
  defaultWorkspacePath?: string;
  maxTaskBudgetUsd: number;
  spendLimits: {
    dailyUsd: number;
    monthlyUsd: number;
  };
  models: {
    cheap: string;
    mid: string;
    frontier: string;
    judge: string;
  };
  completionModel?: string;
  modelProviders?: Partial<Record<ModelProfileRole, ProviderId>>;
  modelCatalog?: ModelDescriptor[];
  optimization?: {
    contextMode: ContextTransformMode;
    toolSelectionEnabled: boolean;
    maxModelTools: number;
  };
  /** Exact-response reuse for repeated prompt-only requests; see runtime/response-cache.ts. */
  responseCache?: ResponseCacheOptions;
  benchmarkEconomics?: {
    /** Blended power and hardware assumption for local benchmark wall time. */
    localComputeUsdPerHour: number;
  };
}

export function readConfig(args = process.argv.slice(2)): RouterConfig {
  const flags = new Map<string, string>();
  for (let index = 0; index < args.length; index += 2) {
    const key = args[index];
    const value = args[index + 1];
    if (key?.startsWith("--") && value) {
      flags.set(key.slice(2), value);
    }
  }

  const runtimeDir =
    process.env.ALTCANVAS_RUNTIME_DIR ??
    path.dirname(path.resolve(process.argv[1] ?? "."));
  const defaultProvider =
    parseProvider(process.env.ALTCANVAS_DEFAULT_PROVIDER) ??
    detectConfiguredProvider() ??
    "mock";
  const modelRefs = readModelReferences(defaultProvider);

  const rawTenantId =
    flags.get("tenant-id") ?? process.env.ALTCANVAS_TENANT_ID;
  const tenantId =
    rawTenantId && rawTenantId.trim().length > 0
      ? validateTenantId(rawTenantId)
      : undefined;

  const config: RouterConfig = {
    host: flags.get("host") ?? process.env.ALTCANVAS_HOST ?? "127.0.0.1",
    port: Number(flags.get("port") ?? process.env.ALTCANVAS_PORT ?? 43110),
    mobileToken:
      flags.get("token") ??
      process.env.ALTCANVAS_MOBILE_TOKEN ??
      "orchize-local",
    defaultProvider,
    ...(tenantId ? { tenantId } : {}),
    dataDir:
      flags.get("data-dir") ??
      process.env.ALTCANVAS_DATA_DIR ??
      (tenantId
        ? resolveTenantDataDir(tenantId, process.env.ALTCANVAS_USERS_ROOT)
        : path.resolve(process.cwd(), ".altcanvas")),
    mobileRoot: resolveMobileRoot(flags.get("mobile-root")),
    runtimeDir,
    defaultWorkspacePath:
      flags.get("workspace") ??
      process.env.ALTCANVAS_WORKSPACE_PATH ??
      undefined,
    maxTaskBudgetUsd: Number(
      process.env.ALTCANVAS_MAX_TASK_BUDGET_USD ?? 0.5
    ),
    spendLimits: {
      dailyUsd: Number(process.env.ALTCANVAS_DAILY_BUDGET_USD ?? 5),
      monthlyUsd: Number(process.env.ALTCANVAS_MONTHLY_BUDGET_USD ?? 100)
    },
    models: {
      cheap: modelRefs.cheap.id,
      mid: modelRefs.mid.id,
      frontier: modelRefs.frontier.id,
      judge: modelRefs.judge.id
    },
    completionModel: modelRefs.completion.id,
    optimization: {
      contextMode: parseContextTransformMode(
        process.env.ALTCANVAS_CONTEXT_OPTIMIZATION
      ),
      toolSelectionEnabled: parseEnabled(
        process.env.ALTCANVAS_TOOL_SELECTION,
        true
      ),
      maxModelTools: boundedInteger(
        process.env.ALTCANVAS_MAX_MODEL_TOOLS,
        10,
        4,
        20
      )
    },
    responseCache: responseCacheOptionsFromEnv(),
    benchmarkEconomics: {
      localComputeUsdPerHour: boundedNumber(
        process.env.ALTCANVAS_LOCAL_COMPUTE_USD_PER_HOUR,
        0.1,
        0.0001,
        100
      )
    },
    modelProviders: Object.fromEntries(
      Object.entries(modelRefs)
        .filter(([, ref]) => ref.provider)
        .map(([role, ref]) => [role, ref.provider])
    ) as Partial<Record<ModelProfileRole, ProviderId>>
  };
  config.modelCatalog = buildModelCatalog(config, modelRefs);
  return config;
}

function parseContextTransformMode(
  value: string | undefined
): ContextTransformMode {
  const normalized = value?.trim().toLowerCase();
  if (normalized === "off" || normalized === "observe") return normalized;
  return "apply";
}

function parseEnabled(value: string | undefined, fallback: boolean): boolean {
  if (value === undefined) return fallback;
  return !["0", "false", "off", "no"].includes(value.trim().toLowerCase());
}

function boundedInteger(
  value: string | undefined,
  fallback: number,
  minimum: number,
  maximum: number
): number {
  const parsed = Number(value ?? fallback);
  if (!Number.isFinite(parsed)) return fallback;
  return Math.min(maximum, Math.max(minimum, Math.round(parsed)));
}

function boundedNumber(
  value: string | undefined,
  fallback: number,
  minimum: number,
  maximum: number
): number {
  const parsed = Number(value ?? fallback);
  if (!Number.isFinite(parsed)) return fallback;
  return Math.min(maximum, Math.max(minimum, parsed));
}

function resolveMobileRoot(flagValue?: string): string {
  if (flagValue) return path.resolve(flagValue);
  if (process.env.ALTCANVAS_MOBILE_ROOT) return path.resolve(process.env.ALTCANVAS_MOBILE_ROOT);
  const candidates = [
    path.resolve(process.cwd(), "packages/mobile/dist"),
    path.resolve(process.cwd(), "packages/mobile/src"),
    path.resolve(process.cwd(), "../mobile/dist"),
    path.resolve(process.cwd(), "../mobile/src"),
    path.resolve(process.cwd(), "mobile/dist"),
    path.resolve(process.cwd(), "mobile/src")
  ];
  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate;
  }
  return path.resolve(process.cwd(), "packages/mobile/dist");
}

function parseProvider(
  value: string | undefined
): ProviderId | undefined {
  if (PROVIDER_IDS.includes(value as ProviderId) && value !== "mock") {
    return value as ProviderId;
  }
  return value === "mock" ? "mock" : undefined;
}

function detectConfiguredProvider(): ProviderId | undefined {
  if (process.env.OPENROUTER_API_KEY) return "openrouter";
  if (process.env.OPENAI_API_KEY) return "openai";
  if (process.env.ANTHROPIC_API_KEY) return "anthropic";
  if (process.env.GOOGLE_API_KEY) return "google";
  if (process.env.ALTCANVAS_LOCAL_MODEL_URL) return "local";
  return undefined;
}

export function parseModelReference(
  value: string,
  fallbackProvider?: ProviderId
): { id: string; provider?: ProviderId } {
  const trimmed = value.trim();
  const separator = trimmed.indexOf(":");
  if (separator > 0) {
    const maybeProvider = trimmed.slice(0, separator);
    const id = trimmed.slice(separator + 1);
    if (PROVIDER_IDS.includes(maybeProvider as ProviderId) && id) {
      return { id, provider: maybeProvider as ProviderId };
    }
  }
  return { id: trimmed, provider: fallbackProvider };
}

export function modelReferenceValue(
  ref: Pick<ModelReference, "id" | "provider">
): string {
  return ref.provider ? `${ref.provider}:${ref.id}` : ref.id;
}

export function defaultModelReferences(
  config: RouterConfig
): Record<ModelProfileRole, ModelReference> {
  return {
    cheap: modelReference("cheap", config.models.cheap, config),
    mid: modelReference("mid", config.models.mid, config),
    frontier: modelReference("frontier", config.models.frontier, config),
    judge: modelReference("judge", config.models.judge, config),
    completion: modelReference(
      "completion",
      config.completionModel ?? config.models.cheap,
      config
    )
  };
}

export function providerForConfiguredModel(
  config: RouterConfig,
  modelId: string
): ProviderId | undefined {
  const entries: Array<[ModelProfileRole, string | undefined]> = [
    ["cheap", config.models.cheap],
    ["mid", config.models.mid],
    ["frontier", config.models.frontier],
    ["judge", config.models.judge],
    ["completion", config.completionModel]
  ];
  for (const [role, id] of entries) {
    if (id === modelId && config.modelProviders?.[role]) {
      return config.modelProviders[role];
    }
  }
  const parsed = parseModelReference(modelId);
  return parsed.provider;
}

export function modelsForProvider(
  config: RouterConfig,
  provider: ProviderId
): string[] {
  return [
    config.models.cheap,
    config.models.mid,
    config.models.frontier,
    config.models.judge,
    config.completionModel
  ]
    .filter((model): model is string => Boolean(model))
    .filter((model) => providerForConfiguredModel(config, model) === provider)
    .filter((model, index, all) => all.indexOf(model) === index);
}

export function defaultPanels(config: RouterConfig): FusionPanel[] {
  const allCodeTasks: TaskType[] = [
    "code_editing",
    "bug_fixing",
    "test_repair",
    "refactoring",
    "review_judging"
  ];

  const cheapCodeModels = distinctModelReferences(config, [
    ["cheap", config.models.cheap],
    ["mid", config.models.mid]
  ]);

  return [
    {
      id: "cheap-code-fusion",
      name: "Cheap coding fusion",
      models: cheapCodeModels,
      judgeModel: config.models.judge,
      synthesisModel: config.models.cheap,
      maxBudgetUsd: Math.min(0.12, config.maxTaskBudgetUsd),
      allowedTaskTypes: allCodeTasks,
      enabled: cheapCodeModels.length >= 2,
      origin: "configured"
    },
    {
      id: "mid-reasoning-fusion",
      name: "Mid reasoning fusion",
      models: [config.models.cheap, config.models.mid],
      judgeModel: config.models.judge,
      synthesisModel: config.models.mid,
      maxBudgetUsd: Math.min(0.35, config.maxTaskBudgetUsd),
      allowedTaskTypes: [
        "planning",
        "repo_qa",
        "long_context_synthesis",
        "refactoring",
        "business_analysis",
        "financial_analysis",
        "research_synthesis",
        "document_work",
        "spreadsheet_analysis"
      ],
      enabled: true,
      origin: "configured"
    },
    {
      id: "frontier-review-fusion",
      name: "Frontier review fusion",
      models: [config.models.mid, config.models.frontier],
      judgeModel: config.models.frontier,
      synthesisModel: config.models.frontier,
      maxBudgetUsd: config.maxTaskBudgetUsd,
      allowedTaskTypes: ["review_judging", "bug_fixing", "refactoring"],
      enabled: false,
      origin: "configured"
    }
  ];
}

function distinctModelReferences(
  config: RouterConfig,
  values: Array<[ModelProfileRole, string]>
): string[] {
  const seen = new Set<string>();
  const result: string[] = [];
  for (const [role, id] of values) {
    const provider = config.modelProviders?.[role] ?? providerForConfiguredModel(config, id);
    const reference = provider ? `${provider}:${id}` : id;
    if (seen.has(reference)) continue;
    seen.add(reference);
    result.push(reference);
  }
  return result;
}

function readModelReferences(
  defaultProvider: ProviderId
): Record<ModelProfileRole, ModelReference> {
  const roles: ModelProfileRole[] = [
    "cheap",
    "mid",
    "frontier",
    "judge",
    "completion"
  ];
  return Object.fromEntries(
    roles.map((role) => {
      const envName = `ALTCANVAS_${role.toUpperCase()}_MODEL`;
      const providerEnvName = `ALTCANVAS_${role.toUpperCase()}_MODEL_PROVIDER`;
      const configured = process.env[envName]?.trim();
      const raw =
        configured ||
        defaultModelFor(defaultProvider, role);
      const explicitProvider = parseProviderValue(process.env[providerEnvName]);
      const parsed = parseModelReference(raw, explicitProvider);
      return [
        role,
        {
          role,
          id: parsed.id,
          provider: parsed.provider,
          label: roleLabel(role),
          source: configured ? "env" : "default"
        } satisfies ModelReference
      ];
    })
  ) as Record<ModelProfileRole, ModelReference>;
}

function defaultModelFor(provider: ProviderId, role: ModelProfileRole): string {
  if (provider === "mock") {
    if (role === "frontier") return "frontier";
    if (role === "mid") return "mid";
    return "cheap";
  }
  if (provider === "codex") return "codex:codex-subscription-auto";
  if (provider === "claude") return "claude:claude-subscription-auto";
  if (provider === "antigravity") {
    if (role === "frontier" || role === "mid") {
      return "antigravity:gemini-3.1-pro-preview";
    }
    if (role === "judge") return "antigravity:gemini-3.6-flash";
    return "antigravity:gemini-3.1-flash-lite";
  }
  if (provider === "openai") {
    if (role === "frontier") return "openai:gpt-5.6-sol";
    if (role === "mid" || role === "judge") return "openai:gpt-5.6-terra";
    return "openai:gpt-5.6-luna";
  }
  if (provider === "openrouter") {
    if (role === "frontier") return "openrouter:openai/gpt-5.6-sol";
    if (role === "mid") return "openrouter:moonshotai/kimi-k2.7-code";
    if (role === "judge") return "openrouter:openai/gpt-5.6-terra";
    return "openrouter:google/gemini-3.1-flash-lite";
  }
  if (provider === "google") {
    if (role === "frontier" || role === "mid") {
      return "google:gemini-3.1-pro-preview";
    }
    if (role === "judge") return "google:gemini-3-flash-preview";
    return "google:gemini-3.1-flash-lite";
  }
  if (provider === "anthropic") {
    if (role === "frontier") return "anthropic:claude-fable-5";
    if (role === "mid" || role === "judge") return "anthropic:claude-sonnet-5";
    return "anthropic:claude-haiku-4.5";
  }
  return `local:${
    process.env.ALTCANVAS_LOCAL_MODEL?.trim() ||
    "orchize-qwen3.5-4b:q4_k_m"
  }`;
}

function parseProviderValue(value: string | undefined): ProviderId | undefined {
  return PROVIDER_IDS.includes(value as ProviderId)
    ? (value as ProviderId)
    : undefined;
}

function modelReference(
  role: ModelProfileRole,
  id: string,
  config: RouterConfig
): ModelReference {
  return {
    role,
    id,
    provider: config.modelProviders?.[role],
    label: roleLabel(role),
    source: "settings"
  };
}

function roleLabel(role: ModelProfileRole): string {
  switch (role) {
    case "cheap":
      return "Cheap / fast";
    case "mid":
      return "Mid reasoning";
    case "frontier":
      return "Frontier";
    case "judge":
      return "Judge";
    case "completion":
      return "Inline completion";
  }
}

function buildModelCatalog(
  config: RouterConfig,
  refs: Record<ModelProfileRole, ModelReference>
): ModelDescriptor[] {
  const descriptors = [
    ...builtinModelCatalog(),
    ...Object.values(refs).map((ref) => descriptorFromReference(ref, config)),
    ...parseCatalogJson()
  ];
  const deduped = new Map<string, ModelDescriptor>();
  for (const descriptor of descriptors) {
    deduped.set(`${descriptor.provider}:${descriptor.id}`, descriptor);
  }
  return [...deduped.values()];
}

function descriptorFromReference(
  ref: ModelReference,
  config: RouterConfig
): ModelDescriptor {
  const provider = ref.provider ?? config.defaultProvider;
  const builtIn = builtinModelCatalog().find(
    (model) => model.id === ref.id && model.provider === provider
  );
  if (builtIn) {
    return {
      ...builtIn,
      metadata: {
        ...(builtIn.metadata ?? {}),
        configuredRoles: [
          ...new Set([
            ...((builtIn.metadata?.configuredRoles as string[] | undefined) ??
              []),
            ref.role
          ])
        ]
      }
    };
  }
  return {
    id: ref.id,
    provider,
    displayName: `${ref.label}: ${ref.id}`,
    capabilities: {
      chat: true,
      tools: provider !== "local" || ref.role !== "completion",
      reasoning: ref.role !== "completion",
      vision: false,
      embeddings: false,
      fim:
        provider === "openai" || provider === "local" || provider === "mock",
      structuredOutput: true
    },
    contextWindow: provider === "local" ? 32_000 : 128_000,
    maxOutputTokens: 16_000,
    privacyClass: provider === "local" || provider === "mock" ? "workspace" : "confidential",
    pricing: { inputPerMillionUsd: 0, outputPerMillionUsd: 0 },
    health: healthy(),
    enabled: true,
    metadata: { configuredRoles: [ref.role], source: ref.source }
  };
}

function builtinModelCatalog(): ModelDescriptor[] {
  return [
    descriptor("openai", "gpt-5.6-sol", "OpenAI GPT-5.6 Sol", {
      reasoning: true,
      vision: true,
      contextWindow: 1_050_000,
      maxOutputTokens: 128_000,
      supportedReasoningEfforts: [
        "none", "minimal", "low", "medium", "high", "xhigh", "max"
      ]
    }),
    descriptor("openai", "gpt-5.6-terra", "OpenAI GPT-5.6 Terra", {
      reasoning: true,
      vision: true,
      contextWindow: 1_050_000,
      maxOutputTokens: 128_000,
      supportedReasoningEfforts: [
        "none", "minimal", "low", "medium", "high", "xhigh", "max"
      ]
    }),
    descriptor("openai", "gpt-5.6-luna", "OpenAI GPT-5.6 Luna", {
      reasoning: true,
      vision: true,
      contextWindow: 1_050_000,
      maxOutputTokens: 128_000,
      supportedReasoningEfforts: [
        "none", "minimal", "low", "medium", "high", "xhigh", "max"
      ]
    }),
    descriptor(
      "openrouter",
      "openai/gpt-5.6-sol",
      "OpenRouter · OpenAI GPT-5.6 Sol",
      {
        reasoning: true,
        vision: true,
        contextWindow: 1_050_000,
        maxOutputTokens: 128_000,
        supportedReasoningEfforts: [
          "none", "minimal", "low", "medium", "high", "xhigh", "max"
        ]
      }
    ),
    descriptor(
      "openrouter",
      "openai/gpt-5.6-terra",
      "OpenRouter · OpenAI GPT-5.6 Terra",
      {
        reasoning: true,
        vision: true,
        contextWindow: 1_050_000,
        maxOutputTokens: 128_000,
        supportedReasoningEfforts: [
          "none", "minimal", "low", "medium", "high", "xhigh", "max"
        ]
      }
    ),
    descriptor(
      "openrouter",
      "openai/gpt-5.6-luna",
      "OpenRouter · OpenAI GPT-5.6 Luna",
      {
        reasoning: true,
        vision: true,
        contextWindow: 1_050_000,
        maxOutputTokens: 128_000,
        supportedReasoningEfforts: [
          "none", "minimal", "low", "medium", "high", "xhigh", "max"
        ]
      }
    ),
    descriptor(
      "openrouter",
      "moonshotai/kimi-k3",
      "OpenRouter · Kimi K3",
      {
        reasoning: true,
        vision: true,
        contextWindow: 1_048_576,
        maxOutputTokens: 262_144,
        supportedReasoningEfforts: ["low", "high", "max"]
      }
    ),
    descriptor(
      "openrouter",
      "x-ai/grok-4.5",
      "OpenRouter · Grok 4.5",
      {
        reasoning: true,
        vision: true,
        contextWindow: 500_000,
        maxOutputTokens: 64_000,
        supportedReasoningEfforts: ["low", "medium", "high"]
      }
    ),
    descriptor(
      "openrouter",
      "google/gemini-3.6-flash",
      "OpenRouter · Gemini 3.6 Flash",
      {
        reasoning: true,
        vision: true,
        contextWindow: 1_048_576,
        maxOutputTokens: 65_536,
        supportedReasoningEfforts: ["minimal", "low", "medium", "high"]
      }
    ),
    descriptor(
      "openrouter",
      "google/gemini-3.1-flash-lite",
      "OpenRouter · Gemini 3.1 Flash Lite",
      {
        reasoning: true,
        vision: true,
        contextWindow: 1_048_576,
        maxOutputTokens: 64_000,
        supportedReasoningEfforts: ["minimal", "low", "medium", "high"]
      }
    ),
    descriptor(
      "openrouter",
      "anthropic/claude-fable-5",
      "OpenRouter · Claude Fable 5",
      {
        reasoning: true,
        vision: true,
        contextWindow: 1_000_000,
        maxOutputTokens: 128_000,
        supportedReasoningEfforts: ["low", "medium", "high", "xhigh", "max"]
      }
    ),
    descriptor("google", "gemini-3.6-flash", "Gemini 3.6 Flash", {
      reasoning: true,
      vision: true,
      contextWindow: 1_048_576,
      maxOutputTokens: 65_536,
      supportedReasoningEfforts: ["minimal", "low", "medium", "high"]
    }),
    descriptor("google", "gemini-3.1-pro-preview", "Gemini 3.1 Pro Preview", {
      reasoning: true,
      vision: true,
      contextWindow: 1_000_000,
      maxOutputTokens: 64_000,
      supportedReasoningEfforts: ["minimal", "low", "medium", "high"]
    }),
    descriptor("google", "gemini-3-flash-preview", "Gemini 3 Flash Preview", {
      reasoning: true,
      vision: true,
      contextWindow: 1_000_000,
      maxOutputTokens: 64_000,
      supportedReasoningEfforts: ["minimal", "low", "medium", "high"]
    }),
    descriptor("google", "gemini-3.1-flash-lite", "Gemini 3.1 Flash Lite", {
      reasoning: true,
      vision: true,
      contextWindow: 1_000_000,
      maxOutputTokens: 64_000,
      supportedReasoningEfforts: ["minimal", "low", "medium", "high"]
    }),
    descriptor("anthropic", "claude-fable-5", "Claude Fable 5", {
      reasoning: true,
      vision: true,
      contextWindow: 1_000_000,
      maxOutputTokens: 128_000,
      supportedReasoningEfforts: ["low", "medium", "high", "xhigh", "max"]
    }),
    descriptor("anthropic", "claude-opus-4-8", "Claude Opus 4.8", {
      reasoning: true,
      vision: true,
      contextWindow: 1_000_000,
      maxOutputTokens: 128_000,
      supportedReasoningEfforts: ["low", "medium", "high", "xhigh", "max"]
    }),
    descriptor("anthropic", "claude-sonnet-5", "Claude Sonnet 5", {
      reasoning: true,
      vision: true,
      contextWindow: 1_000_000,
      maxOutputTokens: 128_000,
      supportedReasoningEfforts: ["low", "medium", "high", "xhigh", "max"]
    }),
    descriptor("openai", "gpt-5.5", "OpenAI GPT-5.5", {
      reasoning: true,
      vision: true,
      contextWindow: 400_000,
      supportedReasoningEfforts: ["xhigh"]
    }),
    descriptor("openai", "gpt-5.4", "OpenAI GPT-5.4", {
      reasoning: true,
      vision: true,
      contextWindow: 400_000,
      supportedReasoningEfforts: ["xhigh"]
    }),
    descriptor("openai", "gpt-5.4-mini", "OpenAI GPT-5.4 mini", {
      reasoning: true,
      vision: true,
      contextWindow: 400_000
    }),
    descriptor("openai", "gpt-5.4-nano", "OpenAI GPT-5.4 nano", {
      reasoning: false,
      vision: false,
      contextWindow: 200_000
    }),
    descriptor("openrouter", "openai/gpt-5.5", "OpenRouter · OpenAI GPT-5.5", {
      reasoning: true,
      vision: true,
      contextWindow: 400_000,
      supportedReasoningEfforts: ["xhigh"]
    }),
    descriptor("openrouter", "openai/gpt-5.5-pro", "OpenRouter · OpenAI GPT-5.5 Pro", {
      reasoning: true,
      vision: true,
      contextWindow: 400_000
    }),
    descriptor("openrouter", "openai/gpt-5.4-mini", "OpenRouter · GPT-5.4 mini", {
      reasoning: true,
      vision: true,
      contextWindow: 400_000
    }),
    descriptor("openrouter", "openai/gpt-5.4-nano", "OpenRouter · GPT-5.4 nano", {
      reasoning: false,
      vision: true,
      contextWindow: 200_000
    }),
    descriptor("openrouter", "anthropic/claude-sonnet-5", "OpenRouter · Claude Sonnet 5", {
      reasoning: true,
      vision: true,
      contextWindow: 1_000_000,
      maxOutputTokens: 128_000,
      supportedReasoningEfforts: ["low", "medium", "high", "xhigh", "max"]
    }),
    descriptor("openrouter", "anthropic/claude-opus-4.8", "OpenRouter · Claude Opus 4.8", {
      reasoning: true,
      vision: true,
      contextWindow: 1_000_000,
      maxOutputTokens: 128_000,
      supportedReasoningEfforts: ["low", "medium", "high", "xhigh", "max"]
    }),
    descriptor("openrouter", "moonshotai/kimi-k2.7-code", "OpenRouter · Kimi K2.7 Code", {
      reasoning: true,
      vision: true,
      contextWindow: 262_000
    }),
    descriptor("openrouter", "z-ai/glm-5.2", "OpenRouter · GLM 5.2", {
      reasoning: true,
      vision: false,
      contextWindow: 1_048_576,
      maxOutputTokens: 262_144,
      supportedReasoningEfforts: ["high", "xhigh"]
    }),
    descriptor("openrouter", "deepseek/deepseek-v4-flash", "OpenRouter · DeepSeek V4 Flash", {
      reasoning: true,
      vision: false,
      contextWindow: 1_048_576,
      maxOutputTokens: 393_216,
      supportedReasoningEfforts: ["high", "xhigh"]
    }),
    descriptor("openrouter", "deepseek/deepseek-v4-pro", "OpenRouter · DeepSeek V4 Pro", {
      reasoning: true,
      vision: false,
      contextWindow: 1_048_576,
      maxOutputTokens: 384_000,
      supportedReasoningEfforts: ["high", "xhigh"]
    }),
    descriptor("openrouter", "qwen/qwen3.7-plus", "OpenRouter · Qwen3.7 Plus", {
      reasoning: true,
      vision: false,
      contextWindow: 1_000_000,
      maxOutputTokens: 131_072
    }),
    descriptor("openrouter", "qwen/qwen3.7-max", "OpenRouter · Qwen3.7 Max", {
      reasoning: true,
      vision: false,
      contextWindow: 1_000_000,
      maxOutputTokens: 131_072
    }),
    descriptor("openrouter", "google/gemini-2.5-pro", "OpenRouter · Gemini 2.5 Pro", {
      reasoning: true,
      vision: true,
      contextWindow: 1_000_000
    }),
    descriptor("openrouter", "google/gemini-2.5-flash", "OpenRouter · Gemini 2.5 Flash", {
      reasoning: true,
      vision: true,
      contextWindow: 1_000_000
    }),
    descriptor("google", "gemini-2.5-pro", "Gemini 2.5 Pro", {
      reasoning: true,
      vision: true,
      contextWindow: 1_000_000
    }),
    descriptor("google", "gemini-2.5-flash", "Gemini 2.5 Flash", {
      reasoning: true,
      vision: true,
      contextWindow: 1_000_000
    }),
    descriptor("anthropic", "claude-sonnet-4-5", "Claude Sonnet 4.5", {
      reasoning: true,
      vision: true,
      contextWindow: 200_000
    }),
    descriptor("anthropic", "claude-sonnet-4", "Claude Sonnet 4", {
      reasoning: true,
      vision: true,
      contextWindow: 200_000
    }),
    descriptor("anthropic", "claude-haiku-4-5", "Claude Haiku 4.5", {
      reasoning: false,
      vision: true,
      contextWindow: 200_000,
      maxOutputTokens: 64_000
    })
  ];
}

function descriptor(
  provider: ProviderId,
  id: string,
  displayName: string,
  options: {
    reasoning: boolean;
    vision: boolean;
    contextWindow: number;
    maxOutputTokens?: number;
    pricing?: ModelDescriptor["pricing"];
    supportedReasoningEfforts?: ModelDescriptor["supportedReasoningEfforts"];
    fim?: boolean;
  }
): ModelDescriptor {
  const officialOpenAi =
    provider === "openai" ? openAiOfficialModelProfile(id) : undefined;
  const snapshotPricing = lookupModelPricing(provider, id);
  return {
    id,
    provider,
    displayName,
    capabilities: {
      chat: true,
      tools: true,
      reasoning: officialOpenAi?.reasoning ?? options.reasoning,
      vision: options.vision,
      embeddings: false,
      fim:
        options.fim ??
        (provider === "openai" || provider === "local" || provider === "mock"),
      structuredOutput: true
    },
    contextWindow: officialOpenAi?.contextWindow ?? options.contextWindow,
    maxOutputTokens:
      officialOpenAi?.maxOutputTokens ?? options.maxOutputTokens ?? 32_000,
    supportedReasoningEfforts:
      officialOpenAi?.supportedReasoningEfforts ??
      options.supportedReasoningEfforts,
    privacyClass: "confidential",
    pricing:
      officialOpenAi?.pricing ??
      snapshotPricing?.pricing ??
      options.pricing ?? {
        inputPerMillionUsd: 0,
        outputPerMillionUsd: 0
      },
    health: healthy(),
    enabled: true,
    metadata: {
      source: "builtin",
      ...(officialOpenAi
        ? {
            pricingStatus: "official",
            pricingSource:
              snapshotPricing?.source ?? "official_openai_model_documentation",
            pricingSourceUrl: officialOpenAi.pricingSourceUrl,
            pricingAsOf: officialOpenAi.pricingAsOf,
            ...(snapshotPricing
              ? {
                  pricingAgeDays: snapshotPricing.ageDays,
                  pricingStale: snapshotPricing.isStale
                }
              : {})
          }
        : snapshotPricing
          ? {
              pricingStatus: snapshotPricing.pricingStatus,
              pricingSource: snapshotPricing.source,
              ...(snapshotPricing.sourceUrl
                ? { pricingSourceUrl: snapshotPricing.sourceUrl }
                : {}),
              pricingAsOf: snapshotPricing.effectiveDate,
              pricingAgeDays: snapshotPricing.ageDays,
              pricingStale: snapshotPricing.isStale
            }
          : {})
    }
  };
}



function parseCatalogJson(): ModelDescriptor[] {
  const raw = process.env.ALTCANVAS_MODEL_CATALOG_JSON;
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) return [];
    return parsed.flatMap((entry) => normalizeCatalogEntry(entry));
  } catch {
    return [];
  }
}

function normalizeCatalogEntry(entry: unknown): ModelDescriptor[] {
  if (!entry || typeof entry !== "object") return [];
  const candidate = entry as Partial<ModelDescriptor>;
  if (
    typeof candidate.id !== "string" ||
    typeof candidate.provider !== "string" ||
    !PROVIDER_IDS.includes(candidate.provider as ProviderId)
  ) {
    return [];
  }
  return [
    {
      id: candidate.id,
      provider: candidate.provider,
      displayName: candidate.displayName ?? candidate.id,
      capabilities: {
        chat: candidate.capabilities?.chat ?? true,
        tools: candidate.capabilities?.tools ?? true,
        reasoning: candidate.capabilities?.reasoning ?? false,
        vision: candidate.capabilities?.vision ?? false,
        embeddings: candidate.capabilities?.embeddings ?? false,
        fim: candidate.capabilities?.fim ?? false,
        structuredOutput: candidate.capabilities?.structuredOutput ?? true
      },
      contextWindow: candidate.contextWindow ?? 128_000,
      maxOutputTokens: candidate.maxOutputTokens ?? 16_000,
      privacyClass: candidate.privacyClass ?? "confidential",
      pricing: candidate.pricing ?? {
        inputPerMillionUsd: 0,
        outputPerMillionUsd: 0
      },
      health: candidate.health ?? healthy(),
      enabled: candidate.enabled ?? true,
      metadata: {
        ...(candidate.metadata ?? {}),
        source: "catalog_json"
      }
    }
  ];
}

function healthy(): ModelDescriptor["health"] {
  return {
    available: true,
    successRate: 1,
    p50LatencyMs: 0,
    p95LatencyMs: 0,
    consecutiveFailures: 0,
    checkedAt: new Date().toISOString()
  };
}

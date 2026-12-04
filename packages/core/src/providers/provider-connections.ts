import type {
  ProviderConnection,
  ProviderCredentialCheck,
  ProviderCredentialDetection,
  ProviderConnectionTestResult,
  ProviderMessage,
  ProviderQuickConnectResult,
  ModelDescriptor
} from "@orchize/contracts";
import type { RouterConfig } from "../config.js";
import { modelsForProvider, PROVIDER_IDS, type ProviderId } from "../config.js";
import type { MemorySecretsProvider } from "../enterprise/local-services.js";
import type { ProviderRegistry } from "./provider-registry.js";
import type {
  AntigravityAuthenticationState,
  AntigravityExecutionBridge,
  CodexAuthenticationState,
  CodexExecutionBridge,
  CodexLoginStartResult
} from "./subscription-bridge.js";
import { isSubscriptionCliProvider } from "./subscription-providers.js";

type UserProviderId = ProviderId;

const USER_PROVIDERS: UserProviderId[] = [
  "codex",
  "antigravity",
  "openrouter",
  "openai",
  "anthropic",
  "google",
  "local",
  "mock"
];

const KEY_PROVIDERS: ProviderId[] = [
  "openrouter",
  "openai",
  "anthropic",
  "google"
];
const REUSABLE_PROVIDER_TEST_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1_000;
const CODEX_AUTH_STATUS_MAX_AGE_MS = 30_000;

export class ProviderConnectionService {
  private readonly testResults = new Map<string, ProviderConnectionTestResult>();
  private readonly credentialChecks = new Map<string, ProviderCredentialCheck>();
  private codexReadinessCheck?: Promise<void>;
  private codexReadinessAttemptAt?: number;
  private antigravityReadinessCheck?: Promise<void>;
  private antigravityReadinessAttemptAt?: number;

  constructor(
    private readonly config: RouterConfig,
    private readonly providers: ProviderRegistry,
    private readonly secrets: MemorySecretsProvider,
    private readonly localEndpoint?: {
      get(): string | undefined;
      set(value: string | undefined): Promise<void>;
      getTestResult?(): ProviderConnectionTestResult | undefined;
      setTestResult?(
        result: ProviderConnectionTestResult | undefined
      ): Promise<void>;
      getProviderTestResult?(
        provider: string,
        credentialFingerprint: string
      ): ProviderConnectionTestResult | undefined;
      setProviderTestResult?(
        provider: string,
        credentialFingerprint: string,
        result: ProviderConnectionTestResult
      ): Promise<void>;
      clearProviderTestResult?(provider: string): Promise<void>;
    },
    private readonly codexBridge?: CodexExecutionBridge,
    private readonly antigravityBridge?: AntigravityExecutionBridge
  ) {
    const persistedLocalTest = this.localEndpoint?.getTestResult?.();
    if (persistedLocalTest?.provider === "local") {
      this.testResults.set("local", persistedLocalTest);
    }
    for (const provider of KEY_PROVIDERS) {
      const credentialFingerprint = this.secrets.fingerprint(provider);
      if (!credentialFingerprint) continue;
      const persisted = this.localEndpoint?.getProviderTestResult?.(
        provider,
        credentialFingerprint
      );
      if (persisted?.provider === provider && reusableProviderTest(persisted)) {
        this.testResults.set(provider, persisted);
      }
    }
  }

  async refreshCodexReadiness(now = Date.now()): Promise<void> {
    if (!this.codexBridge) return;
    if (this.codexReadinessCheck) return this.codexReadinessCheck;
    const checkedAt = Date.parse(this.codexBridge.authenticationStatus().checkedAt);
    const lastCheck = Math.max(
      Number.isFinite(checkedAt) && checkedAt <= now ? checkedAt : -Infinity,
      this.codexReadinessAttemptAt ?? -Infinity
    );
    if (lastCheck <= now && now - lastCheck < CODEX_AUTH_STATUS_MAX_AGE_MS) return;
    this.codexReadinessAttemptAt = now;
    // Status discovery only: never open login, run inference, or probe paid APIs.
    // Coalesce simultaneous clients and bound retries even if discovery fails.
    this.codexReadinessCheck = this.codexBridge.refreshAuthentication()
      .then(() => undefined)
      .finally(() => { this.codexReadinessCheck = undefined; });
    return this.codexReadinessCheck;
  }

  async refreshAntigravityReadiness(now = Date.now()): Promise<void> {
    if (!this.antigravityBridge) return;
    if (this.antigravityReadinessCheck) return this.antigravityReadinessCheck;
    const checkedAt = Date.parse(
      this.antigravityBridge.authenticationStatus().checkedAt
    );
    const lastCheck = Math.max(
      Number.isFinite(checkedAt) && checkedAt <= now ? checkedAt : -Infinity,
      this.antigravityReadinessAttemptAt ?? -Infinity
    );
    if (lastCheck <= now && now - lastCheck < CODEX_AUTH_STATUS_MAX_AGE_MS) return;
    this.antigravityReadinessAttemptAt = now;
    this.antigravityReadinessCheck = this.antigravityBridge
      .refreshAuthentication()
      .then(() => undefined)
      .finally(() => {
        this.antigravityReadinessCheck = undefined;
      });
    return this.antigravityReadinessCheck;
  }

  listConnections(): ProviderConnection[] {
    const status = this.secrets.status();
    const providerIds = new Set(
      this.providers
        .listProviders()
        .map((provider) => provider.id)
        .filter((provider): provider is UserProviderId =>
          isUserProvider(provider)
        )
    );
    return USER_PROVIDERS.filter((provider) => providerIds.has(provider)).map(
      (provider) => {
        const modelsDiscovered = this.providers
          .listModels()
          .filter((model) => model.provider === provider).length;
        const localEndpointUrl = this.localEndpointUrl();
        const localEndpointConfigured = Boolean(localEndpointUrl);
        const codexStatus =
          provider === "codex"
            ? this.codexBridge?.authenticationStatus()
            : undefined;
        const antigravityStatus =
          provider === "antigravity"
            ? this.antigravityBridge?.authenticationStatus()
            : undefined;
        const cliProvider = provider === "codex" || provider === "antigravity";
        const configured =
          provider === "mock" ||
          (provider === "local" && localEndpointConfigured) ||
          (provider === "codex" && codexStatus?.authenticated === true) ||
          (provider === "antigravity" &&
            antigravityStatus?.authenticated === true) ||
          Boolean(status[provider]);
        const credentialSource = this.secrets.source(provider);
        const last = this.testResults.get(provider);
        const credentialCheck = this.credentialChecks.get(provider);
        const isRealExecutionSource = provider !== "mock";
        const providerAvailable = this.providers.get(provider).isAvailable();
        const executionReady = Boolean(
          isRealExecutionSource &&
            configured &&
            providerAvailable &&
            (cliProvider ? last?.ok !== false : last?.ok === true)
        );
        const requiresSmokeTest = Boolean(
          isRealExecutionSource &&
            !cliProvider &&
            configured &&
            last?.ok !== true
        );
        const readiness = providerReadiness({
          provider,
          configured,
          providerAvailable,
          executionReady,
          executionBoundaryBlocked: this.providers.get(provider).supportsReadOnlyExecution?.() === false ||
            this.providers.get(provider).supportsSubscriptionOnlyExecution?.() === false,
          requiresSmokeTest,
          lastOk: last?.ok,
          lastMessage: last?.message,
          localEndpointConfigured,
          codexInstalled:
            provider === "antigravity"
              ? antigravityStatus?.installed ?? false
              : codexStatus?.installed ?? false,
          codexLoginInProgress:
            provider === "antigravity"
              ? antigravityStatus?.loginInProgress ?? false
              : codexStatus?.loginInProgress ?? false
        });
        return {
          provider,
          label: labelForProvider(provider),
          status: cliProvider && executionReady
            ? "connected"
            : last
            ? last.ok
              ? "connected"
              : "test_failed"
            : configured
              ? "configured"
              : "missing",
          credentialSource:
            provider === "codex"
              ? configured
                ? "codex_cli_login"
                : "missing"
              : provider === "antigravity"
              ? configured
                ? "antigravity_cli_login"
                : "missing"
              : provider === "local"
              ? localEndpointConfigured
                ? "local_endpoint"
                : "missing"
              : provider === "mock"
                ? "missing"
                : configured
                  ? credentialSource ?? "router_memory"
                  : "missing",
          configured,
          available:
            provider === "codex"
              ? codexStatus?.installed === true
              : provider === "antigravity"
              ? antigravityStatus?.installed === true
              : provider === "mock" || configured,
          executionReady,
          requiresSmokeTest,
          modelsDiscovered,
          supportsApiExecution: provider !== "mock" && !cliProvider,
          supportsSubscriptionCapacity:
            provider === "codex" ||
            provider === "antigravity" ||
            provider === "openai" ||
            provider === "anthropic" ||
            provider === "google",
          setupMode:
            provider === "codex"
              ? "codex_login"
              : provider === "antigravity"
              ? "antigravity_login"
              : provider === "mock"
              ? "not_required"
              : provider === "local"
                ? "local_endpoint"
                : "mobile_session",
          endpointUrl: provider === "local" ? localEndpointUrl : undefined,
          credentialVerified: credentialCheck?.valid,
          accountState: credentialCheck?.accountState,
          creditLimitUsd: credentialCheck?.creditLimitUsd,
          creditRemainingUsd: credentialCheck?.creditRemainingUsd,
          usageUsd: credentialCheck?.usageUsd,
          lastTestedAt: last?.testedAt,
          lastLatencyMs: last?.latencyMs,
          lastError: last?.ok ? undefined : last?.message,
          readinessBlocker: readiness.blocker,
          diagnosticSummary: readiness.summary,
          requiredEnvVars: readiness.requiredEnvVars,
          nextAction: readiness.nextAction,
          notes: notesForProvider(provider)
        } satisfies ProviderConnection;
      }
    );
  }

  executableProviderIds(): string[] {
    const connections = this.listConnections();
    const real = connections
      .filter(
        (connection) =>
          connection.executionReady &&
          connection.provider !== "mock" &&
          connection.provider !== "local"
      )
      .map((connection) => connection.provider);
    const local = connections
      .filter(
        (connection) =>
          connection.executionReady && connection.provider === "local"
      )
      .map((connection) => connection.provider);
    const executable = [...real, ...local];
    return executable;
  }

  async setCredential(provider: string, value: string): Promise<void> {
    const id = validProvider(provider);
    if (id === "mock" || id === "local" || isSubscriptionCliProvider(id)) {
      throw new Error(`${id} does not use a provider API key.`);
    }
    if (value.trim()) {
      await this.secrets.set(id, value.trim(), "router_local_secret");
    } else {
      await this.secrets.delete(id);
    }
    this.testResults.delete(id);
    this.credentialChecks.delete(id);
    await this.localEndpoint?.clearProviderTestResult?.(id);
  }

  async connectCredential(input: {
    apiKey: string;
    provider?: string;
  }): Promise<ProviderQuickConnectResult> {
    const apiKey = normalizeProviderCredential(input.apiKey);
    const detection = detectProviderCredential(apiKey, input.provider);
    if (!detection.provider) {
      throw new Error(
        "Orchize could not identify this key. Choose OpenAI, OpenRouter, Anthropic, or Google, then try again."
      );
    }
    const provider = validKeyProvider(detection.provider);
    await this.setCredential(provider, apiKey);
    const test = await this.test(provider);
    const credentialStored = !shouldDiscardRejectedCredential(test);
    if (!credentialStored) {
      await this.secrets.delete(provider);
      await this.localEndpoint?.clearProviderTestResult?.(provider);
    }
    const connections = this.listConnections();
    const connection = connections.find((item) => item.provider === provider);
    if (!connection) {
      throw new Error(`Provider connection disappeared during setup: ${provider}.`);
    }
    return {
      ok: test.ok,
      provider,
      providerLabel: labelForProvider(provider),
      detection,
      test,
      connection,
      connections,
      credentialStored,
      storage: "encrypted_local_secret",
      modelsDiscovered: connection.modelsDiscovered,
      automaticRoutingReady: connection.executionReady,
      nextAction: test.ok
        ? "Automatic routing is ready. Start a task; Orchize will choose the cheapest qualifying measured route."
        : connection.nextAction ?? "Check the key and try again."
    };
  }

  async setLocalEndpoint(value: string): Promise<string | undefined> {
    const normalized = normalizeLocalEndpoint(value);
    if (!this.localEndpoint) {
      throw new Error("Local endpoint settings are not available.");
    }
    const previous = this.localEndpointUrl();
    await this.localEndpoint.set(normalized);
    if (normalized !== previous) {
      this.testResults.delete("local");
      await this.localEndpoint.setTestResult?.(undefined);
    }
    return normalized;
  }

  async beginCodexLogin(): Promise<CodexLoginStartResult> {
    if (!this.codexBridge) {
      throw new Error("Codex execution login is not available in this build.");
    }
    this.testResults.delete("codex");
    return this.codexBridge.beginLogin();
  }

  async refreshCodexAuthentication(): Promise<{
    authentication: CodexAuthenticationState;
    connection: ProviderConnection;
  }> {
    if (!this.codexBridge) {
      throw new Error("Codex execution login is not available in this build.");
    }
    const authentication = await this.codexBridge.refreshAuthentication();
    const connection = this.listConnections().find(
      (item) => item.provider === "codex"
    );
    if (!connection) throw new Error("Codex provider connection is unavailable.");
    return { authentication, connection };
  }

  async refreshAntigravityAuthentication(): Promise<{
    authentication: AntigravityAuthenticationState;
    connection: ProviderConnection;
  }> {
    if (!this.antigravityBridge) {
      throw new Error(
        "Antigravity execution is not available in this build."
      );
    }
    const authentication =
      await this.antigravityBridge.refreshAuthentication();
    const connection = this.listConnections().find(
      (item) => item.provider === "antigravity"
    );
    if (!connection) {
      throw new Error("Antigravity provider connection is unavailable.");
    }
    return { authentication, connection };
  }

  async test(provider: string): Promise<ProviderConnectionTestResult> {
    const id = validProvider(provider);
    const started = performance.now();
    let credentialCheck: ProviderCredentialCheck | undefined;
    try {
      if (id === "codex") {
        await this.codexBridge?.refreshAuthentication();
      }
      if (id === "antigravity") {
        await this.antigravityBridge?.refreshAuthentication();
      }
      const adapter = this.providers.get(id);
      if (adapter.verifyCredential) {
        credentialCheck = await adapter.verifyCredential();
        this.credentialChecks.set(id, credentialCheck);
      }
      const discovered = await this.providers
        .refreshProviderModels(id)
        .catch(() => [] as ModelDescriptor[]);
      const candidates = this.modelCandidatesForProvider(id, discovered);
      const messages: ProviderMessage[] = [
        {
          role: "user",
          content: "Reply with exactly: ok"
        }
      ];
      let response: Awaited<ReturnType<ProviderRegistry["complete"]>> | undefined;
      let model = candidates[0];
      let lastError: unknown;
      const candidateLimit = id === "openrouter" ? 5 : 3;
      for (const candidate of candidates.slice(0, candidateLimit)) {
        model = candidate;
        try {
          response = await this.providers.complete(id, {
            model: candidate,
            messages,
            // Some reasoning models consume a small output allowance before
            // emitting visible text. This remains a tiny probe while leaving
            // enough room for the requested `ok` response.
            maxTokens: 128,
            temperature: 0,
            idempotencyKey: `provider-test:${id}:${candidate}:${Date.now()}`
          });
          break;
        } catch (error) {
          lastError = error;
          if (!isSmokeCandidateError(error)) throw error;
        }
      }
      if (!response) throw lastError ?? new Error(`No usable chat model was found for ${id}.`);
      const result: ProviderConnectionTestResult = {
        provider: id,
        ok: true,
        model: response.model,
        latencyMs: Math.round(response.latencyMs || performance.now() - started),
        estimatedCostUsd: response.usage.totalCostUsd,
        message: "Connected and completed a minimal test request.",
        testedAt: new Date().toISOString(),
        credentialCheck
      };
      await this.rememberTestResult(id, result);
      return result;
    } catch (error) {
      let model = "";
      try {
        model = this.modelForProvider(id);
      } catch {
        model = "unresolved";
      }
      const result: ProviderConnectionTestResult = {
        provider: id,
        ok: false,
        model,
        latencyMs: Math.round(performance.now() - started),
        estimatedCostUsd: 0,
        message: providerTestFailureMessage(id, error, credentialCheck),
        testedAt: new Date().toISOString(),
        credentialCheck
      };
      await this.rememberTestResult(id, result);
      return result;
    }
  }

  private modelForProvider(provider: UserProviderId): string {
    if (provider === "codex") return "codex-subscription-auto";
    const configured = modelsForProvider(this.config, provider)[0];
    if (configured) return configured;
    const discovered = this.providers
      .listModels()
      .find((model) => model.provider === provider);
    if (discovered) return discovered.id;
    if (provider === "mock") return this.config.models.cheap;
    if (provider === "local") return this.config.completionModel ?? "local-code";
    throw new Error(`No configured or discovered model for ${provider}.`);
  }

  private modelCandidatesForProvider(
    provider: UserProviderId,
    discovered: ModelDescriptor[]
  ): string[] {
    const configured =
      provider === "codex"
        ? ["codex-subscription-auto"]
        : modelsForProvider(this.config, provider);
    const live = discovered
      .filter((model) => model.capabilities.chat && model.enabled !== false)
      .filter((model) => isUsableSmokeModel(model.id))
      .sort((left, right) => smokeModelScore(right) - smokeModelScore(left))
      .map((model) => model.id);
    const liveIds = new Set(live);
    const availableConfigured = live.length
      ? configured.filter((model) => liveIds.has(model))
      : configured;
    const catalogFallback = this.providers
      .listModels()
      .filter(
        (model) =>
          model.provider === provider &&
          model.capabilities.chat &&
          model.enabled !== false &&
          isUsableSmokeModel(model.id)
      )
      .sort((left, right) => smokeModelScore(right) - smokeModelScore(left))
      .map((model) => model.id);
    const freeOpenRouterModels =
      provider === "openrouter"
        ? [
            "openrouter/free",
            ...live.filter((model) => model.endsWith(":free")),
            ...catalogFallback.filter((model) => model.endsWith(":free"))
          ]
        : [];
    const candidates = [
      ...freeOpenRouterModels,
      ...(provider === "local" ? availableConfigured : []),
      ...live,
      ...(provider === "local" ? [] : availableConfigured),
      ...catalogFallback
    ].filter(
      (model, index, all): model is string =>
        Boolean(model) && all.indexOf(model) === index
    );
    if (candidates.length) return candidates;
    return [this.modelForProvider(provider)];
  }

  private localEndpointUrl(): string | undefined {
    return (
      normalizeOptionalEndpoint(this.localEndpoint?.get()) ??
      normalizeOptionalEndpoint(process.env.ALTCANVAS_LOCAL_MODEL_URL)
    );
  }

  private async rememberTestResult(
    provider: UserProviderId,
    result: ProviderConnectionTestResult
  ): Promise<void> {
    this.testResults.set(provider, result);
    if (provider === "local") {
      await this.localEndpoint?.setTestResult?.(result);
      return;
    }
    if (KEY_PROVIDERS.includes(provider as ProviderId)) {
      const credentialFingerprint = this.secrets.fingerprint(provider);
      if (credentialFingerprint) {
        await this.localEndpoint?.setProviderTestResult?.(
          provider,
          credentialFingerprint,
          result
        );
      }
    }
  }
}

function reusableProviderTest(result: ProviderConnectionTestResult): boolean {
  const testedAt = Date.parse(result.testedAt);
  if (!Number.isFinite(testedAt)) return false;
  const age = Date.now() - testedAt;
  return age >= -5 * 60 * 1_000 && age <= REUSABLE_PROVIDER_TEST_MAX_AGE_MS;
}

function isUserProvider(value: string): value is UserProviderId {
  return PROVIDER_IDS.includes(value as ProviderId);
}

function validProvider(value: string): UserProviderId {
  if (PROVIDER_IDS.includes(value as ProviderId)) {
    return value as ProviderId;
  }
  throw new Error(`Unsupported provider: ${value}`);
}

function validKeyProvider(value: string): ProviderId {
  const provider = validProvider(value);
  if (!KEY_PROVIDERS.includes(provider)) {
    throw new Error(
      "Quick connect supports OpenAI, OpenRouter, Anthropic, or Google API keys. Use Local endpoint for a local model."
    );
  }
  return provider;
}

export function detectProviderCredential(
  value: string,
  selectedProvider?: string
): ProviderCredentialDetection {
  const apiKey = normalizeProviderCredential(value);
  const selection = selectedProvider?.trim().toLowerCase();
  if (selection && selection !== "auto") {
    const provider = validKeyProvider(selection);
    return {
      provider,
      label: labelForProvider(provider),
      confidence: "selected",
      reason: "Provider selected by the user.",
      candidateProviders: [provider]
    };
  }
  if (/^sk-or-v1-[a-z0-9_-]+$/i.test(apiKey)) {
    return detectedCredential("openrouter", "OpenRouter key format recognized.");
  }
  if (/^sk-ant-[a-z0-9_-]+$/i.test(apiKey)) {
    return detectedCredential("anthropic", "Anthropic key format recognized.");
  }
  if (/^AIza[a-z0-9_-]+$/i.test(apiKey)) {
    return detectedCredential("google", "Google AI key format recognized.");
  }
  if (/^sk-(proj-|svcacct-)?[a-z0-9_-]+$/i.test(apiKey)) {
    return {
      provider: "openai",
      label: "OpenAI",
      confidence: "likely",
      reason: "This looks like an OpenAI API key.",
      candidateProviders: ["openai"]
    };
  }
  return {
    label: "Choose provider",
    confidence: "unknown",
    reason: "The key format is not distinctive enough to identify safely.",
    candidateProviders: [...KEY_PROVIDERS]
  };
}

function detectedCredential(
  provider: ProviderId,
  reason: string
): ProviderCredentialDetection {
  return {
    provider,
    label: labelForProvider(provider),
    confidence: "high",
    reason,
    candidateProviders: [provider]
  };
}

function normalizeProviderCredential(value: string): string {
  let normalized = value.trim();
  if (/^bearer\s+/i.test(normalized)) {
    normalized = normalized.replace(/^bearer\s+/i, "");
  }
  if (
    normalized.length >= 2 &&
    ((normalized.startsWith('"') && normalized.endsWith('"')) ||
      (normalized.startsWith("'") && normalized.endsWith("'")))
  ) {
    normalized = normalized.slice(1, -1);
  }
  normalized = normalized.replace(/\s+/g, "");
  if (!normalized) throw new Error("Paste an API key first.");
  if (normalized.length < 12) throw new Error("That API key looks incomplete.");
  if (normalized.length > 4096) throw new Error("That API key is unexpectedly long.");
  return normalized;
}

function isUsableSmokeModel(modelId: string): boolean {
  return !/(embedding|moderation|whisper|transcri|speech|tts|audio|image|dall-e|realtime|rerank|search|computer-use)/i.test(
    modelId
  );
}

function smokeModelScore(model: ModelDescriptor): number {
  const id = model.id.toLowerCase();
  const input = model.pricing.inputPerMillionUsd;
  const output = model.pricing.outputPerMillionUsd;
  let score = 0;
  if (/(nano|mini|flash-lite|flash|haiku|small|lite)/.test(id)) score += 80;
  if (/(latest|instruct|chat|code)/.test(id)) score += 12;
  if (/(pro|opus|frontier|max)/.test(id)) score -= 35;
  if (input > 0 || output > 0) score += Math.max(0, 30 - input - output / 2);
  if (model.health?.available === false) score -= 1_000;
  return score;
}

function isModelCompatibilityError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return /(model.*(not found|does not exist|unsupported|unavailable|not compatible)|unsupported.*model|invalid model|does not support (the )?(responses|chat|completion)|returned neither content nor tool calls|404)/i.test(
    message
  );
}

function isSmokeCandidateError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return (
    isModelCompatibilityError(error) ||
    /(?:^|\s)(?:400|408|409|422|429|500|502|503|504)(?:\s|$)|rate.?limit|temporar(?:y|ily)|provider.*(?:down|unavailable)/i.test(
      message
    )
  );
}

function providerTestFailureMessage(
  provider: UserProviderId,
  error: unknown,
  credentialCheck?: ProviderCredentialCheck
): string {
  const raw = redactCredentialText(
    error instanceof Error ? error.message : String(error)
  );
  const label = labelForProvider(provider);
  if (provider === "codex" && /requires a newer version of Codex|upgrade.*Codex/i.test(raw)) {
    return "Codex is signed in, but the installed CLI is too old for the selected current model. Update the Codex app/CLI, restart Orchize, then run the live test again.";
  }
  if (provider === "codex" && /not signed in|not logged in|login|required.*sign/i.test(raw)) {
    return "Codex is installed but is not signed in for execution. Tap Connect Codex and complete the official OpenAI browser prompt.";
  }
  if (
    credentialCheck?.valid &&
    /(401|403|unauthori[sz]ed|permission|guardrail|policy)/i.test(raw)
  ) {
    return `${label} accepted this API key, but the model request was blocked by key permissions, provider policy, or the selected model. The key remains connected; review its limits and retry.`;
  }
  if (/(401|unauthori[sz]ed|invalid api.?key|authentication)/i.test(raw)) {
    return `${label} did not accept this API key. Copy a current API key (not a consumer subscription login) and try again.`;
  }
  if (/(403|permission|guardrail|policy)/i.test(raw)) {
    return `${label} received the key, but permissions, provider policy, or a guardrail blocked the verification request. The key was not proven invalid.`;
  }
  if (/(429|quota|credit|billing|insufficient|rate.?limit)/i.test(raw)) {
    return `${label} was reached, but API quota, credits, billing, or rate limits blocked the test. Check the provider account, then tap Retest.`;
  }
  if (isModelCompatibilityError(raw)) {
    return `${label} accepted the connection, but none of the discovered chat models completed the tiny verification request. Refresh models or choose a supported model.`;
  }
  if (/(fetch failed|network|ENOTFOUND|ECONN|ETIMEDOUT|timeout)/i.test(raw)) {
    return `${label} could not be reached from this computer. Check the network and try again.`;
  }
  return `${label} verification failed: ${raw}`;
}

function shouldDiscardRejectedCredential(
  result: ProviderConnectionTestResult
): boolean {
  return (
    !result.ok &&
    result.credentialCheck?.valid !== true &&
    /did not accept this API key/i.test(result.message)
  );
}

function redactCredentialText(value: string): string {
  return value
    .replace(/(?:sk-(?:or-v1-|ant-|proj-|svcacct-)?|AIza)[a-z0-9_-]{8,}/gi, "[redacted]")
    .replace(/([?&]key=)[^&\s]+/gi, "$1[redacted]");
}

function labelForProvider(provider: UserProviderId): string {
  const labels: Record<UserProviderId, string> = {
    codex: "Codex subscription",
    antigravity: "Google AI plan (Antigravity)",
    claude: "Claude subscription (Claude Code)",
    mock: "Mock test provider",
    openrouter: "OpenRouter",
    openai: "OpenAI",
    anthropic: "Anthropic",
    google: "Google",
    local: "Local model endpoint"
  };
  return labels[provider];
}

function notesForProvider(provider: UserProviderId): string[] {
  if (provider === "antigravity") {
    return [
      "Uses the official local Google Antigravity CLI (`agy`) and your own signed-in Google AI Pro / Ultra plan. Orchize reads the plan's 5-hour and weekly quota windows, holds subscription work at a 1% reserve, and resumes automatically after a measured reset. Invocations are read-only and never pass --dangerously-skip-permissions or API keys.",
      "Set `useAiCredits` and `useG1Credits` to false in ~/.gemini/antigravity-cli/settings.json to guarantee exhausted windows never spill into paid AI credits."
    ];
  }
  if (provider === "codex") {
    return [
      "Uses the official local Codex CLI and your own signed-in Codex account. Every Orchize invocation is ephemeral and read-only; API keys are not inherited by the Codex child process."
    ];
  }
  if (provider === "local") {
    return [
      "Configure an OpenAI-compatible local endpoint such as LM Studio, Ollama, or vLLM, then smoke-test before routing real work to it."
    ];
  }
  if (provider === "mock") {
    return ["Deterministic local mock for smoke tests; not a real model provider."];
  }
  return [
    "Mobile-entered keys are stored in the router-local encrypted secret file on this machine.",
    "Use Connect and test before routing real model work."
  ];
}

function providerReadiness(input: {
  provider: UserProviderId;
  configured: boolean;
  providerAvailable: boolean;
  executionReady: boolean;
  executionBoundaryBlocked: boolean;
  requiresSmokeTest: boolean;
  lastOk: boolean | undefined;
  lastMessage: string | undefined;
  localEndpointConfigured: boolean;
  codexInstalled: boolean;
  codexLoginInProgress: boolean;
}): {
  blocker: NonNullable<ProviderConnection["readinessBlocker"]>;
  summary: string;
  requiredEnvVars: string[];
  nextAction: string;
} {
  const requiredEnvVars = envVarsForProvider(input.provider);
  if (input.provider === "antigravity" && !input.codexInstalled) {
    return {
      blocker: "cli_missing",
      summary:
        "The Google Antigravity CLI (`agy`) was not found, so Orchize cannot use Google AI plan capacity yet.",
      requiredEnvVars,
      nextAction:
        "Install Google Antigravity (or set ORCHIZE_AGY_EXECUTABLE), then refresh this connection."
    };
  }
  if (input.provider === "antigravity" && !input.configured) {
    return {
      blocker: "login_required",
      summary:
        "The Antigravity CLI is installed but not signed in to a Google AI plan.",
      requiredEnvVars,
      nextAction: "Run `agy` once in a terminal and complete the Google sign-in."
    };
  }
  if (input.provider === "antigravity" && input.executionReady) {
    return {
      blocker: "ready",
      summary:
        "Google AI plan capacity is connected. Orchize tracks its 5-hour and weekly windows and routes eligible work to included quota before metered API spend.",
      requiredEnvVars,
      nextAction: "Start a task with Auto routing."
    };
  }
  if (input.executionBoundaryBlocked && input.configured) {
    return { blocker: "execution_boundary_unverified", summary: "The account is configured, but enforced read-only, subscription-only execution is not established for this service.",
      requiredEnvVars, nextAction: "Complete and verify the adapter's execution boundaries before allowing this route." };
  }
  if (input.provider === "antigravity" && input.configured && !input.providerAvailable && input.lastOk !== false) {
    return {
      blocker: "quota_exhausted",
      summary:
        "Google AI (Antigravity) is signed in, but its 5-hour or weekly subscription model pools are currently held at the 1% quota reserve.",
      requiredEnvVars,
      nextAction:
        "Route eligible work to another connected service (such as Codex) or wait for the Google AI quota window to reset."
    };
  }
  if (input.provider === "codex" && !input.codexInstalled) {
    return {
      blocker: "cli_missing",
      summary:
        "The official Codex CLI was not found, so Orchize cannot execute against Codex subscription capacity yet.",
      requiredEnvVars,
      nextAction: "Install or update the Codex desktop app/CLI, then refresh this connection."
    };
  }
  if (input.provider === "codex" && !input.configured) {
    return {
      blocker: "login_required",
      summary: input.codexLoginInProgress
        ? "Codex sign-in is open on the desktop and waiting for the OpenAI browser flow to finish."
        : "Codex usage limits are visible, but the CLI is not authenticated for task execution.",
      requiredEnvVars,
      nextAction: input.codexLoginInProgress
        ? "Complete the OpenAI browser prompt; Orchize will detect the login automatically."
        : "Tap Connect Codex to open the official sign-in flow on this computer."
    };
  }
  if (input.provider === "codex" && input.executionReady) {
    return {
      blocker: "ready",
      summary:
        "The official Codex CLI login is verified. Orchize can route eligible work through read-only subscription execution and keep writes behind its own approvals.",
      requiredEnvVars,
      nextAction:
        "Start a task with Auto routing, or run an optional live test from advanced diagnostics."
    };
  }
  if (input.provider === "codex" && input.configured && !input.providerAvailable && input.lastOk !== false) {
    return {
      blocker: "quota_exhausted",
      summary:
        "Codex is signed in, but its 5-hour or weekly subscription window is currently held at the 1% quota reserve.",
      requiredEnvVars,
      nextAction:
        "Route eligible work to another connected service (such as Google AI / Antigravity) or wait for the Codex quota window to reset."
    };
  }
  if (input.provider === "mock") {
    return {
      blocker: "mock_only",
      summary:
        "Mock is available for deterministic workflow tests, but it is intentionally excluded from real routed AI builds.",
      requiredEnvVars,
      nextAction:
        "Connect OpenAI, OpenRouter, Anthropic, Google, or a localhost model endpoint for real model execution."
    };
  }
  if (input.executionReady) {
    return {
      blocker: "ready",
      summary:
        "This provider passed a live smoke test and can be used by automatic routing.",
      requiredEnvVars,
      nextAction:
        "Run a model-generated project or task; Orchize will still choose the cheapest qualifying route."
    };
  }
  if (input.lastOk === false) {
    return {
      blocker: "test_failed",
      summary: `Last smoke test failed: ${input.lastMessage ?? "unknown error"}`,
      requiredEnvVars,
      nextAction:
        "Fix the credential, model, quota, or endpoint issue, then run Test again."
    };
  }
  if (input.requiresSmokeTest) {
    return {
      blocker: "smoke_test_required",
      summary:
        "A credential or endpoint is configured, but Orchize will not trust it for real builds until a minimal live request succeeds.",
      requiredEnvVars,
      nextAction: "Tap Test or Connect and test."
    };
  }
  if (input.provider === "local" && !input.localEndpointConfigured) {
    return {
      blocker: "missing_endpoint",
      summary:
        "No localhost OpenAI-compatible endpoint is configured for LM Studio, Ollama, vLLM, or another local server.",
      requiredEnvVars,
      nextAction:
        "Enter a localhost /v1 endpoint, save it, then run the smoke test."
    };
  }
  return {
    blocker: "missing_credential",
    summary: `${requiredEnvVars.join(" or ")} is not visible to this router process, and no router-local key is stored.`,
    requiredEnvVars,
    nextAction:
      "Paste a BYOK API key on this phone and tap Connect and test, or add the env var and restart the phone controller."
  };
}

function envVarsForProvider(provider: UserProviderId): string[] {
  if (provider === "codex" || provider === "antigravity") return [];
  if (provider === "openrouter") return ["OPENROUTER_API_KEY"];
  if (provider === "openai") return ["OPENAI_API_KEY"];
  if (provider === "anthropic") return ["ANTHROPIC_API_KEY"];
  if (provider === "google") return ["GOOGLE_API_KEY", "GEMINI_API_KEY"];
  if (provider === "local") return ["ALTCANVAS_LOCAL_MODEL_URL"];
  return [];
}

function normalizeLocalEndpoint(value: string): string | undefined {
  const trimmed = value.trim();
  if (!trimmed) return undefined;
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error("Local endpoint must be a valid URL, for example http://127.0.0.1:1234/v1.");
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error("Local endpoint must use http or https.");
  }
  const hostname = parsed.hostname.toLowerCase();
  const isLoopback =
    hostname === "localhost" ||
    hostname === "127.0.0.1" ||
    hostname === "::1" ||
    hostname === "[::1]";
  if (!isLoopback) {
    throw new Error("Phone-configured local endpoints must point at localhost/127.0.0.1. Use an environment variable for remote endpoints.");
  }
  return trimmed.replace(/\/$/, "");
}

function normalizeOptionalEndpoint(value: string | undefined): string | undefined {
  const trimmed = value?.trim();
  return trimmed ? trimmed.replace(/\/$/, "") : undefined;
}

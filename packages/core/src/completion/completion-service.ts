import { createHash } from "node:crypto";
import type {
  CompletionCandidate,
  CompletionRequest,
  ModelDescriptor
} from "@orchize/contracts";
import type { ProviderRegistry } from "../providers/provider-registry.js";

interface CacheEntry {
  expiresAt: number;
  candidates: CompletionCandidate[];
}

export interface CompletionObservation {
  request: CompletionRequest;
  candidates: CompletionCandidate[];
  cacheHit: boolean;
}

export class CompletionService {
  private readonly cache = new Map<string, CacheEntry>();
  private readonly defaultProvider?: string;
  private readonly cacheTtlMs: number;
  private readonly onObservation?: (
    observation: CompletionObservation
  ) => Promise<void> | void;

  constructor(
    private readonly providers: ProviderRegistry,
    private readonly defaultModel: string,
    options: {
      defaultProvider?: string;
      cacheTtlMs?: number;
      onObservation?: (
        observation: CompletionObservation
      ) => Promise<void> | void;
    } = {}
  ) {
    this.defaultProvider = options.defaultProvider;
    this.cacheTtlMs = options.cacheTtlMs ?? 30_000;
    this.onObservation = options.onObservation;
  }

  async complete(request: CompletionRequest): Promise<CompletionCandidate[]> {
    const key = cacheKey(request);
    const cached = this.cache.get(key);
    if (cached && cached.expiresAt > Date.now()) {
      const candidates = cached.candidates.map((candidate) => ({
        ...candidate,
        cacheHit: true,
        latencyMs: 0
      }));
      await this.observe(request, candidates, true);
      return candidates;
    }

    const model = this.selectModel(request);
    const candidates = await this.providers.completeFim(
      model.provider,
      request,
      model.id
    );
    this.cache.set(key, {
      expiresAt: Date.now() + this.cacheTtlMs,
      candidates
    });
    this.prune();
    await this.observe(request, candidates, false);
    return candidates;
  }

  private async observe(
    request: CompletionRequest,
    candidates: CompletionCandidate[],
    cacheHit: boolean
  ): Promise<void> {
    await this.onObservation?.({ request, candidates, cacheHit });
  }

  private selectModel(request: CompletionRequest): ModelDescriptor {
    const candidates = this.providers
      .listModels()
      .filter((model) => completionEligible(request, model));

    const configured = this.providers.descriptor(
      this.defaultModel,
      this.defaultProvider
    );
    if (configured && completionEligible(request, configured)) {
      return configured;
    }

    const fallback = candidates
      .sort((left, right) => {
        const leftPrice =
          left.pricing.inputPerMillionUsd + left.pricing.outputPerMillionUsd;
        const rightPrice =
          right.pricing.inputPerMillionUsd + right.pricing.outputPerMillionUsd;
        return (
          left.health.p50LatencyMs - right.health.p50LatencyMs ||
          leftPrice - rightPrice
        );
      })[0];
    if (!fallback) {
      throw new Error(
        `No enabled completion model satisfies the ${request.privacyClass} privacy policy.`
      );
    }
    return fallback;
  }

  private prune(): void {
    if (this.cache.size < 500) return;
    const now = Date.now();
    for (const [key, entry] of this.cache) {
      if (entry.expiresAt <= now) this.cache.delete(key);
    }
    while (this.cache.size > 400) {
      const oldest = this.cache.keys().next().value as string | undefined;
      if (!oldest) break;
      this.cache.delete(oldest);
    }
  }
}

function completionEligible(
  request: CompletionRequest,
  model: ModelDescriptor
): boolean {
  return (
    model.enabled &&
    model.health.available &&
    model.capabilities.fim &&
    privacyAllowed(request, model)
  );
}

function privacyAllowed(
  request: CompletionRequest,
  model: ModelDescriptor
): boolean {
  if (request.privacyClass === "restricted") {
    return model.privacyClass === "workspace";
  }
  if (request.privacyClass === "confidential") {
    return model.privacyClass === "workspace" || model.privacyClass === "confidential";
  }
  return true;
}

function cacheKey(request: CompletionRequest): string {
  return createHash("sha256")
    .update(
      JSON.stringify({
        languageId: request.languageId,
        filePath: request.filePath,
        prefix: request.prefix.slice(-12_000),
        suffix: request.suffix.slice(0, 4_000),
        maxTokens: request.maxTokens,
        privacyClass: request.privacyClass
      })
    )
    .digest("hex");
}

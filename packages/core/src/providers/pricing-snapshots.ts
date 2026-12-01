import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import type { ModelPricing } from "@orchize/contracts";

const PRICING_FILENAME = "model-pricing.json";

export interface PricingSnapshotEntry {
  provider: string;
  modelId: string;
  aliases?: string[];
  substringTokens?: string[];
  pricing: ModelPricing;
  effectiveDate: string;
  source: string;
  sourceUrl?: string;
  pricingStatus: "official" | "catalog_snapshot";
}

export interface PricingSnapshotBundle {
  schemaVersion: 1;
  generatedAt: string;
  defaultMaxStalenessDays: number;
  notes?: string[];
  entries: PricingSnapshotEntry[];
}

export interface PricingSnapshotLookupResult {
  pricing: ModelPricing;
  effectiveDate: string;
  source: string;
  sourceUrl?: string;
  pricingStatus: "official" | "catalog_snapshot";
  ageDays: number;
  isStale: boolean;
}

let cachedBundle: PricingSnapshotBundle | undefined;

export function loadPricingSnapshotBundle(
  bundlePath?: string
): PricingSnapshotBundle {
  if (!bundlePath && cachedBundle) {
    return cachedBundle;
  }
  const candidates = bundlePath
    ? [path.resolve(bundlePath)]
    : uniquePaths([
        path.resolve(import.meta.dirname, "..", "pricing-data", PRICING_FILENAME),
        path.resolve(
          import.meta.dirname,
          "..",
          "..",
          "pricing-data",
          PRICING_FILENAME
        ),
        path.resolve(
          process.cwd(),
          "packages",
          "router",
          "pricing-data",
          PRICING_FILENAME
        )
      ]);
  const resolved = candidates.find((candidate) => existsSync(candidate));
  if (!resolved) {
    throw new Error(
      `Offline pricing snapshot file not found (${candidates.join(", ")}).`
    );
  }
  const parsed = JSON.parse(
    readFileSync(resolved, "utf8")
  ) as PricingSnapshotBundle;
  validatePricingSnapshotBundle(parsed, resolved);
  if (!bundlePath) {
    cachedBundle = parsed;
  }
  return parsed;
}

export function validatePricingSnapshotBundle(
  bundle: PricingSnapshotBundle,
  label = "pricing snapshot bundle"
): void {
  if (bundle.schemaVersion !== 1) {
    throw new Error(
      `${label} has unsupported schema version ${String(
        (bundle as { schemaVersion?: unknown }).schemaVersion
      )}.`
    );
  }
  if (!Array.isArray(bundle.entries) || bundle.entries.length === 0) {
    throw new Error(`${label} must contain at least one pricing entry.`);
  }
  if (
    !Number.isFinite(bundle.defaultMaxStalenessDays) ||
    bundle.defaultMaxStalenessDays <= 0
  ) {
    throw new Error(`${label} must declare positive defaultMaxStalenessDays.`);
  }
  for (const entry of bundle.entries) {
    if (!entry.provider.trim() || !entry.modelId.trim() || !entry.source.trim()) {
      throw new Error(`${label} contains an entry with missing identity or source.`);
    }
    if (!Number.isFinite(Date.parse(entry.effectiveDate))) {
      throw new Error(
        `${label} entry ${entry.provider}:${entry.modelId} has invalid effectiveDate ${entry.effectiveDate}.`
      );
    }
    if (
      !Number.isFinite(entry.pricing.inputPerMillionUsd) ||
      entry.pricing.inputPerMillionUsd < 0 ||
      !Number.isFinite(entry.pricing.outputPerMillionUsd) ||
      entry.pricing.outputPerMillionUsd < 0
    ) {
      throw new Error(
        `${label} entry ${entry.provider}:${entry.modelId} has invalid token pricing.`
      );
    }
  }
}

export function pricingAgeDays(
  effectiveDate: string,
  now: Date = new Date()
): number {
  const timestamp = Date.parse(effectiveDate);
  if (!Number.isFinite(timestamp)) return Number.POSITIVE_INFINITY;
  return Math.max(0, (now.getTime() - timestamp) / 86_400_000);
}

export function isPricingSnapshotStale(
  effectiveDate: string,
  options?: { maxStalenessDays?: number; now?: Date }
): boolean {
  const maxDays = options?.maxStalenessDays ?? 90;
  return pricingAgeDays(effectiveDate, options?.now) > maxDays;
}

export function lookupModelPricing(
  provider: string,
  modelId: string,
  options?: {
    bundle?: PricingSnapshotBundle;
    maxStalenessDays?: number;
    now?: Date;
  }
): PricingSnapshotLookupResult | undefined {
  const bundle = options?.bundle ?? loadPricingSnapshotBundle();
  const normalizedProvider = provider.trim().toLowerCase();
  const normalizedModel = modelId.trim().toLowerCase();
  if (!normalizedProvider || !normalizedModel) return undefined;

  const providerEntries = bundle.entries.filter(
    (entry) => entry.provider.trim().toLowerCase() === normalizedProvider
  );
  const match =
    providerEntries.find((entry) =>
      matchesExactOrDatedAlias(normalizedModel, entry)
    ) ??
    providerEntries.find((entry) =>
      entry.substringTokens?.some((token) =>
        normalizedModel.includes(token.toLowerCase())
      )
    );
  if (!match) return undefined;

  const ageDays = Number(
    pricingAgeDays(match.effectiveDate, options?.now).toFixed(2)
  );
  const maxStalenessDays =
    options?.maxStalenessDays ?? bundle.defaultMaxStalenessDays;
  return {
    pricing: { ...match.pricing },
    effectiveDate: match.effectiveDate,
    source: match.source,
    sourceUrl: match.sourceUrl,
    pricingStatus: match.pricingStatus,
    ageDays,
    isStale: ageDays > maxStalenessDays
  };
}

function matchesExactOrDatedAlias(
  normalizedModel: string,
  entry: PricingSnapshotEntry
): boolean {
  const candidates = [entry.modelId, ...(entry.aliases ?? [])];
  return candidates.some((candidate) => {
    const target = candidate.trim().toLowerCase();
    return (
      normalizedModel === target ||
      new RegExp(`^${escapeRegex(target)}-20\\d{2}(?:-|$)`).test(
        normalizedModel
      )
    );
  });
}

function escapeRegex(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function uniquePaths(paths: string[]): string[] {
  return [...new Set(paths.map((candidate) => path.resolve(candidate)))];
}

import type {
  ModelPricing,
  ReasoningEffort
} from "@orchize/contracts";
import { lookupModelPricing } from "./pricing-snapshots.js";

export interface OpenAiOfficialModelProfile {
  pricing: ModelPricing;
  contextWindow: number;
  maxOutputTokens: number;
  reasoning: boolean;
  supportedReasoningEfforts?: ReasoningEffort[];
  pricingSourceUrl: string;
  pricingAsOf: string;
}

const FULL_REASONING: ReasoningEffort[] = [
  "none",
  "low",
  "medium",
  "high",
  "xhigh",
  "max"
];
const STANDARD_REASONING: ReasoningEffort[] = [
  "none",
  "low",
  "medium",
  "high",
  "xhigh"
];

export function openAiOfficialModelProfile(
  modelId: string
): OpenAiOfficialModelProfile | undefined {
  const id = modelId.trim().toLowerCase();
  if (matchesAliasOrSnapshot(id, "gpt-5.6-luna")) {
    return profile("gpt-5.6-luna", 1_050_000, 128_000, FULL_REASONING, "gpt-5.6-luna");
  }
  if (matchesAliasOrSnapshot(id, "gpt-5.6-terra")) {
    return profile("gpt-5.6-terra", 1_050_000, 128_000, FULL_REASONING, "gpt-5.6-terra");
  }
  if (
    matchesAliasOrSnapshot(id, "gpt-5.6-sol") ||
    matchesAliasOrSnapshot(id, "gpt-5.6")
  ) {
    return profile("gpt-5.6-sol", 1_050_000, 128_000, FULL_REASONING, "gpt-5.6-sol");
  }
  if (matchesAliasOrSnapshot(id, "gpt-5.5")) {
    return profile("gpt-5.5", 1_050_000, 128_000, STANDARD_REASONING, "gpt-5.5");
  }
  if (matchesAliasOrSnapshot(id, "gpt-5.4-mini")) {
    return profile("gpt-5.4-mini", 400_000, 128_000, STANDARD_REASONING, "gpt-5.4-mini");
  }
  if (matchesAliasOrSnapshot(id, "gpt-5.4-nano")) {
    return profile("gpt-5.4-nano", 400_000, 128_000, STANDARD_REASONING, "gpt-5.4-nano");
  }
  if (matchesAliasOrSnapshot(id, "gpt-5.4")) {
    return profile("gpt-5.4", 1_050_000, 128_000, STANDARD_REASONING, "gpt-5.4");
  }
  if (matchesAliasOrSnapshot(id, "gpt-4o-mini")) {
    return profile("gpt-4o-mini", 128_000, 16_384, undefined, "gpt-4o-mini", false);
  }
  return undefined;
}

function matchesAliasOrSnapshot(id: string, alias: string): boolean {
  return id === alias || new RegExp(`^${escapeRegex(alias)}-20\\d{2}(?:-|$)`).test(id);
}

function profile(
  pricingModelId: string,
  contextWindow: number,
  maxOutputTokens: number,
  supportedReasoningEfforts: ReasoningEffort[] | undefined,
  documentationSlug: string,
  reasoning = true
): OpenAiOfficialModelProfile {
  const snapshot = lookupModelPricing("openai", pricingModelId);
  if (!snapshot) {
    throw new Error(`Missing dated pricing snapshot for openai:${pricingModelId}`);
  }
  return {
    pricing: snapshot.pricing,
    contextWindow,
    maxOutputTokens,
    reasoning,
    supportedReasoningEfforts,
    pricingSourceUrl:
      snapshot.sourceUrl ??
      `https://developers.openai.com/api/docs/models/${documentationSlug}`,
    pricingAsOf: snapshot.effectiveDate
  };
}

function escapeRegex(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

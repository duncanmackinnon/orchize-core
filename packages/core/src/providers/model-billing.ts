import type { ModelDescriptor } from "@orchize/contracts";
import { isSubscriptionCliProvider } from "./subscription-providers.js";

/**
 * How using a model costs money. Every price check in routing, calibration and
 * benchmark economics reads this one union instead of probing loose metadata.
 */
export type ModelBilling =
  | { readonly kind: "free"; readonly source: "local" | "mock" | "free_variant" }
  /** `allowance`: a signed-in subscription CLI whose plan allowance carries opportunity cost. */
  | { readonly kind: "subscription"; readonly allowance: boolean }
  /** `priced`: the catalog has positive input and output prices. */
  | { readonly kind: "metered"; readonly priced: boolean };

type Billable = Pick<ModelDescriptor, "provider" | "pricing" | "metadata">;

export function modelBilling(model: Billable): ModelBilling {
  const meta = model.metadata ?? {};
  if (model.provider === "local" || meta.local === true) return { kind: "free", source: "local" };
  if (model.provider === "mock") return { kind: "free", source: "mock" };
  if (meta.freeVariant === true) return { kind: "free", source: "free_variant" };
  const subscriptionCli = isSubscriptionCliProvider(model.provider);
  const subscriptionBilled = meta.billingMode === "subscription";
  const opportunityCost = meta.pricingSemantics === "capacity_opportunity_cost";
  if (subscriptionCli || subscriptionBilled || opportunityCost) {
    return { kind: "subscription", allowance: subscriptionCli && subscriptionBilled && opportunityCost };
  }
  const { inputPerMillionUsd: input, outputPerMillionUsd: output } = model.pricing;
  const priced = meta.pricingStatus !== "unknown" &&
    Number.isFinite(input) && Number.isFinite(output) && input > 0 && output > 0;
  return { kind: "metered", priced };
}

export function usesSubscriptionAllowance(model: Billable): boolean {
  const billing = modelBilling(model);
  return billing.kind === "subscription" && billing.allowance;
}

/** Whether the marginal cash cost of a call is known (zero counts as known). */
export function hasKnownPrice(model: Billable): boolean {
  const billing = modelBilling(model);
  return billing.kind !== "metered" || billing.priced;
}

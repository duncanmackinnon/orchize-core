/**
 * Providers whose adapters execute through a user's own signed-in subscription
 * CLI (no API key, no per-call cash charge). The adapters themselves are not
 * part of the open core; the engine only needs to know which provider ids are
 * billed against a subscription allowance rather than a metered price list.
 */
export const SUBSCRIPTION_CLI_PROVIDER_IDS = ["codex", "antigravity", "claude"] as const;

export type SubscriptionCliProviderId = (typeof SUBSCRIPTION_CLI_PROVIDER_IDS)[number];

export function isSubscriptionCliProvider(provider: string | undefined): provider is SubscriptionCliProviderId {
  return provider !== undefined && (SUBSCRIPTION_CLI_PROVIDER_IDS as readonly string[]).includes(provider);
}

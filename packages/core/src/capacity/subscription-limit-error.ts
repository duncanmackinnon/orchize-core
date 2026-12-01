/** A terminal provider refusal, before any generation or tool work was observed. */
export class SubscriptionLimitError extends Error {
  readonly provider: "codex" | "antigravity";

  constructor(provider: "codex" | "antigravity" = "codex") {
    const label = provider === "antigravity" ? "Google AI plan" : "Codex";
    super(
      `${label} usage limit reached. Waiting for the five-hour and weekly allowances to recover; this task will continue automatically.`
    );
    this.provider = provider;
    this.name = "SubscriptionLimitError";
  }
}

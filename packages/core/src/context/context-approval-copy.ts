export function contextApprovalCopy(input: {
  sourceCount: number; recursive: boolean; arm?: string; experiment?: boolean; representation?: boolean;
}): { summary: string; reason: string } {
  const documents = input.sourceCount === 1 ? "document" : `${input.sourceCount} documents`;
  if (input.experiment) return {
    summary: "Run this two-part comparison?",
    reason: `Orchize will compare two ways of answering your question using the same ${documents}: ${input.representation ? "reading the original text, and reading a lossless representation that retains every source character" : "reading everything, and reading selected sections"}. It sends the text to OpenAI through your Codex account. This uses up to two analysis runs from your existing allowance, with a ten-minute limit including this review. No extra API charges. It cannot change your files, send messages or publish anything. Approve once for both parts; you can stop the job at any time.`
  };
  const method = input.arm === "deterministic-retrieval" ? "read selected sections of"
    : input.arm === "fixed-partitions" ? "analyze separate parts of" : "analyze";
  const calls = input.recursive || input.arm === "fixed-partitions" ? "up to six analysis steps" : "one analysis step";
  return {
    summary: input.arm ? "Run this document test?" : input.sourceCount === 1 ? "Let Orchize analyze this document?" : "Let Orchize analyze these documents?",
    reason: `Orchize will ${method} the ${documents} supplied with this task and send the text to OpenAI through your Codex account. This uses ${calls} from your existing allowance. No extra API charges. ${input.recursive ? "Any analysis code runs in an isolated temporary workspace. " : ""}It cannot change your files, send messages or publish anything. This permission covers this job only; you can stop it at any time.`
  };
}

export function readOnlyRouteApprovalCopy(input: { providers: string[]; budgetUsd: number; adaptive: boolean; readOnly?: boolean }) {
  const labels: Record<string, string> = { codex: "OpenAI through your Codex account", antigravity: "Google AI (Antigravity)", openai: "OpenAI",
    anthropic: "Anthropic", google: "Google", openrouter: "OpenRouter", local: "a model on this computer", mock: "a test model" };
  const providers = [...new Set(input.providers)];
  const accountOnly = providers.length > 0 && providers.every(provider => provider === "codex" || provider === "antigravity");
  const allowanceLabel = providers.every(provider => provider === "codex")
    ? "This uses your existing Codex allowance. No extra API charges."
    : providers.every(provider => provider === "antigravity")
      ? "This uses your existing Google AI (Antigravity) allowance. No extra API charges."
      : "This uses your existing subscription allowances. No extra API charges.";
  return {
    summary: "Allow Orchize to work on this task?",
    reason: `Orchize will analyze the information you supplied or allowed it to read, using ${providers.map(provider => labels[provider] ?? "your configured AI provider").join(" and ")}. ${accountOnly ? allowanceLabel : `The configured model budget for this job is $${input.budgetUsd.toFixed(2)}.`} ${input.adaptive ? "It may choose between the approved models as the work changes. " : ""}${input.readOnly === false ? "Your existing file and tool permissions still apply." : "It cannot change your files, send messages or publish anything."} This approval covers the analysis and sending the needed text to these providers for this job.`
  };
}

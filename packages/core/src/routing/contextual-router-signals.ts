import type { TaskDomain, TaskType, WorkspaceEnvironmentSignals } from "@orchize/contracts";

export type RoutingCapabilityBucket = "simple_text" | "structured_extraction" | "reasoning_math_sql" | "code_tool_use" | "long_context_synthesis";
export type ReasoningNeed = "none" | "low" | "medium" | "high";
export type ExecutionAuthorityRisk = "read_only" | "reversible_write" | "irreversible_external";
export type StrictOutputContract = "none" | "json_object" | "json_array" | "json_any" | "code" | "sql";

export interface RoutingContextSignals {
  capabilityBucket: RoutingCapabilityBucket;
  reasoningNeed: ReasoningNeed;
  authorityRisk: ExecutionAuthorityRisk;
  turnCount: number;
  priorTurnFailed: boolean;
  hasToolSchemas: boolean;
  toolCount: number;
  estimatedContextTokens: number;
  workspaceBlastRadius?: "none" | "one_liner" | "single_file" | "multi_file" | "cross_module_refactor";
  strictOutputContract: StrictOutputContract;
  verifiable: boolean;
  sessionKey?: string;
  cacheSwitchPenaltyUsd: number;
  reasons: string[];
}

export interface EmpiricalModelPrior {
  modelKey: string;
  bucket: RoutingCapabilityBucket;
  sampleSize: number;
  smoothedPassRate: number;
  medianLatencyMs?: number;
  /** Decayed weight of outcomes that had an independent check applied (tests, schema, read-back). */
  verifiedSampleSize?: number;
  /** One-sided 90% Wilson lower bound on the verified pass rate; unverified completions are excluded. */
  verifiedPassRateLowerBound?: number;
  /** One-sided 90% Wilson upper bound on the verified pass rate. */
  verifiedPassRateUpperBound?: number;
  /** Median measured tokens per run on this route, from provider-reported usage. */
  medianInputTokens?: number;
  medianOutputTokens?: number;
  tokenSampleSize?: number;
}

export interface EmpiricalOutcomeRecord {
  bucket?: RoutingCapabilityBucket;
  taskType?: TaskType;
  modelKey: string;
  passed: boolean;
  /** True only when an independent check decided `passed`; absent or false means unverified completion. */
  verified?: boolean;
  latencyMs?: number;
  inputTokens?: number;
  outputTokens?: number;
  timestamp?: string;
}

const WILSON_Z_90_ONE_SIDED = 1.2816;

/** Wilson score interval for a (possibly time-decayed) binomial sample. */
export function wilsonInterval(
  passes: number,
  total: number,
  z: number = WILSON_Z_90_ONE_SIDED
): { lower: number; upper: number } {
  if (!(total > 0)) return { lower: 0, upper: 1 };
  const p = Math.min(1, Math.max(0, passes / total));
  const z2 = z * z;
  const denom = 1 + z2 / total;
  const centre = p + z2 / (2 * total);
  const margin = z * Math.sqrt((p * (1 - p)) / total + z2 / (4 * total * total));
  return {
    lower: Math.max(0, (centre - margin) / denom),
    upper: Math.min(1, (centre + margin) / denom)
  };
}

const CODE_TASKS = new Set<TaskType>(["code_editing", "bug_fixing", "test_repair", "refactoring", "repo_qa"]);
const MUTATING_CODE_TASKS = new Set<TaskType>(["code_editing", "bug_fixing", "test_repair", "refactoring"]);
const REASONING_SCALE: readonly ReasoningNeed[] = ["none", "low", "medium", "high"];
const HALF_LIFE_MS = 14 * 24 * 60 * 60 * 1000;
const ALPHA_PRIOR = 2;
const BETA_PRIOR = 1;

export function mapTaskTypeToCapabilityBucket(taskType?: TaskType): RoutingCapabilityBucket {
  if (taskType && CODE_TASKS.has(taskType)) return "code_tool_use";
  if (taskType === "long_context_synthesis" || taskType === "research_synthesis") return "long_context_synthesis";
  if (taskType === "extraction_classification") return "structured_extraction";
  if (taskType === "spreadsheet_analysis" || taskType === "financial_analysis") return "reasoning_math_sql";
  return "simple_text";
}

export function extractRoutingContextSignals(input: {
  prompt: string;
  messages?: ReadonlyArray<{ role: string; content: string }>;
  taskType?: TaskType;
  domain?: TaskDomain;
  toolsCount?: number;
  responseFormat?: "text" | "json";
  workspaceAccess?: "none" | "read_only" | "workspace_write" | string;
  environmentSignals?: WorkspaceEnvironmentSignals;
  retryCount?: number;
  lastVerificationPassed?: boolean;
  sessionKey?: string;
  warmModelKeys?: string[];
}): RoutingContextSignals {
  const reasons: string[] = [];
  const toolCount = Math.max(0, Math.trunc(input.toolsCount ?? 0));
  const hasToolSchemas = toolCount > 0;
  const userMessages = input.messages?.filter((m) => m.role === "user") ?? [];
  const turnCount = Math.max(1, userMessages.length || 1);
  const estimatedContextTokens = estimateConversationTokens(input.prompt, input.messages);
  const priorTurnFailed = detectPriorTurnFailed(input, userMessages);
  if (priorTurnFailed) reasons.push("prior_turn_failure_or_correction_detected");

  const affirmative = stripNegatedClauses(input.prompt).toLowerCase();
  const blastRadius = resolveWorkspaceBlastRadius(input.prompt, input.taskType, input.workspaceAccess, input.environmentSignals);
  const authorityRisk = detectAuthorityRisk(affirmative, input.workspaceAccess, toolCount, input.taskType, blastRadius);
  reasons.push(`authority:${authorityRisk}`);

  const rawMathSql = detectReasoningMathSql(input.prompt, input.taskType);
  const mathSql =
    !rawMathSql.matched && priorTurnFailed && userMessages.length > 0
      ? detectReasoningMathSql([...userMessages.map((m) => m.content), input.prompt].join("\n"), input.taskType)
      : rawMathSql;
  const hasCodeArtifacts =
    /^diff --git|^@@\s+-\d+/m.test(input.prompt) ||
    /(?:Traceback \(most recent call last\)|at\s+[\w.$]+\s*\([^)]+:\d+:\d+\)|Error:\s+[^\n]+\n\s+at\s+)/m.test(input.prompt) ||
    /```(?:ts|tsx|js|jsx|py|python|go|rs|rust|java|c|cpp|sh|bash|powershell|ps1)\b/i.test(input.prompt);
  const explicitStructuredPrompt =
    input.responseFormat === "json" ||
    /\b(?:valid\s+json|json\s+only|return\s+(?:only\s+)?json|output\s+(?:as\s+)?json|respond\s+(?:only\s+)?(?:in|with)\s+json|json\s+(?:schema|object|array)|csv\s+rows?|classify\s+into|extract\s+(?:the\s+)?fields?)\b/i.test(input.prompt);

  let capabilityBucket: RoutingCapabilityBucket;
  if (hasToolSchemas || input.workspaceAccess === "workspace_write" || (input.taskType !== undefined && CODE_TASKS.has(input.taskType)) || (hasCodeArtifacts && !mathSql.matched)) {
    capabilityBucket = "code_tool_use";
  } else if (mathSql.matched) {
    capabilityBucket = "reasoning_math_sql";
  } else if (estimatedContextTokens >= 12_000 || input.taskType === "long_context_synthesis" || input.taskType === "research_synthesis") {
    capabilityBucket = "long_context_synthesis";
  } else if (explicitStructuredPrompt || input.taskType === "extraction_classification") {
    capabilityBucket = "structured_extraction";
  } else {
    capabilityBucket = "simple_text";
  }
  reasons.push(`bucket:${capabilityBucket}`);

  const strictOutputContract = detectStrictOutputContract(input.prompt, input.responseFormat, capabilityBucket, input.taskType);
  const verifiable =
    strictOutputContract !== "none" ||
    capabilityBucket === "structured_extraction" ||
    capabilityBucket === "reasoning_math_sql" ||
    (capabilityBucket === "code_tool_use" && (hasToolSchemas || input.taskType !== "repo_qa"));
  if (strictOutputContract !== "none") reasons.push(`contract:${strictOutputContract}`);

  let reasoningNeed = computeBaseReasoningNeed(capabilityBucket, mathSql.complex, blastRadius, toolCount, estimatedContextTokens, input.taskType, input.prompt);
  if (priorTurnFailed) {
    reasoningNeed = REASONING_SCALE[Math.min(REASONING_SCALE.length - 1, REASONING_SCALE.indexOf(reasoningNeed) + 1)]!;
    reasons.push(`reasoning_escalated:${reasoningNeed}`);
  } else {
    reasons.push(`reasoning:${reasoningNeed}`);
  }

  const cacheSwitchPenaltyUsd =
    input.warmModelKeys?.length && estimatedContextTokens >= 1_500
      ? Math.round(Math.min(0.05, ((estimatedContextTokens * 0.65) / 1_000_000) * 1.25) * 100_000) / 100_000
      : 0;
  if (cacheSwitchPenaltyUsd > 0) reasons.push(`warm_cache_switch_penalty_usd:${cacheSwitchPenaltyUsd}`);
  return {
    capabilityBucket, reasoningNeed, authorityRisk, turnCount, priorTurnFailed,
    hasToolSchemas, toolCount, estimatedContextTokens,
    ...(blastRadius ? { workspaceBlastRadius: blastRadius } : {}),
    strictOutputContract, verifiable,
    ...(input.sessionKey ? { sessionKey: input.sessionKey } : {}),
    cacheSwitchPenaltyUsd, reasons
  };
}

export function computeEmpiricalBucketPriors(
  records: ReadonlyArray<EmpiricalOutcomeRecord>,
  nowMs: number = Date.now()
): Map<string, EmpiricalModelPrior> {
  interface Acc {
    modelKey: string;
    bucket: RoutingCapabilityBucket;
    passes: number;
    total: number;
    verifiedPasses: number;
    verifiedTotal: number;
    latencies: number[];
    inputTokens: number[];
    outputTokens: number[];
  }
  const acc = new Map<string, Acc>();
  const add = (bucket: RoutingCapabilityBucket, modelKey: string, weight: number, r: EmpiricalOutcomeRecord) => {
    const key = `${bucket}|${modelKey}`;
    const entry: Acc = acc.get(key) ?? {
      modelKey, bucket, passes: 0, total: 0, verifiedPasses: 0, verifiedTotal: 0,
      latencies: [], inputTokens: [], outputTokens: []
    };
    entry.total += weight;
    if (r.passed) entry.passes += weight;
    if (r.verified) {
      entry.verifiedTotal += weight;
      if (r.passed) entry.verifiedPasses += weight;
    }
    if (r.latencyMs !== undefined && Number.isFinite(r.latencyMs) && r.latencyMs >= 0) entry.latencies.push(r.latencyMs);
    if (isPositiveTokenCount(r.inputTokens) && isNonNegativeTokenCount(r.outputTokens)) {
      entry.inputTokens.push(r.inputTokens!);
      entry.outputTokens.push(r.outputTokens!);
    }
    acc.set(key, entry);
  };
  for (const r of records) {
    if (!r.modelKey) continue;
    const bucket = r.bucket ?? mapTaskTypeToCapabilityBucket(r.taskType);
    const parsedMs = r.timestamp ? Date.parse(r.timestamp) : Number.NaN;
    const weight = Number.isFinite(parsedMs) ? Math.pow(0.5, Math.max(0, nowMs - parsedMs) / HALF_LIFE_MS) : 1;
    add(bucket, r.modelKey, weight, r);
    const baseKey = r.modelKey.replace(/(?::(?:reasoning-(?:none|minimal|low|med|medium|high|xhigh|ultra|max)|tools-[^:]+|steps-\d+))+$/i, "");
    if (baseKey !== r.modelKey) add(bucket, baseKey, weight, r);
  }
  const round = (value: number, places: number) => Math.round(value * 10 ** places) / 10 ** places;
  const priors = new Map<string, EmpiricalModelPrior>();
  for (const [key, e] of acc.entries()) {
    if (e.total <= 0) continue;
    const medianLatencyMs = computeMedian(e.latencies);
    const prior: EmpiricalModelPrior = {
      modelKey: e.modelKey, bucket: e.bucket,
      sampleSize: round(e.total, 2),
      smoothedPassRate: round((ALPHA_PRIOR + e.passes) / (ALPHA_PRIOR + BETA_PRIOR + e.total), 4),
      ...(medianLatencyMs !== undefined ? { medianLatencyMs } : {})
    };
    if (e.verifiedTotal > 0) {
      const interval = wilsonInterval(e.verifiedPasses, e.verifiedTotal);
      prior.verifiedSampleSize = round(e.verifiedTotal, 2);
      prior.verifiedPassRateLowerBound = round(interval.lower, 4);
      prior.verifiedPassRateUpperBound = round(interval.upper, 4);
    }
    if (e.inputTokens.length > 0) {
      prior.medianInputTokens = Math.round(computeMedian(e.inputTokens)!);
      prior.medianOutputTokens = Math.round(computeMedian(e.outputTokens)!);
      prior.tokenSampleSize = e.inputTokens.length;
    }
    priors.set(key, prior);
  }
  return priors;
}

function isPositiveTokenCount(value: number | undefined): boolean {
  return typeof value === "number" && Number.isFinite(value) && value > 0;
}

function isNonNegativeTokenCount(value: number | undefined): boolean {
  return typeof value === "number" && Number.isFinite(value) && value >= 0;
}

function estimateConversationTokens(prompt: string, messages?: ReadonlyArray<{ role: string; content: string }>): number {
  if (!messages?.length) return Math.max(1, Math.ceil(prompt.length / 4));
  const msgChars = messages.reduce((sum, m) => sum + m.content.length, 0);
  const lastUser = [...messages].reverse().find((m) => m.role === "user");
  const extraChars = lastUser && lastUser.content.trim() === prompt.trim() ? 0 : prompt.length;
  return Math.max(1, Math.ceil((msgChars + extraChars) / 4));
}

function detectPriorTurnFailed(
  input: { prompt: string; messages?: ReadonlyArray<{ role: string; content: string }>; retryCount?: number; lastVerificationPassed?: boolean },
  userMessages: ReadonlyArray<{ role: string; content: string }>
): boolean {
  if ((input.retryCount ?? 0) > 0 || input.lastVerificationPassed === false) return true;
  if (input.messages?.some((m) => m.role === "tool" && /\b(?:error|exception|traceback|failed|failing|assertionerror|syntaxerror|typeerror|referenceerror|exit code [1-9]\d*|fatal)\b/i.test(m.content))) return true;
  const correctionRe = /\b(?:wrong|incorrect|not right|still failing|failed|doesn't work|broken|did not|didn't|actually|expected|try again|fix that)\b/i;
  if (userMessages.slice(1).some((m) => correctionRe.test(m.content))) return true;
  const hasPriorTurn = Boolean(input.messages?.some((m) => m.role === "assistant" || m.role === "tool"));
  return hasPriorTurn && userMessages.length <= 1 && correctionRe.test(input.prompt);
}

function stripNegatedClauses(prompt: string): string {
  return prompt
    .replace(/\b(?:do not|don't|dont|never)\s+(?:write|edit|modify|create|build|make|generate|delete|install|commit|deploy|push|drop|rotate)\b(?:(?!\b(?:and|but|then|instead|however)\b)[^,.!?;\n])*/gi, " ")
    .replace(/\bwithout\s+(?:writing|editing|modifying|creating|building|making|generating|deleting|installing|committing|deploying|pushing|dropping|rotating)\b(?:(?!\b(?:and|but|then|instead|however)\b)[^,.!?;\n])*/gi, " ");
}

function resolveWorkspaceBlastRadius(prompt: string, taskType: TaskType | undefined, workspaceAccess: string | undefined, envSignals: WorkspaceEnvironmentSignals | undefined): RoutingContextSignals["workspaceBlastRadius"] {
  const probeRadius = envSignals?.targetProbe?.estimatedBlastRadius;
  if (probeRadius && probeRadius !== "unresolved") return probeRadius;
  if (workspaceAccess === "none") return "none";
  if (/\b(?:across modules|cross[- ]module|entire repo(?:sitory)?|repo(?:sitory)?[- ]wide)\b/i.test(prompt)) return "cross_module_refactor";
  if (taskType === "refactoring") return "multi_file";
  if (taskType && MUTATING_CODE_TASKS.has(taskType)) return /\btypo\b|\bone[- ]liner\b/i.test(prompt) ? "one_liner" : "single_file";
  return workspaceAccess === "workspace_write" ? "single_file" : "none";
}

function detectAuthorityRisk(affirmative: string, workspaceAccess: string | undefined, toolCount: number, taskType: TaskType | undefined, blastRadius: RoutingContextSignals["workspaceBlastRadius"]): ExecutionAuthorityRisk {
  const irreversibleVerb = /\b(?:apply|change|create|delete|deploy|drop|edit|execute|fix|force[- ]push|implement|install|migrate|modify|publish|push|rewrite|rotate|run|send|transfer|truncate|update|write)\b/;
  const irreversibleTarget = /\b(?:production|credential|secret|payment|database\s+migration|live\s+database|prod\s+db|main\s+branch)\b/;
  if (/\b(?:force[- ]push|drop\s+(?:table|database)|truncate\s+table)\b/.test(affirmative) || (irreversibleVerb.test(affirmative) && irreversibleTarget.test(affirmative))) {
    return "irreversible_external";
  }
  if (workspaceAccess === "workspace_write") return "reversible_write";
  if (workspaceAccess === "none" || workspaceAccess === "read_only") return "read_only";
  if ((taskType !== undefined && MUTATING_CODE_TASKS.has(taskType)) || (toolCount > 0 && taskType !== "repo_qa" && taskType !== "review_judging") || (blastRadius !== undefined && blastRadius !== "none")) {
    return "reversible_write";
  }
  if (/\b(?:edit|fix|implement|refactor|install|commit|patch|migrate|modify|delete|write)\b/.test(affirmative) && /\b(?:file|files|disk|config|database|table|record|script|code|patch|migration|repo|repository|branch|spreadsheet|workbook|sheet)\b/.test(affirmative)) {
    return "reversible_write";
  }
  return "read_only";
}

function detectReasoningMathSql(prompt: string, taskType?: TaskType): { matched: boolean; complex: boolean } {
  const hasSqlSelect = /\bSELECT\b[\s\S]+\bFROM\b/i.test(prompt) && /\b(?:WHERE|JOIN|GROUP\s+BY|HAVING|ORDER\s+BY|OVER\s*\(|UNION|WITH\b[\s\S]+\bAS\s*\()/i.test(prompt);
  const hasSqlTask = /\b(?:write|build|construct|fix(?:ing)?|debug(?:ging)?|repair(?:ing)?|optimize|generate)\b[^.!?\n]{0,45}\bsql\s+(?:query|queries|statement)\b/i.test(prompt) || /\bGROUP\s+BY\b[\s\S]*\bHAVING\b/i.test(prompt) || /\bHAVING\s+(?:SUM|COUNT|AVG|MIN|MAX)\s*\(/i.test(prompt);
  const sqlClauses = [/\bJOIN\b/i, /\bGROUP\s+BY\b/i, /\bHAVING\b/i, /\bOVER\s*\(/i, /\bWITH\b[\s\S]+\bAS\s*\(/i, /\bUNION\b/i].filter((re) => re.test(prompt)).length;
  const hasTabular = (prompt.match(/\|[^|\n]+\|/g)?.length ?? 0) >= 4 || (prompt.match(/^\s*[^,\n]+,[^,\n]+,[^,\n]+/gm)?.length ?? 0) >= 3 || (prompt.match(/\(\s*[^,()\n]{1,40},\s*-?\d+(?:\.\d+)?(?:\s*,[^()\n]{1,40})*\s*\)/g)?.length ?? 0) >= 3;
  const hasRelOps = /\b(?:filter|group\s+by|having|aggregate|sum|average|avg|median|rank|top\s+\d+|sorted?\s+by|join|reconcile|subtotal)\b/i.test(prompt);
  const numericCount = prompt.match(/\b\d+(?:\.\d+)?\b/g)?.length ?? 0;
  const hasComboOpt =
    /\b(?:maximi[sz]e|minimi[sz]e|optimal|optimum|knapsack|allocate|schedule|assign|partition|(?:select|choose|pick|find)\s+(?:a\s+|the\s+)?(?:subset|combination|set|items?|tasks?|projects?|options?)|(?:highest|lowest|greatest|smallest|maximum|minimum|largest|best)\s+(?:possible\s+)?(?:total|sum|combined|value|benefit|profit|score|return|utility|cost|weight))\b/i.test(prompt) &&
    /\b(?:budget|capacity|limit|constraint|subject\s+to|at\s+most|at\s+least|cannot\s+exceed|without\s+exceeding|under\s+a\s+budget|within\s+(?:a\s+)?budget)\b|<=|>=|≤|≥/i.test(prompt) &&
    numericCount >= 3;
  const hasStateTrace = /\b(?:step[- ]by[- ]step|trace\s+the\s+(?:state|execution|values?)|simulate|final\s+state|after\s+\d+\s+(?:steps?|iterations?|rounds?|operations?|ticks?)|state\s+machine|topological)\b/i.test(prompt) && (/(?:->|=>)/.test(prompt) || numericCount >= 3);
  const hasMathProof = /\b(?:prove|proof|derive|solve\s+for|system\s+of\s+equations|eigenvalue|integral|derivative|determinant|modulo|recurrence|induction|conditional\s+probability|bayes)\b/i.test(prompt) || /[a-z]\s*[+\-*/^]\s*\d+\s*=\s*\d+|[a-z]\^2/i.test(prompt);
  const matched = hasSqlSelect || hasSqlTask || (hasTabular && hasRelOps) || hasComboOpt || hasStateTrace || hasMathProof || taskType === "spreadsheet_analysis" || taskType === "financial_analysis";
  const complex = sqlClauses >= 2 || (hasComboOpt && numericCount >= 4) || hasStateTrace || hasMathProof;
  return { matched, complex };
}

function detectStrictOutputContract(prompt: string, responseFormat: "text" | "json" | undefined, bucket: RoutingCapabilityBucket, taskType?: TaskType): StrictOutputContract {
  const wantsJson = responseFormat === "json" || /\b(?:valid\s+json|json\s+only|return\s+(?:only\s+)?json|output\s+(?:as\s+)?json|respond\s+(?:only\s+)?(?:in|with)\s+json|strict\s+json|json\s+(?:schema|object|array))\b/i.test(prompt);
  if (wantsJson) {
    if (/\bjson\s+array\b|\barray\s+of\s+(?:json\s+)?objects\b|\btop[- ]level\s+array\b/i.test(prompt)) return "json_array";
    if (/\bjson\s+object\b|\bjson\s+schema\b|\{\s*"[^"]+"\s*:/i.test(prompt)) return "json_object";
    return "json_any";
  }
  if (bucket === "reasoning_math_sql" && (/\b(?:sql\s+query|sql\s+only|select\s+statement)\b/i.test(prompt) || (/\bSELECT\b[\s\S]+\bFROM\b/i.test(prompt) && !/\bexplain\b/i.test(prompt)))) return "sql";
  if ((taskType !== undefined && MUTATING_CODE_TASKS.has(taskType)) || /\b(?:fenced\s+code|code\s+only|return\s+(?:only\s+)?(?:the\s+)?(?:code|function|patch|diff|script))\b/i.test(prompt)) return "code";
  return "none";
}

function computeBaseReasoningNeed(
  bucket: RoutingCapabilityBucket,
  mathSqlComplex: boolean,
  blastRadius: RoutingContextSignals["workspaceBlastRadius"],
  toolCount: number,
  estimatedContextTokens: number,
  taskType: TaskType | undefined,
  prompt: string
): ReasoningNeed {
  if (bucket === "simple_text") {
    return taskType === "business_analysis" || taskType === "review_judging" || (taskType === "planning" && /\b(?:plan|roadmap|strategy|proposal|outline|architecture|milestones?)\b/i.test(prompt)) || estimatedContextTokens >= 2_000 ? "low" : "none";
  }
  if (bucket === "structured_extraction") return estimatedContextTokens >= 2_000 ? "medium" : "low";
  if (bucket === "long_context_synthesis") {
    return estimatedContextTokens >= 32_000 || /\b(?:contradict|reconcile|across\s+(?:all|multiple)\s+documents)\b/i.test(prompt) ? "high" : "medium";
  }
  if (bucket === "reasoning_math_sql") return mathSqlComplex ? "high" : "medium";
  if (blastRadius === "cross_module_refactor") return "high";
  if (blastRadius === "multi_file" || taskType === "refactoring" || toolCount >= 6) return "medium";
  return "low";
}

function computeMedian(values: number[]): number | undefined {
  if (!values.length) return undefined;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? Math.round(sorted[mid]!) : Math.round((sorted[mid - 1]! + sorted[mid]!) / 2);
}

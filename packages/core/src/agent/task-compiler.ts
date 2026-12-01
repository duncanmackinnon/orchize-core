import { randomUUID } from "node:crypto";
import type {
  ClarificationRequest,
  ContextStrategy,
  RiskLevel,
  TaskSpec,
  TaskType,
  VerificationPlan,
  WorkspaceTargetProbeSignals
} from "@orchize/contracts";
import { inferCapabilityRequirements } from "../capabilities/capability-taxonomy.js";
import { classifyTask, stripUntrustedReferenceMaterial } from "../routing/classifier.js";

export interface CompileTaskOptions {
  workspacePath?: string;
  requireConfirmationAboveAmbiguity?: number;
  targetProbe?: WorkspaceTargetProbeSignals;
}

export class TaskCompiler {
  compile(prompt: string, options: CompileTaskOptions = {}): TaskSpec {
    const originalPrompt = prompt.trim();
    if (!originalPrompt) throw new Error("Task prompt is required.");
    const instructionText =
      stripUntrustedReferenceMaterial(originalPrompt) || originalPrompt;

    const classification = classifyTask(instructionText);
    const ambiguity = ambiguityScore(instructionText);
    const normalizedGoal = normalizeGoal(instructionText);
    const deliverables = deriveDeliverables(
      instructionText,
      classification.taskType
    );
    const acceptanceCriteria = deriveAcceptanceCriteria(
      instructionText,
      classification.taskType
    );
    const verification = deriveVerificationPlan(
      instructionText,
      classification.taskType
    );
    const probe = options.targetProbe;
    let scope = deriveScope(instructionText, classification.domain);
    if (probe) {
      if (
        probe.estimatedBlastRadius === "one_liner" ||
        probe.estimatedBlastRadius === "single_file"
      ) {
        scope = "file";
      } else if (probe.estimatedBlastRadius === "multi_file") {
        scope = "module";
      } else if (probe.estimatedBlastRadius === "cross_module_refactor") {
        scope = "repository";
      }
    }
    const clarifications = deriveClarifications(
      instructionText,
      ambiguity,
      classification.riskLevel,
      probe
    );
    const preferredContext = preferredContextFor(classification.taskType);
    const confirmationThreshold =
      options.requireConfirmationAboveAmbiguity ?? 0.58;

    return {
      id: randomUUID(),
      originalPrompt,
      normalizedGoal,
      deliverables,
      acceptanceCriteria,
      constraints: extractList(
        instructionText,
        /(?:must|should|constraint):?\s+([^.;]+)/gi
      ),
      excludedScope: extractList(
        instructionText,
        /(?:do not|don't|exclude|out of scope):?\s+([^.;]+)/gi
      ),
      domain: classification.domain,
      taskType: classification.taskType,
      riskLevel: classification.riskLevel,
      ambiguity,
      confidence: Math.max(0.35, 1 - ambiguity),
      expectedRepositoryScope: scope,
      requiredCapabilities: requiredCapabilities(
        classification.taskType,
        verification
      ),
      capabilityRequirements: inferCapabilityRequirements(
        instructionText,
        classification.taskType
      ),
      preferredContext,
      verification,
      clarifications,
      requiresConfirmation:
        ambiguity >= confirmationThreshold ||
        classification.riskLevel === "high" ||
        classification.riskLevel === "critical" ||
        clarifications.some((item) => item.blocking),
      createdAt: new Date().toISOString()
    };
  }

  confirm(spec: TaskSpec): TaskSpec {
    return {
      ...spec,
      requiresConfirmation: false,
      confirmedAt: new Date().toISOString()
    };
  }
}

function normalizeGoal(prompt: string): string {
  const collapsed = prompt.replace(/\s+/g, " ").trim();
  const imperative = collapsed
    .replace(/^(please|can you|could you|i need you to|i want you to)\s+/i, "")
    .replace(/[.?!]+$/, "");
  return imperative.charAt(0).toUpperCase() + imperative.slice(1);
}

function ambiguityScore(prompt: string): number {
  let score = 0;
  const words = prompt.trim().split(/\s+/).length;
  if (words < 5) score += 0.35;
  else if (words < 10) score += 0.18;
  if (/\b(it|this|that|thing|stuff|better|improve|fix it)\b/i.test(prompt)) {
    score += 0.22;
  }
  if (!/\b(test|build|lint|expected|accept|done|pass|output|file|function)\b/i.test(prompt)) {
    score += 0.18;
  }
  if (/\b(everything|entire|all of it|whatever|somehow)\b/i.test(prompt)) {
    score += 0.2;
  }
  return Math.min(1, score);
}

function deriveDeliverables(prompt: string, taskType: TaskType): string[] {
  if (taskType === "document_work" && /\binfographic\b/i.test(prompt)) {
    return [
      "A polished SVG infographic that communicates the requested topic clearly and accurately"
    ];
  }
  const explicit = extractExplicitDeliverables(prompt);
  if (explicit.length) return explicit;
  switch (taskType) {
    case "bug_fixing":
    case "test_repair":
      return ["A minimal verified code change that resolves the reported failure"];
    case "refactoring":
      return ["A behavior-preserving refactor with updated verification"];
    case "repo_qa":
      return ["An evidence-backed answer with repository file references"];
    case "review_judging":
      return ["A prioritized review with actionable findings"];
    case "business_analysis":
      return ["A decision-ready business analysis with assumptions and tradeoffs"];
    case "financial_analysis":
      return ["A financially coherent analysis with calculations, assumptions, and sensitivities"];
    case "research_synthesis":
      return ["A sourced synthesis that separates evidence, inference, and uncertainty"];
    case "document_work":
      if (/^(?:(?:please|can you|could you)\s+)?summari[sz]e\b/i.test(prompt)) {
        return ["A faithful summary in the requested length and format"];
      }
      if (/^(?:(?:please|can you|could you)\s+)?translate\b/i.test(prompt)) {
        return ["A faithful translation in the requested language and format"];
      }
      return ["A polished document that matches the requested audience and purpose"];
    case "spreadsheet_analysis":
      return ["A reproducible spreadsheet analysis with validated formulas and outputs"];
    case "planning":
      return ["A decision-complete implementation plan"];
    default:
      return ["The requested repository change and verification evidence"];
  }
}

function extractExplicitDeliverables(prompt: string): string[] {
  const matches = [...prompt.matchAll(
    /(?:deliver|create|implement|add|produce|return):?\s+([^.;]+)/gi
  )].map((match) => ({
    verb: match[0]?.slice(0, match[0].indexOf(match[1] ?? "")).trim().replace(/:$/, "").toLowerCase() ?? "",
    description: match[1]?.trim() ?? ""
  })).filter((item) => item.description);

  return matches
    .filter((item, index) => index === 0 || !isPresentationOnlyDirective(item.verb, item.description))
    .map((item) => item.description);
}

function isPresentationOnlyDirective(verb: string, description: string): boolean {
  if (!verb.startsWith("return")) return false;
  const value = description.trim();
  return /^(?:(?:about|approximately|around|between)\s+)?\d{1,5}\s*(?:-|–|—|to)\s*\d{1,5}\s+words?\b/iu.test(value) ||
    /^(?:only\s+)?(?:valid\s+)?(?:json|ya?ml|markdown|plain text|csv|xml|svg)\b/iu.test(value) ||
    /^(?:the\s+)?(?:final\s+)?(?:answer|response|result|output)\s+(?:as|in|with)\b/iu.test(value);
}

function deriveAcceptanceCriteria(prompt: string, taskType: TaskType): string[] {
  const explicit = extractList(
    prompt,
    /(?:acceptance|success|done when|must):?\s+([^.;]+)/gi
  );
  const criteria = [...explicit];
  if (taskType === "document_work" && /\binfographic\b/i.test(prompt)) {
    criteria.push("The deliverable is valid SVG with MIME type image/svg+xml");
    criteria.push("The infographic is clear, accurate, and ready for human review");
  }
  if (["bug_fixing", "test_repair", "code_editing", "refactoring"].includes(taskType)) {
    criteria.push("Relevant tests pass");
    criteria.push("No unrelated files are modified");
  }
  if (taskType === "refactoring") {
    criteria.push("Observable behavior remains unchanged");
  }
  if (!criteria.length) criteria.push("The requested outcome is present and verified");
  return [...new Set(criteria)];
}

function deriveVerificationPlan(
  prompt: string,
  taskType: TaskType
): VerificationPlan {
  const commands = extractList(
    prompt,
    /(?:run|verify with|test command):?\s+`([^`]+)`/gi
  );
  const codeTask = [
    "code_editing",
    "bug_fixing",
    "test_repair",
    "refactoring"
  ].includes(taskType);
  return {
    commands,
    requireTests: codeTask && !/\b(no tests|skip tests)\b/i.test(prompt),
    requireBuild:
      codeTask &&
      /\b(?:compile|typecheck|npm run build|pnpm (?:run )?build|yarn build|run (?:the )?build|build (?:must )?pass(?:es)?)\b/i.test(
        prompt
      ),
    requireLint: /\b(lint|format)\b/i.test(prompt),
    expectedExitCode: 0,
    successCriteria: codeTask
      ? ["Requested behavior is implemented", "Verification exits successfully"]
      : ["Deliverable satisfies the structured task specification"]
  };
}

function deriveScope(
  prompt: string,
  domain: TaskSpec["domain"]
): TaskSpec["expectedRepositoryScope"] {
  if (domain !== "software" && !/\b(repository|repo|codebase)\b/i.test(prompt)) {
    return "none";
  }
  if (/\b(entire|whole|repository|repo-wide|codebase)\b/i.test(prompt)) {
    return "repository";
  }
  if (/\b(module|package|component|service)\b/i.test(prompt)) return "module";
  const explicitFiles = prompt.match(
    /(?:^|[\s("'`])(?:[a-z0-9_@.-]+[\\/])*[a-z0-9_@.-]+\.(?:c|cc|cpp|css|go|html|java|js|jsx|json|md|py|rs|sh|sql|ts|tsx|txt|vue|yaml|yml)(?=$|[.\s)"'`,;:])/gi
  );
  if (explicitFiles?.length === 1) return "file";
  if (/\b(file|function|class|method|line)\b/i.test(prompt)) return "file";
  return "module";
}

function deriveClarifications(
  prompt: string,
  ambiguity: number,
  risk: RiskLevel,
  probe?: WorkspaceTargetProbeSignals
): ClarificationRequest[] {
  const requests: ClarificationRequest[] = [];
  if (probe?.targetAmbiguity === "deictic_unresolved" && probe.candidateSummary.length > 0) {
    requests.push({
      id: randomUUID(),
      question: `Multiple matching UI targets were found in the workspace (${probe.candidateSummary.join(", ")}). Which one should be modified?`,
      reason: "Deictic UI reference cannot determine blast radius without identifying the exact component/file.",
      blocking: true,
      options: probe.candidateSummary
    });
  } else if (ambiguity >= 0.58) {
    requests.push({
      id: randomUUID(),
      question: "What observable result should be used to decide this task is complete?",
      reason: "The prompt does not contain a clear acceptance signal.",
      blocking: true
    });
  }
  if (risk === "critical") {
    requests.push({
      id: randomUUID(),
      question: "Confirm the production or security-sensitive scope before execution.",
      reason: "Critical-risk work requires an explicit human interpretation.",
      blocking: true
    });
  }
  if (/\b(rewrite|large refactor|entire repo)\b/i.test(prompt)) {
    requests.push({
      id: randomUUID(),
      question: "Should compatibility be preserved, or may public behavior change?",
      reason: "The requested scope can materially change public behavior.",
      blocking: true,
      options: ["Preserve compatibility", "Allow documented breaking changes"]
    });
  }
  return requests;
}

function preferredContextFor(taskType: TaskType): ContextStrategy[] {
  switch (taskType) {
    case "bug_fixing":
    case "test_repair":
      return [
        "direct_exploration",
        "workspace_search",
        "lsp_symbols",
        "git_history"
      ];
    case "repo_qa":
      return ["repository_map", "workspace_search", "fts", "vector"];
    case "long_context_synthesis":
      return ["repository_map", "fts", "vector", "graph", "rlm"];
    case "refactoring":
      return [
        "lsp_symbols",
        "repository_map",
        "workspace_search",
        "git_history"
      ];
    case "review_judging":
      return ["git_history", "repository_map", "workspace_search"];
    case "research_synthesis":
    case "business_analysis":
    case "financial_analysis":
      return ["selected_files", "fts", "vector", "long_context"];
    case "document_work":
    case "spreadsheet_analysis":
      return ["selected_files", "workspace_search", "fts"];
    case "completion":
      return ["selected_files", "lsp_symbols"];
    default:
      return ["workspace_search", "selected_files"];
  }
}

function requiredCapabilities(
  taskType: TaskType,
  verification: VerificationPlan
): string[] {
  const capabilities = new Set<string>();
  if (["code_editing", "bug_fixing", "test_repair", "refactoring"].includes(taskType)) {
    capabilities.add("tools");
    capabilities.add("structured_output");
    capabilities.add("code_reasoning");
  }
  if (verification.requireTests) capabilities.add("test_execution");
  if (taskType === "long_context_synthesis") capabilities.add("long_context");
  if (taskType === "research_synthesis") capabilities.add("network_research");
  if (taskType === "spreadsheet_analysis") capabilities.add("structured_output");
  if (taskType === "completion") capabilities.add("fim");
  return [...capabilities];
}

function extractList(prompt: string, pattern: RegExp): string[] {
  return [...prompt.matchAll(pattern)]
    .map((match) => match[1]?.trim())
    .filter((value): value is string => Boolean(value));
}

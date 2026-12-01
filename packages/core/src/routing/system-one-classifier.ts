/**
 * SystemOneClassifier: Jev-Inspired Tiered Decision Architecture for Local Compute & Routing
 *
 * Implements a 3-tier classification hierarchy:
 * - Tier 0: Deterministic Fast Filter (<0.05ms, $0, 0 tokens) for unambiguous patterns.
 * - Tier 1: System-One Semantic Classifier (Jev-style: Choice, Score, Noul) on local compute
 *           providing typed probability distributions and scalar difficulty scoring.
 * - Tier 2: Advisor Mode Interactive Elevation when entropy indicates genuine ambiguity.
 */

import {
  type RiskLevel,
  type TaskDifficultyTier,
  type ReasoningEffort,
  type TaskDomain,
  type TaskType,
  type WorkspaceTargetProbeSignals,
  TASK_TYPES
} from "@orchize/contracts";
import { classifyTask, type Classification } from "./classifier.js";
import { recognizeDeterministicWorkspaceRequest } from "../execution/deterministic-workspace.js";

export type ClassifierDecisionTier =
  | "tier0_deterministic"
  | "tier1_system_one_local"
  | "tier2_advisor_disambiguation";

export interface ChoiceDistribution<T extends string = string> {
  distribution: Record<T, number>;
  topChoice: T;
  topProbability: number;
  secondTopChoice?: T;
  secondTopProbability?: number;
  entropy: number; // Shannon entropy in bits
  margin: number; // topProbability - secondTopProbability
}

export interface ScoreDistribution {
  score: number; // 0.0 - 1.0 continuous scalar
  confidence: number;
  inferredDifficultyTier: TaskDifficultyTier;
  recommendedReasoningEffort: ReasoningEffort;
}

export interface NoulGateResult {
  decision: boolean;
  confidence: number;
  rationale: string;
}

export interface TieredClassificationResult extends Classification {
  decisionTier: ClassifierDecisionTier;
  processingTimeMs: number;
  domainChoice: ChoiceDistribution<TaskDomain>;
  taskTypeChoice: ChoiceDistribution<TaskType>;
  difficulty: ScoreDistribution;
  noulGates: {
    isDumbQuestion: NoulGateResult;
    isDeterministicCodeSearch: NoulGateResult;
    requiresMultiAgentContainer: NoulGateResult;
    requiresIsolatedSandbox: NoulGateResult;
  };
  requiresDisambiguation: boolean;
  disambiguationPrompt?: string;
  candidateChoices?: string[];
}

export interface SystemOneBackend {
  readonly name: string;
  readonly isLocal: boolean;
  evaluate(prompt: string): Promise<{
    domainDistribution: Record<TaskDomain, number>;
    taskTypeDistribution: Record<TaskType, number>;
    difficultyScore: number;
    noulGates: {
      isDumbQuestion: boolean;
      isDeterministicCodeSearch: boolean;
      requiresMultiAgentContainer: boolean;
      requiresIsolatedSandbox: boolean;
    };
  }>;
}

/**
 * Built-in Local System-One Semantic Engine
 * Runs completely on local compute (0 API spend, 0 tokens, ~2-5ms execution time)
 * using subword frequency weighting, Bayesian semantic intent distributions,
 * and complexity calculus.
 */
export class LocalSystemOneEngine implements SystemOneBackend {
  readonly name = "local_system_one_semantic";
  readonly isLocal = true;

  private static readonly DOMAIN_LEXICONS: Record<TaskDomain, string[]> = {
    software: [
      "code", "function", "class", "refactor", "bug", "test", "repo", "repository",
      "endpoint", "typescript", "javascript", "python", "docker", "compile", "build",
      "component", "react", "node", "async", "schema", "database", "git", "diff"
    ],
    finance: [
      "ebitda", "cash flow", "balance sheet", "p&l", "budget", "variance", "forecast",
      "valuation", "discount rate", "npv", "irr", "margin", "revenue", "cfo", "spend",
      "depreciation", "capex", "opex", "financial", "unit economics", "amortization"
    ],
    business: [
      "go-to-market", "marketing", "gtm", "sales", "pricing", "headcount", "hiring",
      "competitor", "vendor", "roi", "customer", "churn", "tam", "pitch", "strategy",
      "proposal", "stakeholder", "org", "brief"
    ],
    research: [
      "research", "paper", "literature", "citations", "survey", "compare", "benchmark",
      "empirical", "landscape", "methodology", "findings", "evaluate", "meta-analysis"
    ],
    operations: [
      "workflow", "inventory", "logistics", "supply", "process", "pipeline", "sla",
      "schedule", "fulfillment", "capacity", "incident", "dispatch", "runbook"
    ],
    general: [
      "summarize", "explain", "rewrite", "translate", "list", "help", "what", "how",
      "draft", "note", "email", "memo", "text"
    ]
  };

  private static readonly TASK_TYPE_LEXICONS: Record<TaskType, string[]> = {
    code_editing: ["edit code", "implement feature", "add function", "modify code", "update script"],
    bug_fixing: ["fix bug", "exception", "error", "crash", "broken", "traceback", "stack trace"],
    test_repair: ["fix test", "failing test", "pytest", "jest", "assert", "test suite", "spec"],
    repo_qa: ["how does", "where is", "explain repo", "inspect directory", "package.json", "find file"],
    refactoring: ["refactor", "extract method", "clean up code", "restructure", "deduplicate"],
    review_judging: ["review", "audit", "critique", "code review", "pr review", "inspect diff"],
    spreadsheet_analysis: ["spreadsheet", "excel", "csv", "workbook", "formula", "pivot table", "vlookup"],
    financial_analysis: ["financial model", "valuation", "variance bridge", "cash flow statement", "balance sheet"],
    business_analysis: ["business case", "pricing model", "vendor comparison", "api cost audit", "cfo plan"],
    research_synthesis: ["research report", "compare vendors", "literature review", "fact check", "citations"],
    document_work: ["draft memo", "infographic", "presentation", "document", "write proposal"],
    planning: ["plan", "roadmap", "implementation plan", "architecture plan", "strategy outline"],
    long_context_synthesis: ["long context", "summarize entire repo", "multi-document synthesis"],
    extraction_classification: ["classify", "extract json", "parse structured", "label dataset"],
    completion: ["complete text", "fill in", "autocomplete"]
  };

  async evaluate(prompt: string): Promise<{
    domainDistribution: Record<TaskDomain, number>;
    taskTypeDistribution: Record<TaskType, number>;
    difficultyScore: number;
    noulGates: {
      isDumbQuestion: boolean;
      isDeterministicCodeSearch: boolean;
      requiresMultiAgentContainer: boolean;
      requiresIsolatedSandbox: boolean;
    };
  }> {
    const text = prompt.toLowerCase();
    const words = text.split(/[\s,.;:!?()[\]{}"'`/\\<>+=_-]+/).filter(Boolean);
    const wordSet = new Set(words);

    // 1. Calculate Choice Distribution for TaskDomain
    const domainScores: Record<TaskDomain, number> = {
      software: 0.05,
      finance: 0.05,
      business: 0.05,
      research: 0.05,
      operations: 0.05,
      general: 0.1
    };

    for (const [domain, keywords] of Object.entries(LocalSystemOneEngine.DOMAIN_LEXICONS) as [TaskDomain, string[]][]) {
      for (const kw of keywords) {
        if (kw.includes(" ")) {
          if (text.includes(kw)) domainScores[domain] += 2.5;
        } else if (wordSet.has(kw)) {
          domainScores[domain] += 1.0;
        }
      }
    }
    const domainDistribution = this.softmax(domainScores);

    // 2. Calculate Choice Distribution for TaskType
    const taskTypeScores: Record<TaskType, number> = {} as any;
    for (const t of TASK_TYPES) taskTypeScores[t] = 0.05;

    for (const [taskType, keywords] of Object.entries(LocalSystemOneEngine.TASK_TYPE_LEXICONS) as [TaskType, string[]][]) {
      for (const kw of keywords) {
        if (text.includes(kw)) taskTypeScores[taskType] += 2.0;
      }
    }
    const taskTypeDistribution = this.softmax(taskTypeScores);

    // 3. Calculate Score Distribution for Difficulty (0.0 to 1.0)
    let difficulty = 0.15; // baseline routine
    if (words.length > 50) difficulty += 0.15;
    if (words.length > 150) difficulty += 0.20;
    if (/distributed|concurren|microservice|multi-tier|full-stack|fullstack|simultaneous ports|sandbox/i.test(text)) {
      difficulty += 0.35;
    }
    if (/refactor across|entire codebase|monorepo|complete system|migration/i.test(text)) {
      difficulty += 0.30;
    }
    if (/formula|balance sheet|variance bridge|irr|discounted cash flow|discount rate|ebitda/i.test(text)) {
      difficulty += 0.38;
    }
    if (/^what is|define |how to syntax|simple|quick|hello|who is/i.test(text.trim())) {
      difficulty = Math.min(difficulty, 0.08); // Trivial query threshold
    }
    const difficultyScore = Math.max(0.02, Math.min(0.98, difficulty));

    // 4. Calculate Noul Gates (Binary classification with high specificity)
    const isDumb =
      (words.length < 15 && /^what is|define|how do you spell|2\s*\+\s*2|meaning of|synonym/i.test(text.trim())) ||
      /^(hi|hello|hey|test)\b/i.test(text.trim());

    const workspaceOp = recognizeDeterministicWorkspaceRequest(prompt);
    const isCodeSearch = workspaceOp?.kind === "locate_file" || workspaceOp?.kind === "exact_literal";

    const requiresMultiAgent =
      /frontend.*backend|concurrent.*ports|multi-tier|multi-agent|different environments|simultaneous ports/i.test(text);

    const requiresIsolatedSandbox =
      /rm -rf|delete database|production migration|npm install|drop table|destroy/i.test(text) ||
      difficultyScore >= 0.70;

    return {
      domainDistribution,
      taskTypeDistribution,
      difficultyScore,
      noulGates: {
        isDumbQuestion: isDumb,
        isDeterministicCodeSearch: isCodeSearch,
        requiresMultiAgentContainer: requiresMultiAgent,
        requiresIsolatedSandbox: requiresIsolatedSandbox
      }
    };
  }

  private softmax<T extends string>(scores: Record<T, number>): Record<T, number> {
    const keys = Object.keys(scores) as T[];
    let sumExp = 0;
    const exps: Record<T, number> = {} as any;

    for (const key of keys) {
      const expVal = Math.exp(scores[key]);
      exps[key] = expVal;
      sumExp += expVal;
    }

    const dist: Record<T, number> = {} as any;
    for (const key of keys) {
      dist[key] = Math.round((exps[key] / (sumExp || 1)) * 10000) / 10000;
    }
    return dist;
  }
}

/**
 * Tiered Task Classifier
 * Orchestrates Tier 0 (Deterministic), Tier 1 (System-One Local), and Tier 2 (Advisor Disambiguation)
 */
export class TieredTaskClassifier {
  private static instance: TieredTaskClassifier;
  private backend: SystemOneBackend;

  constructor(backend: SystemOneBackend = new LocalSystemOneEngine()) {
    if (!backend.isLocal) throw new Error("Orchize requires an in-process routing classifier.");
    this.backend = backend;
  }

  static getInstance(): TieredTaskClassifier {
    if (!TieredTaskClassifier.instance) {
      TieredTaskClassifier.instance = new TieredTaskClassifier();
    }
    return TieredTaskClassifier.instance;
  }

  setBackend(backend: SystemOneBackend): void {
    if (!backend.isLocal) throw new Error("Orchize requires an in-process routing classifier.");
    this.backend = backend;
  }

  getBackend(): SystemOneBackend {
    return this.backend;
  }

  /**
   * Main classification pipeline executing tiered decision flow.
   */
  async classify(
    prompt: string,
    options?: { targetProbe?: WorkspaceTargetProbeSignals }
  ): Promise<TieredClassificationResult> {
    const startTime = performance.now();
    const trimmed = prompt.trim();

    // ------------------------------------------------------------------------
    // Tier 0: Deterministic Fast Filter (<0.05ms, $0.00, 0 tokens)
    // ------------------------------------------------------------------------
    const heuristic = classifyTask(trimmed);
    const workspaceOp = recognizeDeterministicWorkspaceRequest(trimmed);
    const isArithmetic = /^what is \d+\s*[\+\-\*\/]\s*\d+\??$/i.test(trimmed);

    if (workspaceOp || isArithmetic) {
      const duration = Math.round((performance.now() - startTime) * 100) / 100;
      return {
        ...heuristic,
        decisionTier: "tier0_deterministic",
        processingTimeMs: duration,
        domainChoice: this.singletonChoice(heuristic.domain),
        taskTypeChoice: this.singletonChoice(heuristic.taskType),
        difficulty: {
          score: isArithmetic ? 0.05 : 0.1,
          confidence: 0.99,
          inferredDifficultyTier: isArithmetic ? "trivial" : "routine",
          recommendedReasoningEffort: "none"
        },
        noulGates: {
          isDumbQuestion: {
            decision: isArithmetic,
            confidence: 0.99,
            rationale: "Deterministic arithmetic pattern matched"
          },
          isDeterministicCodeSearch: {
            decision: workspaceOp?.kind === "locate_file" || workspaceOp?.kind === "exact_literal",
            confidence: 0.99,
            rationale: "Explicit codebase lookup detected"
          },
          requiresMultiAgentContainer: {
            decision: false,
            confidence: 0.99,
            rationale: "Tier 0 single task"
          },
          requiresIsolatedSandbox: {
            decision: heuristic.riskLevel === "critical",
            confidence: 0.95,
            rationale: `Risk level evaluated as ${heuristic.riskLevel}`
          }
        },
        requiresDisambiguation: false
      };
    }

    // ------------------------------------------------------------------------
    // Tier 1: System-One Semantic Classifier (Local Compute, Jev-Style Primitives)
    // ------------------------------------------------------------------------
    const evalResult = await this.backend.evaluate(trimmed);
    const domainChoice = this.buildChoiceDistribution<TaskDomain>(evalResult.domainDistribution);
    const taskTypeChoice = this.buildChoiceDistribution<TaskType>(evalResult.taskTypeDistribution);

    // Map difficulty scalar (0.0 - 1.0) to DifficultyTier & ReasoningEffort
    const probe = options?.targetProbe;
    let diffScore = evalResult.difficultyScore;
    if (probe) {
      if (probe.estimatedBlastRadius === "one_liner") {
        diffScore = Math.min(diffScore, 0.18);
      } else if (probe.estimatedBlastRadius === "single_file") {
        diffScore = Math.max(diffScore, 0.25);
      } else if (probe.estimatedBlastRadius === "multi_file") {
        diffScore = Math.max(diffScore, 0.52);
      } else if (probe.estimatedBlastRadius === "cross_module_refactor") {
        diffScore = Math.max(diffScore, 0.78);
      }
    }
    let difficultyTier: TaskDifficultyTier = "routine";
    let reasoningEffort: ReasoningEffort = "none";

    if (diffScore >= 0.75) {
      difficultyTier = "frontier";
      reasoningEffort = "high";
    } else if (diffScore >= 0.50) {
      difficultyTier = "demanding";
      reasoningEffort = "medium";
    } else if (diffScore >= 0.20) {
      difficultyTier = "routine";
      reasoningEffort = "low";
    } else {
      difficultyTier = "trivial";
      reasoningEffort = "none";
    }

    const difficulty: ScoreDistribution = {
      score: Math.round(diffScore * 1000) / 1000,
      confidence: Math.round((1 - domainChoice.entropy / 2.58) * 100) / 100,
      inferredDifficultyTier: difficultyTier,
      recommendedReasoningEffort: reasoningEffort
    };

    // ------------------------------------------------------------------------
    // Tier 2: Advisor Mode Interactive Elevation Check
    // Low top confidence and razor-thin margin between top choices indicates genuine ambiguity
    // ------------------------------------------------------------------------
    const deicticAmbiguous =
      probe?.targetAmbiguity === "deictic_unresolved" &&
      probe.candidateSummary.length > 0;
    const isAmbiguous =
      deicticAmbiguous ||
      (domainChoice.topProbability < 0.35 && domainChoice.margin < 0.08) ||
      (domainChoice.entropy > 1.4 && domainChoice.margin < 0.06);

    let decisionTier: ClassifierDecisionTier = "tier1_system_one_local";

    let disambiguationPrompt: string | undefined;
    let candidateChoices: string[] | undefined;

    if (deicticAmbiguous) {
      decisionTier = "tier2_advisor_disambiguation";
      candidateChoices = probe!.candidateSummary;
      disambiguationPrompt =
        `Target reference is ambiguous without workspace context. ` +
        `Found ${probe!.totalMatches} matching UI site(s) across ${probe!.resolvedFiles.length} file(s): ${probe!.candidateSummary.join(", ")}.`;
    } else if (isAmbiguous) {
      decisionTier = "tier2_advisor_disambiguation";
      candidateChoices = [domainChoice.topChoice, domainChoice.secondTopChoice ?? "general"];
      disambiguationPrompt =
        `Task exhibits high semantic entropy (${domainChoice.entropy.toFixed(2)} bits). ` +
        `Intended domain appears split between '${domainChoice.topChoice}' (${Math.round(domainChoice.topProbability * 100)}%) ` +
        `and '${domainChoice.secondTopChoice}' (${Math.round((domainChoice.secondTopProbability ?? 0) * 100)}%).`;
    }

    const duration = Math.round((performance.now() - startTime) * 100) / 100;

    // Use top choices to synthesize final Classification
    const resolvedDomain: TaskDomain = domainChoice.topProbability >= 0.25 ? domainChoice.topChoice : heuristic.domain;
    const resolvedTaskType: TaskType = taskTypeChoice.topProbability >= 0.20 ? taskTypeChoice.topChoice : heuristic.taskType;

    const riskLevel: RiskLevel =
      evalResult.noulGates.requiresIsolatedSandbox || diffScore >= 0.8
        ? "high"
        : heuristic.riskLevel;

    return {
      domain: resolvedDomain,
      taskType: resolvedTaskType,
      riskLevel,
      confidenceTarget: Math.round(domainChoice.topProbability * 100) / 100,
      decisionTier,
      processingTimeMs: duration,
      domainChoice,
      taskTypeChoice,
      difficulty,
      noulGates: {
        isDumbQuestion: {
          decision: evalResult.noulGates.isDumbQuestion,
          confidence: evalResult.noulGates.isDumbQuestion ? 0.95 : 0.80,
          rationale: evalResult.noulGates.isDumbQuestion ? "Ultra-low complexity question" : "Standard complexity"
        },
        isDeterministicCodeSearch: {
          decision: evalResult.noulGates.isDeterministicCodeSearch,
          confidence: 0.92,
          rationale: evalResult.noulGates.isDeterministicCodeSearch ? "Search-only query" : "Active edit work"
        },
        requiresMultiAgentContainer: {
          decision: evalResult.noulGates.requiresMultiAgentContainer,
          confidence: 0.94,
          rationale: evalResult.noulGates.requiresMultiAgentContainer ? "Multi-tier architecture signals detected" : "Single container sufficient"
        },
        requiresIsolatedSandbox: {
          decision: evalResult.noulGates.requiresIsolatedSandbox,
          confidence: 0.90,
          rationale: evalResult.noulGates.requiresIsolatedSandbox ? "High risk or destructive operations" : "Standard sandbox"
        }
      },
      requiresDisambiguation: isAmbiguous,
      disambiguationPrompt,
      candidateChoices
    };
  }

  private buildChoiceDistribution<T extends string>(dist: Record<T, number>): ChoiceDistribution<T> {
    const entries = Object.entries(dist) as [T, number][];
    entries.sort((a, b) => b[1] - a[1]);

    const top = entries[0] ?? (["general", 1.0] as [T, number]);
    const second = entries[1];

    // Shannon entropy: H = - sum(p * log2(p))
    let entropy = 0;
    for (const [, p] of entries) {
      if (p > 0.0001) {
        entropy -= p * Math.log2(p);
      }
    }

    const margin = second ? top[1] - second[1] : 1.0;

    return {
      distribution: dist,
      topChoice: top[0],
      topProbability: top[1],
      secondTopChoice: second?.[0],
      secondTopProbability: second?.[1],
      entropy: Math.round(entropy * 1000) / 1000,
      margin: Math.round(margin * 1000) / 1000
    };
  }

  private singletonChoice<T extends string>(choice: T): ChoiceDistribution<T> {
    return {
      distribution: { [choice]: 1.0 } as Record<T, number>,
      topChoice: choice,
      topProbability: 1.0,
      entropy: 0.0,
      margin: 1.0
    };
  }
}

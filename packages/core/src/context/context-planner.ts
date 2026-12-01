import { randomUUID } from "node:crypto";
import type {
  ContextPlan,
  ContextSource,
  ContextStrategy,
  TaskSpec
} from "@orchize/contracts";

export interface ContextPlannerOptions {
  maxTokens?: number;
  vectorAvailable?: boolean;
  graphAvailable?: boolean;
  /** True only with explicit source boundaries and a configured bounded executor. */
  decompositionAvailable?: boolean;
}

export class ContextPlanner {
  plan(
    task: TaskSpec,
    workspacePath: string | undefined,
    options: ContextPlannerOptions = {}
  ): ContextPlan {
    const maxTokens = options.maxTokens ?? contextBudget(task);
    const selected = selectStrategies(task, options);
    const sources = selected.map((strategy) =>
      sourceFor(strategy, task, workspacePath, maxTokens)
    );

    return {
      id: randomUUID(),
      taskSpecId: task.id,
      strategies: selected,
      sources,
      tokenBudget: maxTokens,
      rationale: explainSelection(task, selected, options),
      createdAt: new Date().toISOString()
    };
  }
}

function selectStrategies(
  task: TaskSpec,
  options: ContextPlannerOptions
): ContextStrategy[] {
  const selected = new Set<ContextStrategy>();
  for (const strategy of task.preferredContext) {
    if (strategy === "vector" && !options.vectorAvailable) continue;
    if (strategy === "graph" && !options.graphAvailable) continue;
    if (strategy === "rlm" && !options.decompositionAvailable) continue;
    selected.add(strategy);
  }

  if (task.expectedRepositoryScope === "repository") {
    selected.add("repository_map");
    selected.add("fts");
    if (options.vectorAvailable) selected.add("vector");
  }
  if (task.taskType === "bug_fixing" || task.taskType === "test_repair") {
    selected.add("direct_exploration");
    selected.add("git_history");
  }
  if (task.taskType === "long_context_synthesis") {
    selected.add("long_context");
  }
  if (options.decompositionAvailable) return ["rlm", ...[...selected].filter(strategy => strategy !== "rlm")].slice(0, 6) as ContextStrategy[];
  if (!selected.size) selected.add("minimal");
  return [...selected].slice(0, 6);
}

function sourceFor(
  strategy: ContextStrategy,
  task: TaskSpec,
  workspacePath: string | undefined,
  totalBudget: number
): ContextSource {
  const estimatedTokens = Math.max(
    500,
    Math.floor(totalBudget / Math.max(1, task.preferredContext.length))
  );
  const descriptions: Record<ContextStrategy, string> = {
    minimal: "Use only the task specification and active editor context.",
    direct_exploration: "Let the controller search and read files iteratively.",
    workspace_search: "Use lexical workspace search for exact code and error terms.",
    selected_files: "Use explicitly selected or active files.",
    repository_map: "Build a compact file, dependency, and test topology.",
    lsp_symbols: "Use language-server symbols, definitions, and references.",
    git_history: "Inspect recent changes, blame, and related commits.",
    fts: "Query the local SQLite full-text repository index.",
    vector: "Use semantic vector retrieval for concept-level recall.",
    graph: "Traverse repository knowledge-graph relationships.",
    long_context: "Pack broad repository context into a long-context model.",
    rlm: "Run bounded sealed programs over retained sources and broker narrower subquestions."
  };
  return {
    id: randomUUID(),
    strategy,
    label: strategy.replaceAll("_", " "),
    rationale: descriptions[strategy],
    query: task.normalizedGoal,
    paths: workspacePath ? [workspacePath] : undefined,
    estimatedTokens,
    selected: true
  };
}

function contextBudget(task: TaskSpec): number {
  if (task.taskType === "completion") return 4_000;
  if (task.taskType === "long_context_synthesis") return 120_000;
  if (task.expectedRepositoryScope === "repository") return 48_000;
  if (task.expectedRepositoryScope === "module") return 24_000;
  return 12_000;
}

function explainSelection(
  task: TaskSpec,
  selected: ContextStrategy[],
  options: ContextPlannerOptions
): string {
  const unavailable: string[] = [];
  if (task.preferredContext.includes("vector") && !options.vectorAvailable) {
    unavailable.push("vector retrieval unavailable; deterministic retrieval selected");
  }
  if (task.preferredContext.includes("graph") && !options.graphAvailable) {
    unavailable.push("graph provider unavailable");
  }
  return [
    `Selected ${selected.join(", ")} for ${task.taskType} at ${task.expectedRepositoryScope} scope.`,
    ...unavailable
  ].join(" ");
}

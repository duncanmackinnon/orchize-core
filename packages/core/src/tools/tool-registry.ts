import type {
  TaskSpec,
  ToolDefinition,
  ToolName,
  ToolSelectionSummary,
  TrustPreset
} from "@orchize/contracts";
import { createHash } from "node:crypto";

const objectSchema = (
  properties: Record<string, unknown>,
  required: string[] = []
): Record<string, unknown> => ({
  type: "object",
  additionalProperties: false,
  properties,
  required
});

const textResult = objectSchema(
  {
    output: { type: "string" },
    metadata: { type: "object" }
  },
  ["output"]
);

const definitions: ToolDefinition[] = [
  define("list_files", "List workspace files.", ["read_workspace"], "read_only", "never", true, {
    path: { type: "string", description: "Optional relative directory scope; results remain relative to the workspace root." },
    glob: { type: "string" },
    limit: { type: "number", minimum: 1, maximum: 5000 }
  }),
  define("read_file", "Read a UTF-8 workspace file.", ["read_workspace"], "read_only", "never", true, {
    path: { type: "string" },
    startLine: { type: "number", minimum: 1 },
    endLine: { type: "number", minimum: 1 }
  }, ["path"]),
  define("retrieve_context", "Retrieve pages of exact content previously condensed by Orchize for this run. Follow nextOffset with the same ticket/query/line filters until null; one page may not contain the whole original. Omit filters to page the entire original.", ["none"], "read_only", "never", true, {
    ticket: { type: "string", pattern: "^ctx_[a-f0-9]{20}$" },
    query: { type: "string", description: "Optional case-insensitive source search, including two surrounding lines. Paging offsets then refer to this query selection." },
    startLine: { type: "number", minimum: 1 },
    endLine: { type: "number", minimum: 1 },
    offset: { type: "number", minimum: 0, maximum: 9007199254740991, description: "Zero-based UTF-16 character offset in the selected content. Use the previous response's nextOffset unchanged." },
    maxCharacters: { type: "number", minimum: 256, maximum: 30000 }
  }, ["ticket"]),
  define("search_workspace", "Search workspace text. Separate literal alternatives with | and optionally scope the search to a relative directory.", ["read_workspace"], "read_only", "never", true, {
    query: { type: "string" },
    glob: { type: "string" },
    path: { type: "string" }
  }, ["query"]),
  define("workspace_symbols", "List language-server workspace symbols.", ["read_workspace"], "read_only", "never", true, {
    query: { type: "string" }
  }),
  define("diagnostics", "Read editor diagnostics.", ["read_workspace"], "read_only", "never", true, {
    path: { type: "string" }
  }),
  define("git_status", "Read Git status.", ["read_workspace"], "read_only", "never", true),
  define("git_diff", "Read Git diff.", ["read_workspace"], "read_only", "never", true, {
    staged: { type: "boolean" }
  }),
  define("git_history", "Read Git history.", ["read_workspace"], "read_only", "never", true, {
    path: { type: "string" },
    limit: { type: "number", minimum: 1, maximum: 100 }
  }),
  define("git_blame", "Read Git blame for a file.", ["read_workspace"], "read_only", "never", true, {
    path: { type: "string" }
  }, ["path"]),
  define("web_fetch", "Fetch bounded public HTTP(S) text without credentials.", ["network"], "supervised", "always", true, {
    url: { type: "string" },
    maxBytes: { type: "number", minimum: 1024, maximum: 1000000 }
  }, ["url"]),
  define("external_design_tool", "Inspect available external UI/UX, component registry, MCP, and design tools without executing them.", ["none"], "read_only", "never", true, {
    action: { enum: ["list", "inspect", "plan"] },
    toolId: { type: "string" },
    intent: { type: "string" }
  }),
  define("run_tests", "Run detected or configured tests. Use command for a complete command, or executable plus args; if both are supplied Orchize safely normalizes known runners such as pytest. Missing test configuration is returned as unavailable evidence, not a model failure.", ["execute"], "supervised", "policy", false, {
    command: { type: "string" },
    executable: { type: "string" },
    args: { type: "array", items: { type: "string" } }
  }),
  define("run_build", "Run the detected or configured build. If the command starts a development server, perform a bounded readiness probe and stop it after startup is confirmed.", ["execute"], "supervised", "policy", false, {
    executable: { type: "string" },
    args: { type: "array", items: { type: "string" } }
  }),
  define("run_lint", "Run the detected or configured linter.", ["execute"], "supervised", "policy", false, {
    executable: { type: "string" },
    args: { type: "array", items: { type: "string" } }
  }),
  define("execute_process", "Execute an executable with explicit arguments.", ["execute"], "supervised", "policy", false, {
    executable: { type: "string" },
    args: { type: "array", items: { type: "string" } },
    stdin: { type: "string" },
    timeoutMs: { type: "number", minimum: 100, maximum: 1_800_000 }
  }, ["executable"]),
  define("run_terminal", "Execute an unrestricted shell string.", ["execute"], "full_access", "always", false, {
    command: { type: "string" }
  }, ["command"]),
  define("inspect_terminal_output", "Read the last process output.", ["read_workspace"], "read_only", "never", true),
  define("write_file", "Write a workspace file.", ["write_workspace"], "supervised", "policy", false, {
    path: { type: "string" },
    content: { type: "string" }
  }, ["path", "content"], true),
  define("apply_diff", "Apply a unified Git patch.", ["write_workspace"], "supervised", "policy", false, {
    diff: { type: "string" }
  }, ["diff"], true),
  define("prepare_environment", "Create an isolated worktree or snapshot.", ["write_workspace", "execute"], "supervised", "policy", false, {
    kind: { enum: ["git_worktree", "snapshot"] },
    runId: { type: "string" },
    baseRef: { type: "string" }
  }, ["kind", "runId"], true),
  define("integrate_environment", "Integrate an isolated run into the active checkout.", ["write_workspace", "execute"], "supervised", "always", false, {
    environmentPath: { type: "string" },
    targetPath: { type: "string" },
    strategy: { enum: ["apply_patch", "merge_commit", "cherry_pick"] }
  }, ["environmentPath", "targetPath"], true),
  define("discard_environment", "Remove an isolated run environment.", ["destructive", "execute"], "supervised", "always", false, {
    environmentPath: { type: "string" }
  }, ["environmentPath"], true),
  ...serviceToolDefinitions()
];

export class ToolRegistry {
  private readonly definitions = new Map<ToolName, ToolDefinition>();

  constructor(items: ToolDefinition[] = definitions) {
    for (const item of items) this.definitions.set(item.name, item);
  }

  get(name: ToolName): ToolDefinition {
    const definition = this.definitions.get(name);
    if (!definition) throw new Error(`Unknown tool: ${name}`);
    return definition;
  }

  resolve(name: string): ToolDefinition {
    const definition = [...this.definitions.values()].find(
      (candidate) => candidate.name === name
    );
    if (!definition) throw new Error(`Model requested unknown tool: ${name}`);
    return definition;
  }

  list(): ToolDefinition[] {
    return [...this.definitions.values()];
  }

  schemaCharacters(tools: ToolDefinition[]): number {
    return schemaCharacters(tools);
  }

  schemaFingerprint(tools: ToolDefinition[]): string {
    return toolSchemaFingerprint(tools);
  }

  forModel(trustPreset: TrustPreset): ToolDefinition[] {
    return this.list().filter(
      (definition) =>
        !LIFECYCLE_TOOLS.has(definition.name) &&
        !ROUTER_SERVICE_TOOLS.has(definition.name) &&
        TRUST_ORDER[definition.minimumTrust] <= TRUST_ORDER[trustPreset]
    );
  }

  selectForModel(options: ToolSelectionOptions): ToolSelectionResult {
    const nonWorkspacePromptTask =
      options.workspaceAccess === "none" ||
      (options.taskSpec !== undefined &&
        options.taskSpec.expectedRepositoryScope === "none" &&
        options.taskSpec.domain !== "software" &&
        options.workspaceAccess !== "selected");
    const eligible = this.forModel(options.trustPreset).filter(
      (tool) =>
        !nonWorkspacePromptTask ||
        !tool.sideEffects.some((effect) =>
          ["read_workspace", "write_workspace", "execute"].includes(effect)
        )
    );
    if (options.implementationRequired) {
      return selectionResult(eligible, eligible.filter(tool => tool.name === "write_file" || tool.name === "apply_diff"),
        "Inspection rounds are exhausted. Propose a concrete implementation from the collected evidence, or ask a blocking clarification; preserve rounds for verification and recovery.");
    }
    if (options.enabled === false) {
      return selectionResult(
        eligible,
        eligible,
        "Tool selection is disabled; all trust-eligible schemas are attached."
      );
    }

    const maxTools = Math.min(
      eligible.length,
      Math.max(4, options.maxTools ?? 10)
    );
    const eligibleByName = new Map(
      eligible.map((definition) => [definition.name, definition])
    );
    const selected = new Set<ToolName>();
    const add = (...names: ToolName[]) => {
      for (const name of names) {
        if (eligibleByName.has(name)) selected.add(name);
      }
    };
    const task = options.taskSpec;
    const prompt = `${options.prompt ?? ""} ${task?.normalizedGoal ?? ""} ${task?.deliverables.join(" ") ?? ""}`.toLowerCase();
    const workspaceTask =
      options.workspaceAccess !== "none" &&
      (task?.expectedRepositoryScope !== "none" ||
        task?.domain === "software");
    const mutationTask = new Set([
      "code_editing",
      "bug_fixing",
      "test_repair",
      "refactoring"
    ]).has(task?.taskType ?? "");
    const workspaceWriteIntent =
      workspaceTask &&
      /\b(create|write|edit|modify|implement|apply|fix|refactor)\b/.test(prompt);
    const writeToolsAllowed =
      mutationTask || workspaceWriteIntent || options.hasWorkspaceMutation === true;

    if (workspaceTask) {
      add("read_file", "search_workspace", "retrieve_context");
    }
    if (
      task?.expectedRepositoryScope === "module" ||
      task?.expectedRepositoryScope === "repository"
    ) {
      add("list_files");
    }
    if (task?.domain === "software") {
      add("diagnostics", "git_status");
    }
    if (
      task?.taskType === "review_judging" ||
      task?.taskType === "bug_fixing" ||
      task?.taskType === "refactoring"
    ) {
      add("git_diff");
    }
    if (mutationTask) add("write_file", "apply_diff", "git_diff");
    if (task?.verification.requireTests) add("run_tests");
    if (task?.verification.requireBuild) add("run_build");
    if (task?.verification.requireLint) add("run_lint");
    if (
      task?.taskType === "research_synthesis" ||
      /\b(web|online|internet|url|http|research)\b/.test(prompt)
    ) {
      add("web_fetch");
    }
    const designIntent = /\b(ui|ux|design|shadcn|stitch|21st|component|mcp)\b/.test(prompt);
    if (designIntent) {
      add("external_design_tool");
    }
    const hasRetrievalTickets = Boolean(
      options.retrievalTickets && options.retrievalTickets > 0
    );
    if (!workspaceTask && hasRetrievalTickets) {
      add("retrieve_context");
    }
    if (
      options.turn !== undefined &&
      options.turn >= 3 &&
      mutationTask &&
      !options.hasWorkspaceMutation
    ) {
      add("write_file", "apply_diff");
    }
    const ranked = eligible
      .filter(
        (definition) =>
          !selected.has(definition.name) &&
          (definition.name !== "retrieve_context" ||
            workspaceTask ||
            hasRetrievalTickets) &&
          (definition.name !== "external_design_tool" || designIntent) &&
          (writeToolsAllowed ||
            (!definition.sideEffects.includes("write_workspace") &&
              !definition.sideEffects.includes("destructive")))
      )
      .map((definition) => ({
        definition,
        score: toolScore(definition, prompt)
      }))
      .sort(
        (left, right) =>
          right.score - left.score ||
          left.definition.name.localeCompare(right.definition.name)
    );
    for (const candidate of ranked) {
      if (selected.size >= maxTools) break;
      if (candidate.score <= 0) continue;
      selected.add(candidate.definition.name);
    }

    if (!selected.size && (workspaceTask || options.workspaceAccess === "selected")) {
      add("read_file", "search_workspace", "list_files");
    }
    const selectedDefinitions = eligible.filter((definition) =>
      selected.has(definition.name)
    );
    return selectionResult(
      eligible,
      selectedDefinitions,
      `Selected ${selectedDefinitions.length} of ${eligible.length} trust-eligible tools for ${task?.taskType ?? "the current task"} using task, verification, phase, and lexical relevance.`
    );
  }

  validateModelCall(
    name: string,
    args: Record<string, unknown>
  ): ToolDefinition {
    const definition = this.resolve(name);
    if (LIFECYCLE_TOOLS.has(definition.name) || ROUTER_SERVICE_TOOLS.has(definition.name)) {
      throw new Error(`${definition.name} is reserved for the Orchize controller.`);
    }
    validateSchema(definition.inputSchema, args, definition.name);
    return definition;
  }
}

function serviceToolDefinitions(): ToolDefinition[] {
  const externalRead = (name: ToolName, description: string) =>
    define(name, description, ["read_external"], "supervised", "always", true, {
      connectionId: { type: "string" },
      resourceId: { type: "string" },
      precondition: { type: "object" }
    }, ["connectionId"]);
  const externalWrite = (name: ToolName, description: string, consequential = false) =>
    define(
      name,
      description,
      consequential ? ["write_external", "schedule_invite"] : ["write_external"],
      "supervised",
      "always",
      false,
      {
        connectionId: { type: "string" },
        resourceId: { type: "string" },
        precondition: { type: "object" },
        idempotencyKey: { type: "string" },
        previewId: { type: "string" }
      },
      ["connectionId", "idempotencyKey", "previewId"]
    );
  return [
    externalRead("google_drive_pick", "Open Picker for an explicit Drive file grant."),
    externalRead("google_drive_inspect", "Inspect an explicitly selected Drive resource."),
    externalRead("google_drive_export", "Export an explicitly selected Drive resource."),
    externalWrite("google_drive_create", "Create an app-owned Drive resource."),
    externalWrite("google_drive_copy", "Copy an explicitly selected Drive resource."),
    externalWrite("google_drive_rename", "Rename an explicitly selected Drive resource."),
    externalWrite("google_drive_move", "Move a selected resource between selected folders."),
    externalRead("google_docs_get", "Read an explicitly selected Google Doc."),
    externalWrite("google_docs_create", "Create a Google Doc."),
    externalWrite("google_docs_batch_update", "Apply a revision-bound targeted Docs update."),
    externalRead("google_sheets_get", "Read Google Sheet metadata."),
    externalRead("google_sheets_batch_get", "Read declared Google Sheet ranges."),
    externalWrite("google_sheets_update", "Update a preimage-bound Sheet range."),
    externalWrite("google_sheets_batch_update", "Apply declared Sheet structure and formatting updates."),
    externalRead("google_slides_get", "Read an explicitly selected Slides presentation."),
    externalWrite("google_slides_create", "Create a Slides presentation."),
    externalWrite("google_slides_batch_update", "Apply a revision-bound targeted Slides update."),
    externalRead("google_slides_thumbnail", "Read a Slides thumbnail for verification."),
    externalRead("google_calendar_freebusy", "Read free/busy from approved owned calendars."),
    externalRead("google_calendar_get", "Read an approved owned Calendar event."),
    externalWrite("google_calendar_create", "Create an owned-calendar event.", true),
    externalWrite("google_calendar_update", "Update an owned-calendar event.", true),
    externalWrite("google_calendar_cancel", "Cancel an owned-calendar event.", true),
    externalRead("google_tasks_list", "Read a user-selected Google Tasks list."),
    externalWrite("google_tasks_create", "Create a task in a selected task list."),
    externalWrite("google_tasks_update", "Update a task with an ETag precondition."),
    externalWrite("google_tasks_move", "Move a task within a selected task list."),
    externalWrite("google_tasks_complete", "Complete a task with an ETag precondition."),
    define(
      "gmail_compose_handoff",
      "Prepare a Gmail compose URL without mailbox access or sending.",
      ["none"],
      "read_only",
      "never",
      true,
      { recipients: { type: "array", items: { type: "string" } }, subject: { type: "string" }, body: { type: "string" } }
    ),
    define(
      "run_sealed_program",
      "Run a hash-bound generated program in the pinned no-network Docker/WSL2 runner.",
      ["sealed_execute"],
      "supervised",
      "always",
      false,
      { manifestHash: { type: "string" }, approvalBinding: { type: "object" } },
      ["manifestHash", "approvalBinding"]
    )
  ];
}

export interface ToolSelectionOptions {
  implementationRequired?: boolean;
  workspaceAccess?: "none" | "selected";
  trustPreset: TrustPreset;
  taskSpec?: TaskSpec;
  prompt?: string;
  turn?: number;
  hasWorkspaceMutation?: boolean;
  retrievalTickets?: number;
  maxTools?: number;
  enabled?: boolean;
}

export interface ToolSelectionResult {
  tools: ToolDefinition[];
  summary: Omit<ToolSelectionSummary, "updatedAt">;
}

const LIFECYCLE_TOOLS = new Set<ToolName>([
  "prepare_environment",
  "integrate_environment",
  "discard_environment"
]);

const ROUTER_SERVICE_TOOLS = new Set<ToolName>([
  ...definitions
    .map((definition) => definition.name)
    .filter((name) =>
      name.startsWith("google_") ||
      name === "gmail_compose_handoff" ||
      name === "run_sealed_program"
    )
]);

const TRUST_ORDER: Record<TrustPreset, number> = {
  read_only: 0,
  supervised: 1,
  workspace_write: 2,
  full_access: 3
};

const LEXICAL_STOPWORDS = new Set([
  "all",
  "and",
  "any",
  "are",
  "but",
  "can",
  "for",
  "from",
  "has",
  "have",
  "into",
  "its",
  "may",
  "not",
  "one",
  "only",
  "optional",
  "out",
  "per",
  "same",
  "such",
  "than",
  "that",
  "the",
  "them",
  "then",
  "this",
  "two",
  "until",
  "use",
  "using",
  "when",
  "with",
  "without"
]);

function toolScore(definition: ToolDefinition, prompt: string): number {
  const terms = new Set(
    prompt
      .split(/[^a-z0-9_]+/)
      .map((term) => term.trim())
      .filter((term) => term.length >= 3 && !LEXICAL_STOPWORDS.has(term))
  );
  const toolTerms = `${definition.name.replaceAll("_", " ")} ${definition.description}`
    .toLowerCase()
    .split(/[^a-z0-9_]+/)
    .filter((term) => Boolean(term) && !LEXICAL_STOPWORDS.has(term));
  let score = 0;
  for (const term of toolTerms) {
    if (terms.has(term)) score += term.length >= 6 ? 3 : 1;
  }
  if (prompt.includes(definition.name)) score += 12;
  if (score > 0 && definition.sideEffects.includes("read_workspace")) score += 0.2;
  return score;
}

function selectionResult(
  eligible: ToolDefinition[],
  selected: ToolDefinition[],
  rationale: string
): ToolSelectionResult {
  const selectedNames = new Set(selected.map((tool) => tool.name));
  const before = schemaCharacters(eligible);
  const after = schemaCharacters(selected);
  const schemaFingerprint = toolSchemaFingerprint(selected);
  return {
    tools: selected,
    summary: {
      eligibleCount: eligible.length,
      selectedCount: selected.length,
      selectedTools: selected.map((tool) => tool.name),
      omittedTools: eligible
        .filter((tool) => !selectedNames.has(tool.name))
        .map((tool) => tool.name),
      schemaCharactersBefore: before,
      schemaCharactersAfter: after,
      schemaCharactersSaved: Math.max(0, before - after),
      schemaFingerprint,
      rationale
    }
  };
}

function schemaCharacters(tools: ToolDefinition[]): number {
  return tools.reduce(
    (sum, tool) =>
      sum +
      JSON.stringify({
        name: tool.name,
        description: tool.description,
        inputSchema: tool.inputSchema
      }).length,
    0
  );
}

function toolSchemaFingerprint(tools: ToolDefinition[]): string {
  return createHash("sha256")
    .update(
      JSON.stringify(
        tools.map((tool) => ({
          name: tool.name,
          description: tool.description,
          inputSchema: tool.inputSchema
        }))
      )
    )
    .digest("hex")
    .slice(0, 20);
}

function define(
  name: ToolName,
  description: string,
  sideEffects: ToolDefinition["sideEffects"],
  minimumTrust: TrustPreset,
  approvalClass: ToolDefinition["approvalClass"],
  idempotent: boolean,
  properties: Record<string, unknown> = {},
  required: string[] = [],
  controllerOnlyWrite = false
): ToolDefinition {
  return {
    name,
    description,
    inputSchema: objectSchema(properties, required),
    outputSchema: textResult,
    sideEffects,
    minimumTrust,
    approvalClass,
    timeoutMs:
      name === "run_tests" || name === "run_build"
        ? 20 * 60_000
        : name === "web_fetch"
          ? 60_000
          : 120_000,
    idempotent,
    controllerOnlyWrite,
    redactOutput: sideEffects.includes("credentials")
  };
}

function validateSchema(
  schemaValue: unknown,
  value: unknown,
  path: string
): void {
  if (!schemaValue || typeof schemaValue !== "object") return;
  const schema = schemaValue as Record<string, unknown>;
  if (Array.isArray(schema.enum) && !schema.enum.includes(value)) {
    throw new Error(
      `Invalid ${path}: expected one of ${schema.enum.map(String).join(", ")}.`
    );
  }
  if (schema.type === "object") {
    if (!value || typeof value !== "object" || Array.isArray(value)) {
      throw new Error(`Invalid ${path}: expected an object.`);
    }
    const object = value as Record<string, unknown>;
    const properties =
      schema.properties && typeof schema.properties === "object"
        ? (schema.properties as Record<string, unknown>)
        : {};
    const required = Array.isArray(schema.required)
      ? schema.required.map(String)
      : [];
    for (const key of required) {
      if (!(key in object)) {
        throw new Error(`Invalid ${path}: missing required property ${key}.`);
      }
    }
    if (schema.additionalProperties === false) {
      const unexpected = Object.keys(object).find((key) => !(key in properties));
      if (unexpected) {
        throw new Error(
          `Invalid ${path}: unexpected property ${unexpected}.`
        );
      }
    }
    for (const [key, item] of Object.entries(object)) {
      if (key in properties) validateSchema(properties[key], item, `${path}.${key}`);
    }
    return;
  }
  if (schema.type === "array") {
    if (!Array.isArray(value)) {
      throw new Error(`Invalid ${path}: expected an array.`);
    }
    for (let index = 0; index < value.length; index += 1) {
      validateSchema(schema.items, value[index], `${path}[${index}]`);
    }
    return;
  }
  if (schema.type === "string" && typeof value !== "string") {
    throw new Error(`Invalid ${path}: expected a string.`);
  }
  if (schema.type === "number" && typeof value !== "number") {
    throw new Error(`Invalid ${path}: expected a number.`);
  }
  if (schema.type === "boolean" && typeof value !== "boolean") {
    throw new Error(`Invalid ${path}: expected a boolean.`);
  }
  if (typeof value === "number") {
    if (typeof schema.minimum === "number" && value < schema.minimum) {
      throw new Error(`Invalid ${path}: value is below ${schema.minimum}.`);
    }
    if (typeof schema.maximum === "number" && value > schema.maximum) {
      throw new Error(`Invalid ${path}: value is above ${schema.maximum}.`);
    }
  }
}

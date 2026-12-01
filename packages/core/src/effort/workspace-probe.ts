import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import type { WorkspaceTargetProbeSignals } from "@orchize/contracts";

const DEFAULT_MAX_FILES = 1_500;
const DEFAULT_MAX_FILE_BYTES = 131_072;
const DEFAULT_MAX_DURATION_MS = 200;

const SKIP_DIRS = new Set([
  ".git",
  "node_modules",
  "dist",
  "build",
  ".next",
  ".nuxt",
  ".orchize",
  ".chat-history",
  ".codex",
  "graphify-out",
  "coverage",
  "__pycache__",
  ".venv",
  "venv",
  "target"
]);

const TEXT_EXTENSIONS = new Set([
  ".ts",
  ".tsx",
  ".js",
  ".jsx",
  ".mjs",
  ".cjs",
  ".vue",
  ".svelte",
  ".html",
  ".htm",
  ".css",
  ".scss",
  ".py",
  ".go",
  ".rs",
  ".java",
  ".kt",
  ".rb",
  ".php",
  ".cs",
  ".sql",
  ".json",
  ".yaml",
  ".yml"
]);

const UI_NOUNS = [
  "button",
  "modal",
  "dialog",
  "navbar",
  "sidebar",
  "header",
  "footer",
  "dropdown",
  "form",
  "input",
  "tab",
  "card",
  "banner",
  "widget",
  "menu",
  "tooltip",
  "toggle",
  "checkbox"
] as const;

const UI_NOUN_PATTERN = new RegExp(
  `\\b(?:this|that|the)\\s+(${UI_NOUNS.join("|")})s?\\b`,
  "i"
);

const PLAIN_WORDS = new Set([
  "the",
  "this",
  "that",
  "with",
  "from",
  "into",
  "across",
  "please",
  "delete",
  "remove",
  "update",
  "change",
  "fix",
  "refactor",
  "smallest",
  "source",
  "file",
  "files",
  "code",
  "function",
  "class",
  "component",
  "test",
  "tests",
  "failing",
  "project",
  "repo",
  "repository",
  "module",
  "package",
  "service",
  "app",
  "page"
]);

const COUPLING_PATTERN =
  /\b(?:fetch\(|axios\.|useMutation|useQuery|useReducer|dispatch\(|createSlice|createStore|redux|zustand|tanstack|trpc|prisma\.|sql|router\.|navigate\(|\/api\/|method:\s*['"](?:POST|DELETE|PUT|PATCH)['"]|analytics\.track|trackEvent)\b/i;

export interface WorkspaceProbeOptions {
  maxFiles?: number;
  maxFileBytes?: number;
  maxDurationMs?: number;
}

export function extractTargetTerms(prompt: string): {
  explicitFiles: string[];
  identifiers: string[];
  uiNouns: string[];
  isDeicticUi: boolean;
} {
  const explicitFiles = [
    ...new Set(
      (
        prompt.match(
          /(?:^|[\s("'`])(?:[a-z0-9_@.-]+[\\/])*[a-z0-9_@.-]+\.(?:ts|tsx|js|jsx|mjs|cjs|py|go|rs|java|kt|rb|php|cs|cpp|c|h|html|css|scss|vue|svelte|json|sql|md)\b/gi
        ) ?? []
      ).map((raw) => raw.replace(/^[\s("'`]+/, "").replace(/\\/g, "/"))
    )
  ];

  const identifiers = new Set<string>();
  for (const match of prompt.matchAll(/[`"']([A-Za-z_][A-Za-z0-9_.-]{1,80})[`"']/g)) {
    const token = match[1]!;
    if (!PLAIN_WORDS.has(token.toLowerCase()) && !explicitFiles.includes(token)) {
      identifiers.add(token);
    }
  }
  for (const match of prompt.matchAll(
    /\b([A-Z][a-zA-Z0-9]{2,}|[a-z]+(?:[A-Z][a-zA-Z0-9]+)+|[a-z]+_[a-z0-9_]+|[a-z]+-[a-z0-9-]+)\b/g
  )) {
    const token = match[1]!;
    if (!PLAIN_WORDS.has(token.toLowerCase()) && !explicitFiles.some((f) => f.includes(token))) {
      identifiers.add(token);
    }
  }

  const uiNouns: string[] = [];
  for (const noun of UI_NOUNS) {
    if (new RegExp(`\\b${noun}s?\\b`, "i").test(prompt)) {
      uiNouns.push(noun);
    }
  }

  const deicticMatch = UI_NOUN_PATTERN.exec(prompt);
  const isDeicticUi = Boolean(
    deicticMatch && explicitFiles.length === 0 && identifiers.size === 0
  );

  return {
    explicitFiles,
    identifiers: [...identifiers],
    uiNouns,
    isDeicticUi
  };
}

function moduleKeyForRelativePath(relPath: string): string {
  const parts = relPath.split("/").filter(Boolean);
  if (parts.length <= 1) return ".";
  if ((parts[0] === "src" || parts[0] === "packages" || parts[0] === "apps") && parts.length >= 3) {
    return `${parts[0]}/${parts[1]}`;
  }
  return parts[0]!;
}

function isTestFilePath(relPath: string): boolean {
  return /\.(?:test|spec)\.[^.]+$/i.test(relPath) || /(?:^|\/)(?:__tests__|tests?)\//i.test(relPath);
}

function buildSearchMatchers(terms: ReturnType<typeof extractTargetTerms>): {
  matchRegexes: RegExp[];
  definitionRegexes: RegExp[];
  queryTerms: string[];
} {
  const queryTerms: string[] = [
    ...terms.explicitFiles,
    ...terms.identifiers
  ];
  const matchRegexes: RegExp[] = [];
  const definitionRegexes: RegExp[] = [];

  for (const file of terms.explicitFiles) {
    const stem = path.basename(file, path.extname(file));
    if (stem && stem.length >= 2 && !PLAIN_WORDS.has(stem.toLowerCase())) {
      const esc = escapeRegex(stem);
      matchRegexes.push(new RegExp(`\\b${esc}\\b`));
      definitionRegexes.push(
        new RegExp(`(?:export|function|class|const|let|def)\\s+${esc}\\b`)
      );
    }
  }

  for (const ident of terms.identifiers) {
    const esc = escapeRegex(ident);
    matchRegexes.push(new RegExp(`\\b${esc}\\b`));
    definitionRegexes.push(
      new RegExp(
        `(?:export\\s+(?:default\\s+)?(?:function|const|class|interface|type)\\s+${esc}\\b|\\b(?:function|class|def)\\s+${esc}\\b|\\bconst\\s+${esc}\\s*=)`
      )
    );
  }

  if (terms.isDeicticUi && terms.uiNouns.length) {
    for (const noun of terms.uiNouns) {
      queryTerms.push(noun);
      const esc = escapeRegex(noun);
      const pascal = noun.charAt(0).toUpperCase() + noun.slice(1);
      if (noun === "button") {
        matchRegexes.push(
          /<button\b|<[A-Z]\w*Button\b|role=["']button["']|type=["'](?:button|submit)["']/
        );
        definitionRegexes.push(
          /<button\b|function\s+\w*Button\b|const\s+\w*Button\s*=/
        );
      } else {
        matchRegexes.push(
          new RegExp(`<${esc}\\b|<[A-Z]\\w*${pascal}\\b|role=["']${esc}["']`, "i")
        );
        definitionRegexes.push(
          new RegExp(`<${esc}\\b|(?:function|const|class)\\s+\\w*${pascal}\\b`, "i")
        );
      }
    }
  }

  return { matchRegexes, definitionRegexes, queryTerms: [...new Set(queryTerms)] };
}

/**
 * Deterministically inspect a local workspace for target symbol/UI/file blast
 * radius before committing a model/effort route. $0 spend, 0 LLM calls.
 */
export function probeWorkspaceTarget(
  prompt: string,
  workspacePath?: string,
  options: WorkspaceProbeOptions = {}
): WorkspaceTargetProbeSignals | undefined {
  if (!workspacePath || !existsSync(workspacePath)) return undefined;
  const terms = extractTargetTerms(prompt);
  if (
    terms.explicitFiles.length === 0 &&
    terms.identifiers.length === 0 &&
    !terms.isDeicticUi
  ) {
    return undefined;
  }

  const maxFiles = Math.max(10, options.maxFiles ?? DEFAULT_MAX_FILES);
  const maxFileBytes = Math.max(1024, options.maxFileBytes ?? DEFAULT_MAX_FILE_BYTES);
  const maxDurationMs = Math.max(10, options.maxDurationMs ?? DEFAULT_MAX_DURATION_MS);
  const started = performance.now();

  const { matchRegexes, definitionRegexes, queryTerms } = buildSearchMatchers(terms);
  if (!matchRegexes.length && !terms.explicitFiles.length) return undefined;

  const candidatePaths: string[] = [];
  const seenAbsolute = new Set<string>();
  const rootResolved = path.resolve(workspacePath);

  // Prioritize explicitly referenced files first so large repos never starve exact targets.
  for (const rel of terms.explicitFiles) {
    const direct = path.resolve(rootResolved, rel);
    if (
      direct.startsWith(rootResolved) &&
      existsSync(direct) &&
      !seenAbsolute.has(direct)
    ) {
      try {
        if (statSync(direct).isFile()) {
          seenAbsolute.add(direct);
          candidatePaths.push(direct);
        }
      } catch {
        // Ignore unreadable candidate.
      }
    }
  }

  let scanTruncated = false;
  const walk = (dir: string): void => {
    if (candidatePaths.length >= maxFiles || performance.now() - started >= maxDurationMs) {
      scanTruncated = true;
      return;
    }
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (candidatePaths.length >= maxFiles || performance.now() - started >= maxDurationMs) {
        scanTruncated = true;
        return;
      }
      if (SKIP_DIRS.has(entry.name)) continue;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(full);
      } else if (entry.isFile()) {
        const ext = path.extname(entry.name).toLowerCase();
        if (!TEXT_EXTENSIONS.has(ext) || /\.min\.(?:js|css)$/i.test(entry.name)) continue;
        if (!seenAbsolute.has(full)) {
          seenAbsolute.add(full);
          candidatePaths.push(full);
        }
      }
    }
  };
  walk(rootResolved);

  const resolvedFiles: string[] = [];
  const definitionFiles: string[] = [];
  const referenceFiles: string[] = [];
  const affectedTestFiles: string[] = [];
  const modules = new Set<string>();
  const candidateSummary: string[] = [];
  let totalMatches = 0;
  let hasStateOrApiCoupling = false;

  const normalizedExplicit = new Set(
    terms.explicitFiles.map((f) => f.replace(/^\.\//, "").toLowerCase())
  );

  for (const absPath of candidatePaths) {
    if (performance.now() - started >= maxDurationMs) {
      scanTruncated = true;
      break;
    }
    let content = "";
    try {
      const st = statSync(absPath);
      if (st.size > maxFileBytes) continue;
      content = readFileSync(absPath, "utf8");
    } catch {
      continue;
    }

    const relPath = path.relative(rootResolved, absPath).split(path.sep).join("/");
    const isExplicitMatch = normalizedExplicit.has(relPath.toLowerCase());
    const lines = content.split(/\r?\n/);
    let fileMatches = 0;
    let firstMatchLine = 0;
    let fileHasDef = false;

    for (let i = 0; i < lines.length; i++) {
      const line = lines[i]!;
      let matchedLine = false;
      for (const re of matchRegexes) {
        if (re.test(line)) {
          matchedLine = true;
          break;
        }
      }
      if (matchedLine) {
        fileMatches += 1;
        if (!firstMatchLine) firstMatchLine = i + 1;
        if (definitionRegexes.some((re) => re.test(line))) {
          fileHasDef = true;
        }
      }
    }

    if (fileMatches === 0 && !isExplicitMatch) continue;

    resolvedFiles.push(relPath);
    totalMatches += Math.max(1, fileMatches);
    modules.add(moduleKeyForRelativePath(relPath));
    if (isTestFilePath(relPath)) {
      affectedTestFiles.push(relPath);
    } else if (fileHasDef) {
      definitionFiles.push(relPath);
    } else {
      referenceFiles.push(relPath);
    }
    if (candidateSummary.length < 5) {
      candidateSummary.push(
        firstMatchLine ? `${relPath}:${firstMatchLine}` : relPath
      );
    }
    if (COUPLING_PATTERN.test(content)) {
      hasStateOrApiCoupling = true;
    }
  }

  let targetAmbiguity: WorkspaceTargetProbeSignals["targetAmbiguity"];
  let estimatedBlastRadius: WorkspaceTargetProbeSignals["estimatedBlastRadius"];

  if (terms.isDeicticUi) {
    if (resolvedFiles.length === 0) {
      targetAmbiguity = "not_found";
      estimatedBlastRadius = "unresolved";
    } else if (resolvedFiles.length > 1 || totalMatches > 1) {
      targetAmbiguity = "deictic_unresolved";
      estimatedBlastRadius = "unresolved";
    } else {
      targetAmbiguity = "exact";
      estimatedBlastRadius =
        affectedTestFiles.length === 0 && !hasStateOrApiCoupling
          ? "one_liner"
          : "single_file";
    }
  } else if (resolvedFiles.length === 0) {
    targetAmbiguity = "not_found";
    estimatedBlastRadius = "unresolved";
  } else if (
    resolvedFiles.length === 1 &&
    referenceFiles.length === 0 &&
    affectedTestFiles.length === 0 &&
    !hasStateOrApiCoupling &&
    totalMatches <= 3
  ) {
    targetAmbiguity = "exact";
    estimatedBlastRadius = "one_liner";
  } else if (
    resolvedFiles.length === 1 &&
    affectedTestFiles.length === 0 &&
    !hasStateOrApiCoupling
  ) {
    targetAmbiguity = "exact";
    estimatedBlastRadius = "single_file";
  } else if (
    resolvedFiles.length >= 5 ||
    modules.size >= 3 ||
    (resolvedFiles.length >= 3 && affectedTestFiles.length >= 1 && hasStateOrApiCoupling)
  ) {
    targetAmbiguity =
      definitionFiles.length > 1 && referenceFiles.length === 0
        ? "multiple_candidates"
        : "exact";
    estimatedBlastRadius = "cross_module_refactor";
  } else {
    targetAmbiguity =
      definitionFiles.length > 1 && referenceFiles.length === 0
        ? "multiple_candidates"
        : "exact";
    estimatedBlastRadius = "multi_file";
  }

  return {
    queryTerms,
    resolvedFiles,
    definitionFiles,
    referenceFiles,
    affectedTestFiles,
    crossModuleCount: modules.size,
    totalMatches,
    hasStateOrApiCoupling,
    targetAmbiguity,
    candidateSummary,
    estimatedBlastRadius,
    probeDurationMs: Math.round((performance.now() - started) * 100) / 100,
    scanTruncated
  };
}

function escapeRegex(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

import { createHash } from "node:crypto";
import { lstat, open, opendir, realpath } from "node:fs/promises";
import path from "node:path";
import type { ToolRequest, ToolResult } from "@orchize/contracts";

export type DeterministicWorkspaceRequest =
  | { kind: "locate_file"; filename: string; directory?: string }
  | { kind: "exact_literal"; literal: string; directory?: string }
  | { kind: "replace_exact_one_liner"; file: string; target: string; replacement: string };

export type DeterministicOneLineEditPlan =
  | {
      unambiguous: true;
      relativeFile: string;
      occurrences: 1;
      lineNumber: number;
      column: number;
      beforeSha256: string;
      afterSha256: string;
      nextContent: string;
      previewDiff: string;
    }
  | {
      unambiguous: false;
      relativeFile: string;
      occurrences: number;
      beforeSha256?: string;
      reason: string;
    };

const JSON_STRING = String.raw`("(?:[^"\\\r\n]|\\.)*")`;
const SCOPE = String.raw` in (?:the )?workspace(?: directory ${JSON_STRING})?`;
const SUFFIX = String.raw`\.?(?:\s+Do not modify files\.)?(?:\s+Do not use (?:a model|models)\.)?`;
const EDIT_SUFFIX = String.raw`\.?(?:\s+Do not use (?:a model|models)\.)?`;
const FILE_REQUEST = new RegExp(`^(?:Find|Locate) (?:the )?file ${JSON_STRING}${SCOPE}${SUFFIX}$`, "iu");
const LITERAL_REQUEST = new RegExp(`^(?:Find|Search for) (?:the )?exact literal ${JSON_STRING}${SCOPE}${SUFFIX}$`, "iu");
const REPLACE_REQUEST = new RegExp(`^(?:Replace|Change) (?:the )?exact (?:text|literal) ${JSON_STRING} with ${JSON_STRING} in (?:the )?(?:workspace )?file ${JSON_STRING}${EDIT_SUFFIX}$`, "iu");
const EXCLUDED_DIRECTORIES = new Set([".git", "node_modules", "dist", "build", ".next", ".venv", "venv", ".ssh", ".aws", ".azure", ".kube"]);
const SENSITIVE_PATH = /(?:^|\/)(?:\.env(?:\.|$)|(?:credentials?|secrets?)(?:[._-]|$))|\.(?:pem|key|p12|pfx)$/iu;
const TEXT_FILE = /\.(?:[cm]?[jt]sx?|py|go|rs|java|kt|c|cc|cpp|h|hpp|cs|php|rb|swift|scala|vue|svelte|css|scss|html|sql|json|ya?ml|toml|md|txt|xml|sh|ps1|ini|cfg)$/iu;
export const DETERMINISTIC_WORKSPACE_LIMITS = Object.freeze({
  entries: 10_000, files: 2_000, depth: 32, fileBytes: 512 * 1024,
  totalBytes: 8 * 1024 * 1024, matches: 100, outputCharacters: 24_000, wallTimeMs: 4_000
});

function safeRelative(value: string): boolean {
  return Boolean(value) && value.length <= 240 && !/[\u0000-\u001f\u007f<>:"|?*]/u.test(value) &&
    !/^[\/\\]/u.test(value) && !value.split(/[\/\\]/u).some((part) => !part || part === "." || part === "..") &&
    !SENSITIVE_PATH.test(value.replaceAll("\\", "/")) &&
    !value.split(/[\/\\]/u).some((part) => EXCLUDED_DIRECTORIES.has(part.toLowerCase()));
}

/** Whole-prompt recognition: extra instructions or unsupported constraints fall through. */
export function recognizeDeterministicWorkspaceRequest(prompt: string): DeterministicWorkspaceRequest | undefined {
  if (prompt.length > 2_000) return undefined;
  const trimmed = prompt.trim();
  const replace = REPLACE_REQUEST.exec(trimmed);
  if (replace) {
    try {
      const target: unknown = JSON.parse(replace[1]!);
      const replacement: unknown = JSON.parse(replace[2]!);
      const file: unknown = JSON.parse(replace[3]!);
      if (
        typeof target !== "string" ||
        typeof replacement !== "string" ||
        typeof file !== "string" ||
        !safeRelative(file) ||
        !TEXT_FILE.test(path.basename(file)) ||
        !target.length ||
        target.length > 256 ||
        replacement.length > 256 ||
        target === replacement ||
        /[\u0000-\u001f\u007f]/u.test(target) ||
        /[\u0000-\u001f\u007f]/u.test(replacement)
      ) {
        return undefined;
      }
      return {
        kind: "replace_exact_one_liner",
        file: file.replaceAll("\\", "/"),
        target,
        replacement
      };
    } catch {
      return undefined;
    }
  }
  const file = FILE_REQUEST.exec(trimmed);
  const literal = file ? undefined : LITERAL_REQUEST.exec(trimmed);
  const match = file ?? literal;
  if (!match) return undefined;
  try {
    const value: unknown = JSON.parse(match[1]!);
    const directory: unknown = match[2] ? JSON.parse(match[2]) : undefined;
    if (typeof value !== "string" || (directory !== undefined && (typeof directory !== "string" || !safeRelative(directory)))) return undefined;
    if (file) return safeRelative(value) ? { kind: "locate_file", filename: value, directory } as DeterministicWorkspaceRequest : undefined;
    if (!value.length || value.length > 256 || /[\u0000-\u001f\u007f]/u.test(value)) return undefined;
    return { kind: "exact_literal", literal: value, directory } as DeterministicWorkspaceRequest;
  } catch { return undefined; }
}

function inside(root: string, candidate: string): boolean {
  const relative = path.relative(root, candidate);
  return relative === "" || (!relative.startsWith(`..${path.sep}`) && relative !== ".." && !path.isAbsolute(relative));
}

async function scopedDirectory(root: string, relative?: string): Promise<string> {
  let current = root;
  for (const segment of relative?.split(/[\/\\]/u) ?? []) {
    current = path.join(current, segment);
    const info = await lstat(current);
    if (info.isSymbolicLink() || !info.isDirectory()) throw new Error("Deterministic search scope must be a regular workspace directory, without links.");
    current = await realpath(current);
    if (!inside(root, current)) throw new Error("Deterministic search scope escapes the selected workspace.");
  }
  return current;
}

/** Runs only inside the existing policy-authorized read tool invocation. No processes or writes. */
export async function executeDeterministicWorkspaceRequest(
  query: DeterministicWorkspaceRequest,
  request: ToolRequest,
  signal?: AbortSignal,
  maximumWallTimeMs: number = DETERMINISTIC_WORKSPACE_LIMITS.wallTimeMs
): Promise<ToolResult> {
  if (query.kind === "replace_exact_one_liner") {
    throw new Error(
      "Deterministic one-line replacements must use prepareDeterministicOneLineEdit and workspace write governance."
    );
  }
  const root = await realpath(String(request.args.cwd ?? ""));
  if (!(await lstat(root)).isDirectory()) throw new Error("A selected workspace directory is required.");
  const scope = await scopedDirectory(root, query.directory);
  const started = Date.now();
  const limits = DETERMINISTIC_WORKSPACE_LIMITS;
  const stopped = new Set<string>();
  const excluded = { directories: 0, sensitive: 0, links: 0, nonText: 0, tooLarge: 0, unreadable: 0 };
  let entriesVisited = 0, filesInspected = 0, bytesRead = 0, outputCharacters = 0;
  const matches: Array<{ file: string; line?: number; column?: number; snippet?: string; snippetStartColumn?: number; sourceSha256?: string }> = [];
  const pending = [{ directory: scope, depth: 0 }];
  const check = (): boolean => {
    if (signal?.aborted) throw new Error("Run paused or cancelled during deterministic workspace inspection.");
    if (Date.now() - started >= Math.max(1, Math.min(maximumWallTimeMs, limits.wallTimeMs))) stopped.add("wall_time_limit");
    return stopped.size === 0;
  };
  const add = (match: typeof matches[number]): boolean => {
    const size = JSON.stringify(match).length;
    if (matches.length >= limits.matches || outputCharacters + size > limits.outputCharacters) {
      stopped.add(matches.length >= limits.matches ? "match_limit" : "output_limit"); return false;
    }
    matches.push(match); outputCharacters += size; return true;
  };
  while (pending.length && check()) {
    const next = pending.pop()!;
    try {
      const directory = await opendir(next.directory);
      for await (const entry of directory) {
        if (!check()) break;
        if (++entriesVisited > limits.entries) { stopped.add("entry_limit"); break; }
        const lexical = path.join(next.directory, entry.name);
        const relative = path.relative(root, lexical).replaceAll("\\", "/");
        if (entry.isSymbolicLink()) { excluded.links += 1; continue; }
        if (SENSITIVE_PATH.test(relative)) { excluded.sensitive += 1; continue; }
        if (entry.isDirectory() && EXCLUDED_DIRECTORIES.has(entry.name.toLowerCase())) { excluded.directories += 1; continue; }
        const info = await lstat(lexical).catch(() => undefined);
        if (!info) { excluded.unreadable += 1; continue; }
        if (info.isSymbolicLink()) { excluded.links += 1; continue; }
        const canonical = await realpath(lexical).catch(() => undefined);
        if (!canonical || !inside(scope, canonical) || !inside(root, canonical)) { excluded.links += 1; continue; }
        if (info.isDirectory()) {
          if (next.depth >= limits.depth) { excluded.directories += 1; continue; }
          pending.push({ directory: canonical, depth: next.depth + 1 }); continue;
        }
        if (!info.isFile()) continue;
        if (filesInspected >= limits.files) { stopped.add("file_limit"); break; }
        filesInspected += 1;
        if (query.kind === "locate_file") {
          const name = query.filename.replaceAll("\\", "/");
          if ((name.includes("/") ? path.relative(scope, canonical).replaceAll("\\", "/") : entry.name) === name) {
            if (!add({ file: relative })) break;
          }
          continue;
        }
        if (!TEXT_FILE.test(entry.name)) { excluded.nonText += 1; continue; }
        if (info.size > limits.fileBytes) { excluded.tooLarge += 1; continue; }
        if (bytesRead + info.size > limits.totalBytes) { stopped.add("byte_limit"); break; }
        try {
          const handle = await open(canonical, "r");
          let buffer: Buffer;
          try {
            const opened = await handle.stat();
            if (!opened.isFile() || opened.dev !== info.dev || opened.ino !== info.ino) { excluded.links += 1; continue; }
            if (opened.size > limits.fileBytes || bytesRead + opened.size > limits.totalBytes) { excluded.tooLarge += 1; continue; }
            const storage = Buffer.alloc(Math.min(limits.fileBytes + 1, opened.size + 1));
            let readBytes = 0;
            while (readBytes < storage.length && check()) {
              const read = await handle.read(storage, readBytes, storage.length - readBytes, readBytes);
              if (!read.bytesRead) break;
              readBytes += read.bytesRead;
            }
            bytesRead += readBytes;
            if (!check()) break;
            if (readBytes > limits.fileBytes) { excluded.tooLarge += 1; continue; }
            if ((await handle.stat()).size !== readBytes) { excluded.unreadable += 1; continue; }
            buffer = storage.subarray(0, readBytes);
          } finally { await handle.close(); }
          const content = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(buffer);
          if (content.includes("\0")) { excluded.nonText += 1; continue; }
          const sourceSha256 = createHash("sha256").update(buffer).digest("hex");
          let lineNumber = 0;
          for (const line of content.split(/\r?\n/u)) {
            lineNumber += 1;
            if (!check()) break;
            const column = line.indexOf(query.literal);
            if (column < 0) continue;
            const start = Math.max(0, column - 100);
            if (!add({ file: relative, line: lineNumber, column: column + 1, snippet: line.slice(start, start + 512), snippetStartColumn: start + 1, sourceSha256 })) break;
          }
        } catch (error) {
          if (signal?.aborted) throw error;
          excluded.unreadable += 1;
        }
      }
    } catch (error) {
      if (signal?.aborted) throw error;
      excluded.unreadable += 1;
    }
  }
  const description = query.kind === "exact_literal"
    ? `Exact, case-sensitive literal search for ${JSON.stringify(query.literal)}`
    : `Exact, case-sensitive file lookup for ${JSON.stringify(query.filename)}`;
  const coverage = `Inspected ${filesInspected} file entries in ${query.directory ? JSON.stringify(query.directory) : "the selected workspace"}. Coverage is limited to eligible files: generated/dependency directories, links and sensitive paths are excluded${query.kind === "exact_literal" ? "; only bounded UTF-8 text files are read" : ""}.`;
  const output = `${description}.\n\n${matches.length ? JSON.stringify(matches, null, 2) : "No matches were found in the inspected eligible files."}\n\n${coverage}\n${stopped.size ? `Stopped at: ${[...stopped].join(", ")}; additional matches may exist.` : "This is not an exhaustive search of excluded files."}\nNo model inference was used. No files were changed.`;
  return {
    requestId: request.id, taskId: request.taskId, ok: true, output,
    metadata: { executor: "deterministic_workspace_v1", query, matching: "case_sensitive_literal", matches,
      entriesVisited, filesInspected, bytesRead, excluded, stoppedAt: [...stopped], limits, exhaustive: false,
      modelCalls: 0, inputTokens: 0, outputTokens: 0, modelCostUsd: 0, durationMs: Date.now() - started }
  };
}

/**
 * Prepares an unambiguous one-line exact-literal replacement without mutating
 * disk. Any missing or multi-match target returns `unambiguous: false` so the
 * caller can safely fall back to a model or human decision.
 */
export async function prepareDeterministicOneLineEdit(
  query: Extract<DeterministicWorkspaceRequest, { kind: "replace_exact_one_liner" }>,
  workspacePath: string,
  signal?: AbortSignal
): Promise<DeterministicOneLineEditPlan> {
  if (signal?.aborted) throw new Error("Run paused or cancelled before deterministic one-line edit.");
  const root = await realpath(workspacePath);
  if (!(await lstat(root)).isDirectory()) throw new Error("A selected workspace directory is required.");
  const normalizedRelative = query.file.replaceAll("\\", "/");
  if (!safeRelative(normalizedRelative) || !TEXT_FILE.test(path.basename(normalizedRelative))) {
    return {
      unambiguous: false,
      relativeFile: normalizedRelative,
      occurrences: 0,
      reason: "Target path is outside eligible workspace text files."
    };
  }
  const segments = normalizedRelative.split("/");
  const parentSegments = segments.slice(0, -1);
  let parentDir = root;
  for (const seg of parentSegments) {
    parentDir = path.join(parentDir, seg);
    const info = await lstat(parentDir).catch(() => undefined);
    if (!info || info.isSymbolicLink() || !info.isDirectory()) {
      return {
        unambiguous: false,
        relativeFile: normalizedRelative,
        occurrences: 0,
        reason: "Target parent directory does not exist or traverses a link."
      };
    }
    parentDir = await realpath(parentDir);
    if (!inside(root, parentDir)) {
      return {
        unambiguous: false,
        relativeFile: normalizedRelative,
        occurrences: 0,
        reason: "Target directory escapes the selected workspace."
      };
    }
  }
  const lexicalTarget = path.join(parentDir, segments[segments.length - 1]!);
  const fileStat = await lstat(lexicalTarget).catch(() => undefined);
  if (!fileStat || fileStat.isSymbolicLink() || !fileStat.isFile()) {
    return {
      unambiguous: false,
      relativeFile: normalizedRelative,
      occurrences: 0,
      reason: "Target file does not exist as a regular workspace file."
    };
  }
  const canonicalFile = await realpath(lexicalTarget);
  if (!inside(root, canonicalFile)) {
    return {
      unambiguous: false,
      relativeFile: normalizedRelative,
      occurrences: 0,
      reason: "Target file escapes the selected workspace."
    };
  }
  if (fileStat.size > DETERMINISTIC_WORKSPACE_LIMITS.fileBytes) {
    return {
      unambiguous: false,
      relativeFile: normalizedRelative,
      occurrences: 0,
      reason: `Target file exceeds the ${DETERMINISTIC_WORKSPACE_LIMITS.fileBytes}-byte deterministic limit.`
    };
  }

  const handle = await open(canonicalFile, "r");
  let buffer: Buffer;
  try {
    const opened = await handle.stat();
    if (!opened.isFile() || opened.dev !== fileStat.dev || opened.ino !== fileStat.ino) {
      return {
        unambiguous: false,
        relativeFile: normalizedRelative,
        occurrences: 0,
        reason: "Target file changed identity during inspection."
      };
    }
    buffer = await handle.readFile();
  } finally {
    await handle.close();
  }

  let content: string;
  try {
    content = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(buffer);
  } catch {
    return {
      unambiguous: false,
      relativeFile: normalizedRelative,
      occurrences: 0,
      reason: "Target file is not valid UTF-8 text."
    };
  }
  if (content.includes("\0")) {
    return {
      unambiguous: false,
      relativeFile: normalizedRelative,
      occurrences: 0,
      reason: "Target file contains binary NUL bytes."
    };
  }

  const beforeSha256 = createHash("sha256").update(buffer).digest("hex");
  let occurrences = 0;
  let firstOffset = -1;
  let searchFrom = 0;
  while (searchFrom <= content.length - query.target.length) {
    const found = content.indexOf(query.target, searchFrom);
    if (found < 0) break;
    if (occurrences === 0) firstOffset = found;
    occurrences += 1;
    searchFrom = found + query.target.length;
  }

  if (occurrences === 0) {
    return {
      unambiguous: false,
      relativeFile: normalizedRelative,
      occurrences: 0,
      beforeSha256,
      reason: `Exact literal ${JSON.stringify(query.target)} was not found in ${normalizedRelative}.`
    };
  }
  if (occurrences > 1) {
    return {
      unambiguous: false,
      relativeFile: normalizedRelative,
      occurrences,
      beforeSha256,
      reason: `Found ${occurrences} exact matches for ${JSON.stringify(query.target)} in ${normalizedRelative}; deterministic one-line edit requires exactly 1 match.`
    };
  }

  const prefix = content.slice(0, firstOffset);
  const lineNumber = prefix.split(/\r?\n/u).length;
  const lastNewline = Math.max(prefix.lastIndexOf("\n"), prefix.lastIndexOf("\r"));
  const column = firstOffset - lastNewline;
  const nextContent =
    content.slice(0, firstOffset) +
    query.replacement +
    content.slice(firstOffset + query.target.length);
  const afterSha256 = createHash("sha256")
    .update(Buffer.from(nextContent, "utf8"))
    .digest("hex");
  const oldLines = content.split(/\r?\n/u);
  const newLines = nextContent.split(/\r?\n/u);
  const beforeLine = oldLines[lineNumber - 1] ?? "";
  const afterLine = newLines[lineNumber - 1] ?? "";
  const previewDiff = [
    `--- a/${normalizedRelative}`,
    `+++ b/${normalizedRelative}`,
    `@@ -${lineNumber},1 +${lineNumber},1 @@`,
    `-${beforeLine}`,
    `+${afterLine}`
  ].join("\n");

  return {
    unambiguous: true,
    relativeFile: normalizedRelative,
    occurrences: 1,
    lineNumber,
    column,
    beforeSha256,
    afterSha256,
    nextContent,
    previewDiff
  };
}

import type { ToolName, ToolRequest, ToolResult } from "@orchize/contracts";
import { spawn, type ChildProcess } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import {
  cp,
  lstat,
  mkdir,
  readFile,
  readdir,
  realpath,
  rm,
  stat,
  writeFile
} from "node:fs/promises";
import path from "node:path";
import {
  assertExactHostExecutionApproval,
  INTERNAL_HOST_EXECUTION_POLICY_KEY,
  type BoundHostCommand,
  type HostExecutionBinding
} from "../policy/policy-engine.js";
import {
  MANAGED_ENV_ROOT,
  canonicalManagedEnvironmentPath,
  captureManagedIntegrationPlan,
  inspectSafeTargetFile,
  managedEnvironmentStateMatches,
  managedIntegrationPreview,
  snapshotBaselinePath,
  type ManagedEnvironmentApprovalState,
  type ManagedEnvironmentChange,
  type ManagedIntegrationPlan
} from "../execution/managed-environment-state.js";

const EXCLUDED_DIRECTORIES = new Set([
  ".git",
  "node_modules",
  "dist",
  "build",
  ".next",
  ".venv",
  "venv"
]);

const DISCOVERY_EXCLUDED_DIRECTORIES = new Set([".agents", ".codex", ".chat-history", "graphify-out"]);

const SERVER_STARTUP_TIMEOUT_MS = 45_000;
const SERVER_READY_PATTERN =
  /(?:^|\n)\s*(?:(?:\*\s*)?Running on|Uvicorn running on|Application startup complete|Local:\s*|ready - started server on|listening (?:at|on))\s+https?:\/\//i;

interface ProcessResult {
  output: string;
  exitCode: number;
  completionReason?: "startup_confirmed";
}

export interface SealedWorkspaceCommandInput {
  workspace: string;
  command: { executable: string; args: string[] };
  expectedExitCode: number;
}

export type SealedWorkspaceCommandExecutor = (
  input: SealedWorkspaceCommandInput
) => Promise<{ output: string; exitCode: number; workspaceTreeSha256?: string }>;

export type ProjectCommand =
  | { executable: string; args: string[] }
  | { shell: string }
  | { unavailable: string; reason: "no_supported_command" | "interactive_command" };

const LOCAL_TOOLS = new Set<ToolName>([
  "list_files",
  "read_file",
  "write_file",
  "apply_diff",
  "execute_process",
  "run_terminal",
  "inspect_terminal_output",
  "search_workspace",
  "workspace_symbols",
  "diagnostics",
  "run_tests",
  "run_build",
  "run_lint",
  "git_status",
  "git_diff",
  "git_history",
  "git_blame",
  "prepare_environment",
  "integrate_environment",
  "discard_environment"
]);

export class LocalToolExecutor {
  private lastTerminalOutput = "";
  private sealedCommandExecutor?: SealedWorkspaceCommandExecutor;

  setSealedCommandExecutor(executor: SealedWorkspaceCommandExecutor): void {
    this.sealedCommandExecutor = executor;
  }

  canExecute(tool: ToolName): boolean {
    return LOCAL_TOOLS.has(tool);
  }

  async execute(request: ToolRequest, signal?: AbortSignal): Promise<ToolResult> {
    throwIfAborted(signal);
    const workspace = await this.workspacePath(request);
    let output = "";
    let metadata: Record<string, unknown> | undefined;

    switch (request.tool) {
      case "list_files": {
        const scope = typeof request.args.path === "string"
          ? await this.safeExistingPath(workspace, request.args.path, "directory") : workspace;
        const files = await listFiles(
          scope,
          Number(request.args.limit ?? 500),
          String(request.args.glob ?? "")
        );
        output = files.map(file => path.relative(workspace, path.join(scope, file))).join("\n");
        metadata = { count: files.length };
        break;
      }
      case "read_file": {
        const content = await readFile(
          await this.safeExistingPath(
            workspace,
            String(request.args.path ?? ""),
            "file"
          ),
          "utf8"
        );
        const start = Math.max(1, Number(request.args.startLine ?? 1));
        const end = Math.max(
          start,
          Number(request.args.endLine ?? Number.MAX_SAFE_INTEGER)
        );
        output = content
          .split(/\r?\n/)
          .slice(start - 1, end)
          .map((line, index) => `${start + index}: ${line}`)
          .join("\n");
        break;
      }
      case "write_file": {
        this.requireApprovedWrite(request);
        const destination = await this.safeWritePath(
          workspace,
          String(request.args.path ?? "")
        );
        const nextContent = String(request.args.content ?? "");
        let previousContent: string | undefined;
        try {
          previousContent = await readFile(destination, "utf8");
        } catch {
          previousContent = undefined;
        }
        const changed = previousContent !== nextContent;
        if (changed) {
          await mkdir(path.dirname(destination), { recursive: true });
          await writeFile(destination, nextContent, "utf8");
        }
        output = changed ? "File written." : "File already matched; no change made.";
        metadata = { path: destination, changed };
        break;
      }
      case "apply_diff": {
        this.requireApprovedWrite(request);
        const diff = String(request.args.diff ?? "");
        await this.assertPatchPathsSafe(workspace, diff);
        // Generated diffs can have incorrect hunk counts. Recount the supplied
        // lines deterministically; Git must still match the original context.
        const result = await runProcessResult(
          "git",
          ["apply", "--recount", "--whitespace=nowarn", "-"],
          workspace,
          diff.endsWith("\n") ? diff : `${diff}\n`,
          120_000,
          signal
        );
        if (result.exitCode !== 0) {
          throw new Error(`git apply failed.\n${result.output}`);
        }
        output = result.output || "Patch applied.";
        metadata = { exitCode: result.exitCode, changed: true };
        break;
      }
      case "execute_process": {
        const executable = String(request.args.executable ?? "").trim();
        const args = stringArray(request.args.args);
        await this.requireApprovedHostExecution(request, {
          kind: "process",
          executable,
          args
        });
        const result = await runProcessResult(
          executable,
          args,
          workspace,
          typeof request.args.stdin === "string" ? request.args.stdin : undefined,
          Number(request.args.timeoutMs ?? 120_000),
          signal
        );
        output = result.output;
        metadata = { exitCode: result.exitCode, executable, args };
        this.lastTerminalOutput = output;
        break;
      }
      case "run_terminal": {
        const command = String(request.args.command ?? "");
        await this.requireApprovedHostExecution(request, {
          kind: "shell",
          command
        });
        const result = await runShellResult(
          command,
          workspace,
          20 * 60_000,
          signal
        );
        output = result.output;
        metadata = { exitCode: result.exitCode };
        this.lastTerminalOutput = output;
        break;
      }
      case "inspect_terminal_output":
        output = this.lastTerminalOutput;
        break;
      case "search_workspace": {
        const searchRoot =
          typeof request.args.path === "string"
            ? await this.safeExistingPath(
                workspace,
                request.args.path,
                "directory"
              )
            : workspace;
        output = await searchWorkspace(
          workspace,
          searchRoot,
          String(request.args.query ?? ""),
          String(request.args.glob ?? "")
        );
        break;
      }
      case "workspace_symbols":
        output =
          "Workspace symbol lookup requires the desktop language-service broker; router-side fallback returned no symbols.";
        metadata = { unavailable: "desktop_language_service" };
        break;
      case "diagnostics":
        output =
          "Editor diagnostics require the desktop language-service broker; router-side fallback returned no diagnostics.";
        metadata = { unavailable: "desktop_language_service" };
        break;
      case "run_tests":
      case "run_build":
      case "run_lint": {
        const command = await resolveProjectCommand(request, workspace);
        if ("unavailable" in command) {
          output = command.unavailable;
          metadata = {
            verificationAvailable: false,
            reason: command.reason
          };
          this.lastTerminalOutput = output;
          break;
        }
        if (
          request.args[INTERNAL_HOST_EXECUTION_POLICY_KEY] === "sealed_only"
        ) {
          if ("shell" in command) {
            throw new Error(
              "The sealed runner requires an executable plus arguments; unrestricted shell verification has no host fallback."
            );
          }
          if (!this.sealedCommandExecutor) {
            throw new Error(
              "The sealed runner is not configured, so autonomous verification cannot execute. Host execution has no fallback."
            );
          }
          const result = await this.sealedCommandExecutor({
            workspace,
            command,
            expectedExitCode: 0
          });
          output = result.output;
          metadata = {
            exitCode: result.exitCode,
            command,
            executionBoundary: "sealed_runner",
            workspaceTreeSha256: result.workspaceTreeSha256,
            network: "disabled"
          };
          this.lastTerminalOutput = output;
          break;
        }
        await this.requireApprovedHostExecution(
          request,
          "shell" in command
            ? { kind: "shell", command: command.shell }
            : {
                kind: "process",
                executable: command.executable,
                args: command.args
              }
        );
        const startupProbe =
          request.tool === "run_build" && isLikelyServerCommand(command);
        const result =
          "shell" in command
            ? await runShellResult(command.shell, workspace, 20 * 60_000, signal)
            : await runProcessResult(
                command.executable,
                command.args,
                workspace,
                undefined,
                startupProbe ? SERVER_STARTUP_TIMEOUT_MS : 20 * 60_000,
                signal,
                request.tool === "run_build" ? SERVER_READY_PATTERN : undefined
              );
        output =
          result.completionReason === "startup_confirmed"
            ? `${result.output.trim()}\n\n[Orchize confirmed the development server became ready, then stopped the startup probe so the agent could continue.]`
            : result.output;
        metadata = {
          exitCode: result.exitCode,
          command,
          startupConfirmed: result.completionReason === "startup_confirmed"
        };
        this.lastTerminalOutput = output;
        break;
      }
      case "git_status": {
        if (request.args.environmentKind === "snapshot") {
          const plan = await captureManagedIntegrationPlan(workspace, snapshotBaselinePath(workspace), "snapshot");
          output = plan.state.changes.length
            ? plan.state.changes.map(change => `${change.change === "added" ? "A" : change.change === "deleted" ? "D" : "M"} ${change.path}`).join("\n")
            : "No snapshot changes relative to the immutable baseline.";
          metadata = { exitCode: 0, environmentKind: "snapshot", changes: plan.state.changes };
          break;
        }
        const result = await runProcessResult(
          "git",
          ["status", "--short", "--branch"],
          workspace,
          undefined,
          120_000,
          signal
        );
        output = result.output;
        metadata = { exitCode: result.exitCode };
        break;
      }
      case "git_diff": {
        if (request.args.environmentKind === "snapshot") {
          const plan = await captureManagedIntegrationPlan(workspace, snapshotBaselinePath(workspace), "snapshot");
          output = await managedIntegrationPreview(plan.state) || "No snapshot changes relative to the immutable baseline.";
          metadata = { exitCode: 0, environmentKind: "snapshot", changes: plan.state.changes, staged: false };
          break;
        }
        const args = [
          "diff",
          "--no-ext-diff",
          "--binary",
          ...(request.args.staged ? ["--cached"] : [])
        ];
        const result = await runProcessResult(
          "git",
          args,
          workspace,
          undefined,
          120_000,
          signal
        );
        output = result.output;
        metadata = { exitCode: result.exitCode };
        break;
      }
      case "git_history": {
        if (request.args.environmentKind === "snapshot") {
          output = "This isolated snapshot has no Git history. Inspect source files or the snapshot diff; do not infer commit history.";
          metadata = { exitCode: 0, historyAvailable: false };
          break;
        }
        const limit = Math.min(100, Math.max(1, Number(request.args.limit ?? 20)));
        const args = [
          "log",
          `-${limit}`,
          "--date=iso-strict",
          "--pretty=format:%h%x09%ad%x09%an%x09%s"
        ];
        if (typeof request.args.path === "string") {
          args.push(
            "--",
            await this.safeWorkspaceRelativePath(
              workspace,
              request.args.path,
              false
            )
          );
        }
        const result = await runProcessResult(
          "git",
          args,
          workspace,
          undefined,
          120_000,
          signal
        );
        output = result.output;
        metadata = { exitCode: result.exitCode };
        break;
      }
      case "git_blame": {
        if (request.args.environmentKind === "snapshot") {
          output = "This isolated snapshot has no Git blame information. Source content and snapshot changes remain available.";
          metadata = { exitCode: 0, historyAvailable: false };
          break;
        }
        const blamePath = await this.safeWorkspaceRelativePath(
          workspace,
          String(request.args.path ?? ""),
          true
        );
        const result = await runProcessResult(
          "git",
          ["blame", "--line-porcelain", "--", blamePath],
          workspace,
          undefined,
          120_000,
          signal
        );
        output = result.output;
        metadata = { exitCode: result.exitCode };
        break;
      }
      case "prepare_environment": {
        this.requireApprovedWrite(request);
        await this.requireApprovedHostExecution(request);
        const prepared = await prepareEnvironment(
          workspace,
          String(request.args.kind ?? ""),
          String(request.args.runId ?? ""),
          typeof request.args.baseRef === "string"
            ? request.args.baseRef
            : "HEAD",
          signal
        );
        output = prepared.workingPath;
        metadata = prepared;
        break;
      }
      case "integrate_environment": {
        this.requireApprovedWrite(request);
        const binding = await this.requireApprovedHostExecution(request);
        const environmentPath = await this.managedEnvironmentPath(
          String(request.args.environmentPath ?? "")
        );
        const targetPath = await this.canonicalDirectory(
          String(request.args.targetPath ?? workspace)
        );
        const integrated = await integrateManagedEnvironment(
          environmentPath,
          targetPath,
          binding.managedEnvironmentState,
          signal
        );
        output = integrated.output;
        metadata = integrated.metadata;
        break;
      }
      case "discard_environment": {
        this.requireApprovedWrite(request);
        await this.requireApprovedHostExecution(request);
        const environmentPath = await this.managedEnvironmentPath(
          String(request.args.environmentPath ?? "")
        );
        await discardEnvironment(environmentPath, signal);
        output = "Isolated environment discarded.";
        metadata = { environmentPath };
        break;
      }
      default:
        throw new Error(`${request.tool} is not a router-side local tool.`);
    }

    return {
      requestId: request.id,
      taskId: request.taskId,
      ok: true,
      output: output.slice(-100_000),
      metadata
    };
  }

  private async workspacePath(request: ToolRequest): Promise<string> {
    const requested =
      typeof request.args.cwd === "string" ? request.args.cwd : undefined;
    if (!requested) {
      throw new Error("A workspace path is required before running agent tools.");
    }
    return await this.canonicalDirectory(requested);
  }

  private async canonicalDirectory(requestedPath: string): Promise<string> {
    const canonical = await realpath(path.resolve(requestedPath));
    const info = await lstat(canonical);
    if (!info.isDirectory() || info.isSymbolicLink()) {
      throw new Error("The requested execution environment is not a regular directory.");
    }
    return canonical;
  }

  private async safeExistingPath(
    workspace: string,
    requestedPath: string,
    expected: "file" | "directory" | "either" = "either"
  ): Promise<string> {
    const candidate = path.resolve(workspace, requestedPath);
    if (!isInside(workspace, candidate)) {
      throw new Error("Tool path escapes the active execution environment.");
    }
    const lexicalInfo = await lstat(candidate);
    if (lexicalInfo.isSymbolicLink()) {
      throw new Error("Tool path is a symbolic link or junction and was rejected.");
    }
    const canonical = await realpath(candidate);
    if (!isInside(workspace, canonical)) {
      throw new Error("Tool path real path escapes the active execution environment.");
    }
    const info = await lstat(canonical);
    if (
      (expected === "file" && !info.isFile()) ||
      (expected === "directory" && !info.isDirectory()) ||
      (expected === "either" && !info.isFile() && !info.isDirectory())
    ) {
      throw new Error(`Tool path is not a regular ${expected === "either" ? "file or directory" : expected}.`);
    }
    return canonical;
  }

  private async safeWritePath(
    workspace: string,
    requestedPath: string
  ): Promise<string> {
    const candidate = path.resolve(workspace, requestedPath);
    if (!requestedPath || !isInside(workspace, candidate) || candidate === workspace) {
      throw new Error("Tool path escapes the active execution environment.");
    }
    const relative = path.relative(workspace, candidate);
    const segments = relative.split(path.sep).filter(Boolean);
    const filename = segments.pop();
    if (!filename || filename === "." || filename === "..") {
      throw new Error("A regular workspace file path is required.");
    }
    let parent = workspace;
    for (const segment of segments) {
      const next = path.join(parent, segment);
      try {
        const info = await lstat(next);
        if (info.isSymbolicLink()) {
          throw new Error(
            "Tool write path contains a symbolic link or junction and was rejected."
          );
        }
        if (!info.isDirectory()) {
          throw new Error("Tool write path parent is not a directory.");
        }
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
        await mkdir(next);
      }
      parent = await realpath(next);
      if (!isInside(workspace, parent)) {
        throw new Error("Tool write path real path escapes the active execution environment.");
      }
    }
    const destination = path.join(parent, filename);
    try {
      const info = await lstat(destination);
      if (info.isSymbolicLink()) {
        throw new Error(
          "Tool write destination is a symbolic link or junction and was rejected."
        );
      }
      if (!info.isFile()) throw new Error("Tool write destination is not a regular file.");
      const canonical = await realpath(destination);
      if (!isInside(workspace, canonical)) {
        throw new Error("Tool write destination real path escapes the active execution environment.");
      }
      return canonical;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      return destination;
    }
  }

  private async safeWorkspaceRelativePath(
    workspace: string,
    requestedPath: string,
    mustExist: boolean
  ): Promise<string> {
    const candidate = path.resolve(workspace, requestedPath);
    if (!requestedPath || !isInside(workspace, candidate)) {
      throw new Error("Tool path escapes the active execution environment.");
    }
    try {
      const safe = await this.safeExistingPath(workspace, requestedPath);
      return path.relative(workspace, safe);
    } catch (error) {
      if (mustExist || (error as NodeJS.ErrnoException).code !== "ENOENT") {
        throw error;
      }
      return path.relative(workspace, candidate);
    }
  }

  private async managedEnvironmentPath(requestedPath: string): Promise<string> {
    return await canonicalManagedEnvironmentPath(requestedPath);
  }

  private async assertPatchPathsSafe(workspace: string, diff: string): Promise<void> {
    const candidates = new Set<string>();
    for (const line of diff.split(/\r?\n/u)) {
      const match = /^(?:---|\+\+\+|rename from|rename to)\s+(.+)$/u.exec(line);
      if (!match?.[1]) continue;
      const raw = match[1].split("\t", 1)[0]?.trim() ?? "";
      if (!raw || raw === "/dev/null") continue;
      if (raw.startsWith('"')) {
        throw new Error("Quoted patch paths are not accepted by the containment preflight.");
      }
      const relative = /^(?:a|b)\//u.test(raw) ? raw.slice(2) : raw;
      candidates.add(relative);
    }
    if (candidates.size === 0 && diff.trim()) {
      throw new Error("Patch did not expose any paths for containment validation.");
    }
    for (const candidate of candidates) {
      try {
        await this.safeExistingPath(workspace, candidate);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
        await this.safeWritePath(workspace, candidate);
      }
    }
  }

  private async requireApprovedHostExecution(
    request: ToolRequest,
    actualCommand?: BoundHostCommand
  ): Promise<HostExecutionBinding> {
    return await assertExactHostExecutionApproval(
      request.tool,
      request.args,
      request.requiresApproval,
      actualCommand,
      { trustPreset: request.trustPreset }
    );
  }

  private requireApprovedWrite(request: ToolRequest): void {
    const isolated =
      request.args.environmentKind === "git_worktree" ||
      request.args.environmentKind === "snapshot";
    const trustedIsolatedWrite =
      isolated &&
      (request.trustPreset === "workspace_write" ||
        request.trustPreset === "full_access");
    if (!request.requiresApproval && !trustedIsolatedWrite) {
      throw new Error("The router attempted a write without policy authorization.");
    }
  }
}

async function listFiles(
  workspace: string,
  limit: number,
  globHint: string
): Promise<string[]> {
  const canonicalRoot = await realpath(workspace);
  const result: string[] = [];
  const pending = [canonicalRoot];
  const normalizedHint = globHint
    .replaceAll("**/", "")
    .replaceAll("*", "")
    .toLowerCase();
  while (pending.length && result.length < limit) {
    const current = pending.shift()!;
    let entries;
    try {
      entries = await readdir(current, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (result.length >= limit) break;
      if (entry.isSymbolicLink()) continue;
      if (entry.isDirectory() && EXCLUDED_DIRECTORIES.has(entry.name)) continue;
      if (entry.isDirectory() && DISCOVERY_EXCLUDED_DIRECTORIES.has(entry.name)) continue;
      const absolute = path.join(current, entry.name);
      const relPosix = path.relative(canonicalRoot, absolute).replaceAll("\\", "/");
      const extraExcluded = (process.env.ORCHIZE_DISCOVERY_EXCLUDE_PATHS ?? "")
        .split(",")
        .map((item) => item.trim().replaceAll("\\", "/"))
        .filter(Boolean);
      if (extraExcluded.includes(relPosix)) continue;
      let canonical: string;
      try {
        canonical = await realpath(absolute);
        if (!isInside(canonicalRoot, canonical)) continue;
        const info = await lstat(canonical);
        if (!info.isDirectory() && !info.isFile()) continue;
      } catch {
        continue;
      }
      if (entry.isDirectory()) pending.push(canonical);
      else if (
        entry.isFile() &&
        (!normalizedHint || entry.name.toLowerCase().includes(normalizedHint))
      ) {
        result.push(path.relative(canonicalRoot, canonical));
      }
    }
  }
  return result.sort();
}

async function searchWorkspace(
  workspace: string,
  searchRoot: string,
  query: string,
  globHint: string
): Promise<string> {
  const files = await listFiles(searchRoot, 1_000, globHint);
  if (!query) {
    return files
      .map((relative) => path.relative(workspace, path.join(searchRoot, relative)))
      .join("\n");
  }
  const terms = query
    .split("|")
    .map((term) => term.trim().toLowerCase())
    .filter(Boolean);
  const matches: string[] = [];
  for (const searchRelative of files) {
    if (matches.length >= 1_000) break;
    try {
      const lexicalPath = path.join(searchRoot, searchRelative);
      const lexicalInfo = await lstat(lexicalPath);
      if (lexicalInfo.isSymbolicLink()) continue;
      const filePath = await realpath(lexicalPath);
      if (!isInside(searchRoot, filePath) || !isInside(workspace, filePath)) continue;
      const workspaceRelative = path.relative(workspace, filePath);
      const info = await lstat(filePath);
      if (info.size > 2_000_000) continue;
      const content = await readFile(filePath, "utf8");
      for (const [index, line] of content.split(/\r?\n/).entries()) {
        const loweredLine = line.toLowerCase();
        if (terms.some((term) => loweredLine.includes(term))) {
          matches.push(`${workspaceRelative}:${index + 1}: ${line.trim()}`);
          if (matches.length >= 1_000) break;
        }
      }
    } catch {
      // Binary, deleted, or unreadable file.
    }
  }
  return matches.join("\n");
}

export async function resolveProjectCommand(
  request: ToolRequest,
  workspace: string
): Promise<ProjectCommand> {
  if (request.tool === "run_tests") {
    const explicit = await explicitTestCommand(request, workspace);
    if (explicit) return explicit;
  } else if (typeof request.args.executable === "string") {
    return {
      executable: request.args.executable,
      args: stringArray(request.args.args)
    };
  }

  try {
    const packageJson = JSON.parse(
      await readFile(path.join(workspace, "package.json"), "utf8")
    ) as { scripts?: Record<string, string> };
    const script =
      request.tool === "run_tests"
        ? "test"
        : request.tool === "run_build"
          ? packageJson.scripts?.typecheck
            ? "typecheck"
            : "build"
          : "lint";
    if (packageJson.scripts?.[script]) {
      return {
        executable: process.platform === "win32" ? "npm.cmd" : "npm",
        args: script === "test" ? ["test"] : ["run", script]
      };
    }
  } catch {
    // Try other ecosystems.
  }
  if (request.tool === "run_tests") {
    const files = await listFiles(workspace, 2_000, "");
    if (hasPythonTestEvidence(files)) {
      return { executable: "python", args: ["-m", "pytest"] };
    }
    try {
      await readFile(path.join(workspace, "Cargo.toml"), "utf8");
      return { executable: "cargo", args: ["test"] };
    } catch {
      // Try other ecosystems.
    }
    try {
      await readFile(path.join(workspace, "go.mod"), "utf8");
      return { executable: "go", args: ["test", "./..."] };
    } catch {
      // No Go module.
    }
  }
  const commandKind =
    request.tool === "run_tests"
      ? "test"
      : request.tool === "run_build"
        ? "build"
        : "lint";
  return {
    unavailable: `No automatic ${commandKind} command was found in this workspace. Orchize records this as an unavailable verification check, not a failed test or a model limitation. If this task needs that check, configure it or retry with an explicit executable plus args.`,
    reason: "no_supported_command"
  };
}

async function explicitTestCommand(
  request: ToolRequest,
  workspace: string
): Promise<ProjectCommand | undefined> {
  const rawCommand =
    typeof request.args.command === "string"
      ? request.args.command.trim()
      : "";
  const rawExecutable =
    typeof request.args.executable === "string"
      ? request.args.executable.trim()
      : "";
  const args = stringArray(request.args.args);
  if ((!rawCommand || rawCommand === "auto") && !rawExecutable) {
    return undefined;
  }

  const packageAlias = normalizePackageManagerAlias(rawCommand);
  if (packageAlias) return packageAlias;
  const command = rawCommand.toLowerCase();
  const executable = rawExecutable || rawCommand;
  if (/^(?:pytest|py\.test)$/.test(command)) {
    return {
      executable: isPythonExecutable(rawExecutable) ? rawExecutable : "python",
      args: ["-m", "pytest", ...args]
    };
  }
  if (/^unittest$/.test(command)) {
    return {
      executable: isPythonExecutable(rawExecutable) ? rawExecutable : "python",
      args: ["-m", "unittest", ...args]
    };
  }
  if (isPythonExecutable(executable)) {
    if (pythonArgsAreNonInteractive(args)) {
      return { executable, args };
    }
    const files = await listFiles(workspace, 2_000, "");
    if (hasPythonTestEvidence(files)) {
      return { executable, args: ["-m", "pytest", ...args] };
    }
    return {
      unavailable:
        "The requested Python test command would open an interactive interpreter. Orchize stopped it before execution. Use python -m pytest, python -m unittest, python -c, or a test script path.",
      reason: "interactive_command"
    };
  }
  if (rawCommand && rawCommand !== "auto") {
    if (
      /^[^\s"']+$/.test(rawCommand) ||
      (args.length > 0 &&
        (path.isAbsolute(rawCommand) || /\.(?:exe|cmd|bat)$/i.test(rawCommand)))
    ) {
      return { executable: rawCommand, args };
    }
    return { shell: rawCommand };
  }
  return { executable: rawExecutable, args };
}

function normalizePackageManagerAlias(command: string): ProjectCommand | undefined {
  const tokens = command.trim().split(/\s+/u);
  const manager = tokens[0]?.toLowerCase();
  if (!manager || !["npm", "pnpm", "yarn", "bun"].includes(manager)) {
    return undefined;
  }
  if (tokens.some((token) => /[;&|`$<>]/u.test(token))) return undefined;
  const executable =
    process.platform === "win32" ? `${manager}.cmd` : manager;
  if (manager === "npm" && tokens.length === 2 && tokens[1] === "test") {
    return { executable, args: ["test"] };
  }
  if (tokens.length === 3 && tokens[1] === "run" && tokens[2]) {
    return { executable, args: ["run", tokens[2]] };
  }
  if (manager !== "npm" && tokens.length === 2 && tokens[1]) {
    return { executable, args: [tokens[1]] };
  }
  return undefined;
}

function hasPythonTestEvidence(files: string[]): boolean {
  return files.some((file) => {
    const normalized = file.replace(/\\/g, "/").toLowerCase();
    return (
      normalized === "pyproject.toml" ||
      normalized === "pytest.ini" ||
      normalized === "tox.ini" ||
      normalized.endsWith("/pytest.ini") ||
      /(?:^|\/)test_[^/]+\.py$/.test(normalized) ||
      /(?:^|\/)[^/]+_test\.py$/.test(normalized)
    );
  });
}

function isPythonExecutable(value: string): boolean {
  const basename = path.basename(value || "").toLowerCase();
  return basename === "python" || basename === "python.exe" || basename === "py" || basename === "py.exe";
}

function pythonArgsAreNonInteractive(args: string[]): boolean {
  if (!args.length) return false;
  return (
    args.includes("-m") ||
    args.includes("-c") ||
    args.some((arg) => /\.py$/i.test(arg))
  );
}

async function prepareEnvironment(
  workspace: string,
  kind: string,
  runId: string,
  baseRef: string,
  signal?: AbortSignal
): Promise<Record<string, unknown> & { workingPath: string }> {
  throwIfAborted(signal);
  if (!/^[a-zA-Z0-9-]+$/.test(runId)) {
    throw new Error("Run ID is not valid for managed environment creation.");
  }
  await mkdir(MANAGED_ENV_ROOT, { recursive: true });
  const workingPath = path.join(MANAGED_ENV_ROOT, runId);
  const baselinePath = snapshotBaselinePath(workingPath);
  await rm(workingPath, { recursive: true, force: true });
  await rm(baselinePath, { recursive: true, force: true });

  if (kind === "git_worktree") {
    const check = await runProcessResult(
      "git",
      ["rev-parse", "--show-toplevel"],
      workspace,
      undefined,
      120_000,
      signal
    );
    if (check.exitCode !== 0) {
      throw new Error("Git worktree mode requires a Git repository.");
    }
    const result = await runProcessResult(
      "git",
      ["worktree", "add", "--detach", workingPath, baseRef],
      workspace,
      undefined,
      120_000,
      signal
    );
    if (result.exitCode !== 0) {
      throw new Error(`Could not create worktree.\n${result.output}`);
    }
    return {
      workingPath,
      kind,
      baseRef,
      sourceWorkspacePath: workspace
    };
  }
  if (kind === "snapshot") {
    try {
      await copySnapshotTree(workspace, baselinePath);
      await cp(baselinePath, workingPath, { recursive: true });
    } catch (error) {
      await Promise.all([
        rm(workingPath, { recursive: true, force: true }),
        rm(baselinePath, { recursive: true, force: true })
      ]);
      throw error;
    }
    return {
      workingPath,
      kind,
      sourceWorkspacePath: workspace,
      baselinePath
    };
  }
  throw new Error(`Unsupported environment kind: ${kind}`);
}

async function copySnapshotTree(source: string, destination: string): Promise<void> {
  await cp(source, destination, {
    recursive: true,
    filter: async (candidate) => {
      const relative = path.relative(source, candidate);
      if (
        relative
          .split(path.sep)
          .some((segment) => EXCLUDED_DIRECTORIES.has(segment))
      ) {
        return false;
      }
      const info = await lstat(candidate);
      return !info.isSymbolicLink() && (info.isDirectory() || info.isFile());
    }
  });
}

async function integrateManagedEnvironment(
  environmentPath: string,
  targetPath: string,
  approvedState: ManagedEnvironmentApprovalState | undefined,
  signal?: AbortSignal
): Promise<{ output: string; metadata: Record<string, unknown> }> {
  throwIfAborted(signal);
  if (!approvedState || approvedState.operation !== "integrate") {
    throw new Error(
      "Managed integration approval was missing its exact change-set binding."
    );
  }
  const plan = await captureManagedIntegrationPlan(
    environmentPath,
    targetPath,
    approvedState.kind
  );
  if (!managedEnvironmentStateMatches(approvedState, plan.state)) {
    throw new Error(
      "The isolated patch or destination files changed after approval. Nothing was integrated."
    );
  }
  return plan.state.kind === "snapshot"
    ? await integrateSnapshot(plan, signal)
    : await integrateGitWorktree(plan, signal);
}

async function integrateGitWorktree(
  plan: ManagedIntegrationPlan,
  signal?: AbortSignal
): Promise<{ output: string; metadata: Record<string, unknown> }> {
  const patch = plan.patch ?? "";
  const changedFiles = plan.state.changes.map((change) => change.path);
  if (!patch.trim()) {
    return {
      output: "No isolated changes to integrate.",
      metadata: { changedFiles: [], patchBytes: 0 }
    };
  }
  const check = await runProcessResult(
    "git",
    ["apply", "--check", "--whitespace=nowarn", "-"],
    plan.state.targetRealPath!,
    patch,
    120_000,
    signal
  );
  if (check.exitCode !== 0) {
    throw new Error(
      `The isolated patch conflicts with the active checkout. Nothing was integrated.\n${check.output}`
    );
  }
  const apply = await runProcessResult(
    "git",
    ["apply", "--whitespace=nowarn", "-"],
    plan.state.targetRealPath!,
    patch,
    120_000,
    signal
  );
  if (apply.exitCode !== 0) throw new Error(apply.output);
  return {
    output: `Integrated ${changedFiles.length} changed file(s).`,
    metadata: {
      changedFiles,
      patchBytes: Buffer.byteLength(patch),
      environmentKind: "git_worktree",
      approvalBound: true
    }
  };
}

async function integrateSnapshot(
  plan: ManagedIntegrationPlan,
  signal?: AbortSignal
): Promise<{ output: string; metadata: Record<string, unknown> }> {
  const targetPath = plan.state.targetRealPath!;
  const changes = plan.state.changes;
  if (!changes.length) {
    return {
      output: "No isolated changes to integrate.",
      metadata: { changedFiles: [], patchBytes: 0, environmentKind: "snapshot" }
    };
  }

  const backupRoot = path.join(
    MANAGED_ENV_ROOT,
    `.integration-backup-${path.basename(plan.state.environmentRealPath)}-${randomUUID()}`
  );
  const proposed = new Map<string, Buffer>();
  const original = new Map<string, Buffer | undefined>();
  await mkdir(backupRoot, { recursive: true });
  try {
    for (const change of changes) {
      throwIfAborted(signal);
      const current = await inspectSafeTargetFile(targetPath, change.path);
      assertTargetStillMatches(change, current.sha256);
      if (current.sha256 !== undefined) {
        const content = await readFile(current.absolutePath);
        original.set(change.path, content);
        const backupPath = path.join(backupRoot, ...change.path.split("/"));
        await mkdir(path.dirname(backupPath), { recursive: true });
        await writeFile(backupPath, content);
      } else {
        original.set(change.path, undefined);
      }
      if (change.change !== "deleted") {
        const source = await inspectSafeTargetFile(
          plan.state.environmentRealPath,
          change.path
        );
        if (!source.sha256 || source.sha256 !== change.proposedSha256) {
          throw new Error(
            `The isolated file changed while integration was starting: ${change.path}`
          );
        }
        const content = await readFile(source.absolutePath);
        if (sha256(content) !== change.proposedSha256) {
          throw new Error(
            `The isolated file changed while integration was reading it: ${change.path}`
          );
        }
        proposed.set(change.path, content);
      }
    }

    const applied: ManagedEnvironmentChange[] = [];
    try {
      for (const change of changes) {
        throwIfAborted(signal);
        const current = await inspectSafeTargetFile(targetPath, change.path);
        assertTargetStillMatches(change, current.sha256);
        if (change.change === "deleted") {
          await rm(current.absolutePath, { force: true });
        } else {
          const destination = await ensureSafeIntegrationDestination(
            targetPath,
            change.path
          );
          await writeFile(destination, proposed.get(change.path)!);
        }
        applied.push(change);
      }
      for (const change of changes) {
        const final = await inspectSafeTargetFile(targetPath, change.path);
        if (
          (change.change === "deleted" && final.sha256 !== undefined) ||
          (change.change !== "deleted" && final.sha256 !== change.proposedSha256)
        ) {
          throw new Error(`Integrated file verification failed: ${change.path}`);
        }
      }
    } catch (error) {
      await rollbackSnapshotIntegration(targetPath, applied, original);
      throw error;
    }
  } finally {
    await rm(backupRoot, { recursive: true, force: true });
  }

  const changedFiles = changes.map((change) => change.path);
  return {
    output: `Integrated ${changedFiles.length} verified snapshot file(s).`,
    metadata: {
      changedFiles,
      addedFiles: changes.filter((change) => change.change === "added").length,
      modifiedFiles: changes.filter((change) => change.change === "modified").length,
      deletedFiles: changes.filter((change) => change.change === "deleted").length,
      patchBytes: [...proposed.values()].reduce(
        (total, content) => total + content.byteLength,
        0
      ),
      environmentKind: "snapshot",
      approvalBound: true,
      rollbackProtected: true
    }
  };
}

function assertTargetStillMatches(
  change: ManagedEnvironmentChange,
  currentSha256: string | undefined
): void {
  if (currentSha256 !== change.targetSha256) {
    throw new Error(
      `The destination changed after approval: ${change.path}. Nothing else will be overwritten.`
    );
  }
}

async function ensureSafeIntegrationDestination(
  targetRoot: string,
  relativePath: string
): Promise<string> {
  const segments = relativePath.split("/").filter(Boolean);
  let current = targetRoot;
  for (const segment of segments.slice(0, -1)) {
    const next = path.join(current, segment);
    try {
      const info = await lstat(next);
      if (info.isSymbolicLink() || !info.isDirectory()) {
        throw new Error(
          `Integration path contains a link, junction, or non-directory parent: ${relativePath}`
        );
      }
      current = await realpath(next);
      if (!isInside(targetRoot, current)) {
        throw new Error(`Integration path escapes the target workspace: ${relativePath}`);
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      await mkdir(next);
      current = await realpath(next);
    }
  }
  const destination = path.join(current, segments.at(-1)!);
  const existing = await inspectSafeTargetFile(targetRoot, relativePath);
  return existing.absolutePath ?? destination;
}

async function rollbackSnapshotIntegration(
  targetRoot: string,
  applied: ManagedEnvironmentChange[],
  originals: Map<string, Buffer | undefined>
): Promise<void> {
  const failures: string[] = [];
  for (const change of [...applied].reverse()) {
    try {
      const content = originals.get(change.path);
      if (content === undefined) {
        const current = await inspectSafeTargetFile(targetRoot, change.path);
        await rm(current.absolutePath, { force: true });
      } else {
        const destination = await ensureSafeIntegrationDestination(
          targetRoot,
          change.path
        );
        await writeFile(destination, content);
      }
    } catch (error) {
      failures.push(
        `${change.path}: ${error instanceof Error ? error.message : String(error)}`
      );
    }
  }
  if (failures.length) {
    throw new Error(`Snapshot integration rollback failed: ${failures.join("; ")}`);
  }
}

function sha256(value: Buffer): string {
  return createHash("sha256").update(value).digest("hex");
}

async function discardEnvironment(
  environmentPath: string,
  signal?: AbortSignal
): Promise<void> {
  const worktree = await runProcessResult(
    "git",
    ["rev-parse", "--is-inside-work-tree"],
    environmentPath,
    undefined,
    120_000,
    signal
  );
  if (worktree.exitCode === 0) {
    await runProcessResult(
      "git",
      ["-C", environmentPath, "worktree", "remove", "--force", environmentPath],
      path.dirname(environmentPath),
      undefined,
      120_000,
      signal
    );
  }
  await Promise.all([
    rm(environmentPath, { recursive: true, force: true }),
    rm(snapshotBaselinePath(environmentPath), { recursive: true, force: true })
  ]);
}

function runShellResult(
  command: string,
  cwd: string,
  timeoutMs: number,
  signal?: AbortSignal
): Promise<ProcessResult> {
  if (!command.trim()) throw new Error("Terminal command is empty.");
  return runSpawn(command, [], cwd, undefined, timeoutMs, true, signal);
}

function runProcessResult(
  command: string,
  args: string[],
  cwd: string,
  stdin?: string,
  timeoutMs = 120_000,
  signal?: AbortSignal,
  successPattern?: RegExp
): Promise<ProcessResult> {
  if (!command.trim()) throw new Error("Executable is empty.");
  return runSpawn(
    command,
    args,
    cwd,
    stdin,
    timeoutMs,
    false,
    signal,
    successPattern
  );
}

function runSpawn(
  command: string,
  args: string[],
  cwd: string,
  stdin: string | undefined,
  timeoutMs: number,
  shell: boolean,
  signal?: AbortSignal,
  successPattern?: RegExp
): Promise<ProcessResult> {
  throwIfAborted(signal);
  return new Promise((resolve, reject) => {
    const env = {
      ...process.env,
      GIT_CEILING_DIRECTORIES: gitCeiling(cwd)
    };
    const windowsCommandScript =
      !shell && process.platform === "win32" && /\.(cmd|bat)$/i.test(command);
    const executable = windowsCommandScript
      ? process.env.ComSpec || "cmd.exe"
      : command;
    const executableArgs = windowsCommandScript
      ? ["/d", "/s", "/c", command, ...args]
      : args;
    const child = shell
      ? spawn(command, {
          cwd,
          shell: true,
          windowsHide: true,
          env
        })
      : spawn(executable, executableArgs, {
          cwd,
          shell: false,
          windowsHide: true,
          env
        });
    const chunks: Buffer[] = [];
    let settled = false;
    const cleanup = () => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
    };
    const rejectOnce = (error: Error) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(error);
    };
    const confirmStartup = () => {
      if (settled || !successPattern) return;
      const output = Buffer.concat(chunks).toString("utf8");
      if (!successPattern.test(output)) return;
      settled = true;
      cleanup();
      terminateProcessTree(child);
      resolve({
        output,
        exitCode: 0,
        completionReason: "startup_confirmed"
      });
    };
    const onAbort = () => {
      terminateProcessTree(child);
      rejectOnce(new Error("Process cancelled."));
    };
    const timer = setTimeout(() => {
      terminateProcessTree(child);
      const partialOutput = Buffer.concat(chunks).toString("utf8").trim();
      const boundedOutput = partialOutput.slice(-4_000);
      rejectOnce(
        new Error(
          `${command} timed out after ${timeoutMs} ms.${
            boundedOutput ? `\n\nLast process output:\n${boundedOutput}` : ""
          }`
        )
      );
    }, timeoutMs);
    child.stdout.on("data", (chunk) => {
      chunks.push(Buffer.from(chunk));
      confirmStartup();
    });
    child.stderr.on("data", (chunk) => {
      chunks.push(Buffer.from(chunk));
      confirmStartup();
    });
    child.on("error", (error) => {
      rejectOnce(error);
    });
    child.on("close", (code) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve({
        output: Buffer.concat(chunks).toString("utf8"),
        exitCode: code ?? 1
      });
    });
    if (signal?.aborted) onAbort();
    else signal?.addEventListener("abort", onAbort, { once: true });
    if (stdin !== undefined) child.stdin.end(stdin);
  });
}

function isLikelyServerCommand(
  command: { executable: string; args: string[] } | { shell: string }
): boolean {
  const rendered =
    "shell" in command
      ? command.shell
      : [command.executable, ...command.args].join(" ");
  const normalized = rendered.trim().toLowerCase().replace(/\\/g, "/");
  return (
    /(?:^|\s)(?:python(?:\.exe)?\s+-m\s+)?(?:flask|uvicorn|gunicorn)(?:\s|$)/.test(
      normalized
    ) ||
    /(?:^|\s)python(?:\.exe)?\s+-m\s+http\.server(?:\s|$)/.test(normalized) ||
    /(?:^|\s)(?:npm|npm\.cmd|pnpm|yarn|bun)(?:\s+run)?\s+(?:dev|start|serve|preview)(?:\s|$)/.test(
      normalized
    ) ||
    /(?:^|\s)(?:vite|next\s+dev|react-scripts\s+start)(?:\s|$)/.test(
      normalized
    )
  );
}

function throwIfAborted(signal?: AbortSignal): void {
  if (signal?.aborted) throw new Error("Process cancelled.");
}

function terminateProcessTree(child: ChildProcess): void {
  if (process.platform === "win32" && child.pid) {
    try {
      const killer = spawn(
        "taskkill.exe",
        ["/pid", String(child.pid), "/t", "/f"],
        { shell: false, windowsHide: true, stdio: "ignore" }
      );
      killer.unref();
      return;
    } catch {
      // Fall through to the direct child signal.
    }
  }
  try {
    child.kill("SIGTERM");
  } catch {
    // The process already exited.
  }
}

function isInside(parent: string, candidate: string): boolean {
  const relative = path.relative(path.resolve(parent), path.resolve(candidate));
  return (
    relative === "" ||
    (relative !== ".." &&
      !relative.startsWith(`..${path.sep}`) &&
      !path.isAbsolute(relative))
  );
}

function stringArray(value: unknown): string[] {
  return Array.isArray(value) ? value.map(String) : [];
}

function gitCeiling(cwd: string): string {
  const ceiling = path.dirname(path.resolve(cwd));
  const existing = process.env.GIT_CEILING_DIRECTORIES;
  return existing ? `${ceiling}${path.delimiter}${existing}` : ceiling;
}

import { createHash } from "node:crypto";
import { spawn } from "node:child_process";
import { lstat, open, readdir, readFile, realpath, stat } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import type {
  WorkspaceAttachRequest,
  WorkspaceCommand,
  WorkspaceDirectoryEntry,
  WorkspaceDirectoryListing,
  WorkspaceFilePreview,
  WorkspaceGitInfo,
  WorkspaceRecord,
  WorkspaceSnapshot,
  WorkspaceSource,
  WorkspaceStatus
} from "@orchize/contracts";
import type { TelemetryStore } from "../telemetry/telemetry-store.js";

const SCAN_LIMIT = 5_000;
const DIRECTORY_LIST_LIMIT = 500;
const FILE_PREVIEW_LIMIT_BYTES = 256 * 1024;
const EXCLUDED_DIRECTORIES = new Set([
  ".git",
  ".hg",
  ".svn",
  "node_modules",
  "dist",
  "build",
  ".next",
  ".turbo",
  ".cache",
  ".venv",
  "venv",
  "__pycache__",
  "target"
]);
const MANIFEST_NAMES = new Set([
  "package.json",
  "pyproject.toml",
  "requirements.txt",
  "cargo.toml",
  "go.mod",
  "pom.xml",
  "build.gradle",
  "build.gradle.kts",
  "composer.json",
  "gemfile",
  "makefile",
  "cmakelists.txt"
]);
const SENSITIVE_FILE =
  /^(?:\.env(?:\..+)?|credentials?(?:\..+)?|secrets?(?:\..+)?|.*\.pem|.*\.key|id_rsa|id_ed25519)$/i;
const LANGUAGE_BY_EXTENSION: Record<string, string> = {
  ".c": "C",
  ".cc": "C++",
  ".cpp": "C++",
  ".cs": "C#",
  ".css": "CSS",
  ".dart": "Dart",
  ".go": "Go",
  ".html": "HTML",
  ".java": "Java",
  ".js": "JavaScript",
  ".jsx": "JavaScript",
  ".kt": "Kotlin",
  ".lua": "Lua",
  ".php": "PHP",
  ".py": "Python",
  ".rb": "Ruby",
  ".rs": "Rust",
  ".scala": "Scala",
  ".sh": "Shell",
  ".sql": "SQL",
  ".swift": "Swift",
  ".ts": "TypeScript",
  ".tsx": "TypeScript",
  ".vue": "Vue"
};

export interface ResolveWorkspaceInput {
  workspaceId?: string;
  workspacePath?: string;
}

export class WorkspaceService {
  private desktopPath?: string;

  constructor(
    private readonly telemetry: TelemetryStore,
    private readonly startupPath?: string
  ) {}

  async initialize(): Promise<void> {
    if (!this.startupPath) return;
    await this.attach(
      { path: this.startupPath, makeActive: !this.active() },
      "startup"
    ).catch(() => undefined);
  }

  snapshot(): WorkspaceSnapshot {
    const workspaces = this.telemetry.listWorkspaces();
    const active = workspaces.find((workspace) => workspace.isActive);
    return {
      activeWorkspaceId: active?.id,
      activeWorkspacePath: active?.path,
      desktopWorkspacePath: this.desktopPath,
      workspaces,
      updatedAt: new Date().toISOString()
    };
  }

  active(): WorkspaceRecord | undefined {
    return this.telemetry
      .listWorkspaces()
      .find((workspace) => workspace.isActive);
  }

  async registerDesktopPath(workspacePath?: string): Promise<void> {
    this.desktopPath = workspacePath
      ? path.resolve(workspacePath)
      : undefined;
    if (!workspacePath) return;
    await this.attach(
      { path: workspacePath, makeActive: true },
      "desktop"
    );
  }

  async attach(
    input: WorkspaceAttachRequest,
    source: WorkspaceSource = "mobile_path"
  ): Promise<WorkspaceRecord> {
    const requested = String(input.path ?? "").trim();
    if (!requested) throw new Error("Choose an existing directory first.");
    if (!path.isAbsolute(requested)) {
      throw new Error("Workspace path must be an absolute path on this computer.");
    }
    const resolved = path.resolve(requested);
    if (samePath(resolved, path.parse(resolved).root)) {
      throw new Error(
        "Attaching an entire drive is too broad. Choose the project or working folder instead."
      );
    }
    const info = await stat(resolved);
    if (!info.isDirectory()) throw new Error("Workspace path is not a directory.");
    const canonical = await realpath(resolved);
    if (path.basename(canonical).toLowerCase() === ".git") {
      throw new Error("Choose the repository folder, not its internal .git directory.");
    }
    const existing = this.findByPath(canonical);
    const inspected = await inspectWorkspace({
      canonicalPath: canonical,
      name: cleanName(input.name) ?? existing?.name ?? path.basename(canonical),
      source: existing?.source ?? source,
      attachedAt: existing?.attachedAt
    });
    const makeActive = input.makeActive ?? true;
    await this.telemetry.saveWorkspace(inspected, makeActive);
    return this.telemetry.getWorkspace(inspected.id) ?? {
      ...inspected,
      isActive: makeActive
    };
  }

  async select(id: string): Promise<WorkspaceRecord> {
    const workspace = this.telemetry.getWorkspace(id);
    if (!workspace) throw new Error("Workspace not found.");
    const refreshed = await this.refresh(id);
    if (refreshed.status !== "available") {
      throw new Error("That workspace is no longer available on this computer.");
    }
    refreshed.lastOpenedAt = new Date().toISOString();
    refreshed.isActive = true;
    await this.telemetry.saveWorkspace(refreshed, true);
    return this.telemetry.getWorkspace(id) ?? refreshed;
  }

  async refresh(id: string): Promise<WorkspaceRecord> {
    const existing = this.telemetry.getWorkspace(id);
    if (!existing) throw new Error("Workspace not found.");
    try {
      return await this.attach(
        {
          path: existing.path,
          name: existing.name,
          makeActive: existing.isActive
        },
        existing.source
      );
    } catch (error) {
      const status = workspaceStatus(error);
      const unavailable: WorkspaceRecord = {
        ...existing,
        status,
        lastInspectedAt: new Date().toISOString()
      };
      await this.telemetry.saveWorkspace(unavailable, existing.isActive);
      return unavailable;
    }
  }

  async detach(id: string): Promise<void> {
    if (!this.telemetry.getWorkspace(id)) throw new Error("Workspace not found.");
    await this.telemetry.deleteWorkspace(id);
  }

  async listDirectory(
    id: string,
    relativePath = ""
  ): Promise<WorkspaceDirectoryListing> {
    const workspace = this.requireWorkspace(id);
    const resolved = await resolveWorkspaceEntry(workspace.path, relativePath);
    if (!resolved.info.isDirectory()) throw new Error("Workspace path is not a directory.");
    const rawEntries = await readdir(resolved.absolutePath, { withFileTypes: true });
    const visible = rawEntries
      .filter((entry) => entry.name !== ".git" && !entry.isSymbolicLink())
      .sort((left, right) => {
        const leftDirectory = left.isDirectory() ? 0 : 1;
        const rightDirectory = right.isDirectory() ? 0 : 1;
        return leftDirectory - rightDirectory || left.name.localeCompare(right.name);
      });
    const selected = visible.slice(0, DIRECTORY_LIST_LIMIT);
    const entries = await Promise.all(
      selected.map(async (entry): Promise<WorkspaceDirectoryEntry> => {
        const absolutePath = path.join(resolved.absolutePath, entry.name);
        const info = await lstat(absolutePath);
        const entryPath = joinWorkspacePath(resolved.relativePath, entry.name);
        return {
          name: entry.name,
          path: entryPath,
          kind: entry.isDirectory() ? "directory" : "file",
          sizeBytes: entry.isFile() ? info.size : undefined,
          modifiedAt: info.mtime.toISOString(),
          sensitive: SENSITIVE_FILE.test(entry.name),
          generated:
            entry.isDirectory() && EXCLUDED_DIRECTORIES.has(entry.name.toLowerCase())
        };
      })
    );
    return {
      workspaceId: workspace.id,
      workspaceName: workspace.name,
      workspacePath: workspace.path,
      path: resolved.relativePath,
      parentPath: parentWorkspacePath(resolved.relativePath),
      entries,
      truncated: visible.length > selected.length
    };
  }

  async readFilePreview(
    id: string,
    relativePath: string
  ): Promise<WorkspaceFilePreview> {
    const workspace = this.requireWorkspace(id);
    const resolved = await resolveWorkspaceEntry(workspace.path, relativePath);
    if (!resolved.info.isFile()) throw new Error("Workspace path is not a file.");
    const fileName = path.basename(resolved.absolutePath);
    if (SENSITIVE_FILE.test(fileName)) {
      throw new Error(
        "Sensitive file preview is blocked. Ask the agent to inspect it through the approval policy if it is truly required."
      );
    }
    const fileSize = Number(resolved.info.size);
    const byteCount = Math.min(
      fileSize,
      FILE_PREVIEW_LIMIT_BYTES + 1
    );
    const buffer = Buffer.alloc(byteCount);
    const handle = await open(resolved.absolutePath, "r");
    let bytesRead = 0;
    try {
      bytesRead = (await handle.read(buffer, 0, byteCount, 0)).bytesRead;
    } finally {
      await handle.close();
    }
    const content = buffer.subarray(0, bytesRead);
    const binary = content.includes(0);
    const truncated = fileSize > FILE_PREVIEW_LIMIT_BYTES;
    return {
      workspaceId: workspace.id,
      workspaceName: workspace.name,
      path: resolved.relativePath,
      name: fileName,
      sizeBytes: fileSize,
      modifiedAt: resolved.info.mtime.toISOString(),
      mimeType: workspaceMimeType(fileName),
      content: binary
        ? undefined
        : content.subarray(0, FILE_PREVIEW_LIMIT_BYTES).toString("utf8"),
      binary,
      truncated
    };
  }

  async resolveExecutionPath(input: ResolveWorkspaceInput = {}): Promise<string> {
    if (input.workspaceId) {
      const selected = this.telemetry.getWorkspace(input.workspaceId);
      if (!selected) throw new Error("Selected workspace is not attached.");
      return this.requireAvailable(selected);
    }
    if (input.workspacePath?.trim()) {
      const rawRequested = path.resolve(input.workspacePath.trim());
      const requested = await realpath(rawRequested).catch(() => rawRequested);
      let selected = this.findByPath(requested);
      if (!selected && this.desktopPath && samePath(requested, this.desktopPath)) {
        selected = await this.attach(
          { path: requested, makeActive: true },
          "desktop"
        );
      }
      if (!selected) {
        throw new Error(
          "That directory has not been attached to Orchize. Attach it from Projects or open it in the desktop app first."
        );
      }
      return this.requireAvailable(selected);
    }
    const active = this.active();
    if (active) return this.requireAvailable(active);
    if (this.startupPath) {
      const startup = await this.attach(
        { path: this.startupPath, makeActive: true },
        "startup"
      );
      return this.requireAvailable(startup);
    }
    throw new Error(
      "No working directory is selected. Attach an existing folder from Projects or open one in Orchize desktop."
    );
  }

  private requireAvailable(workspace: WorkspaceRecord): string {
    if (workspace.status !== "available") {
      throw new Error("The selected workspace is no longer available.");
    }
    return workspace.path;
  }

  private requireWorkspace(id: string): WorkspaceRecord {
    const workspace = this.telemetry.getWorkspace(id);
    if (!workspace) throw new Error("Workspace not found.");
    this.requireAvailable(workspace);
    return workspace;
  }

  private findByPath(candidate: string): WorkspaceRecord | undefined {
    return this.telemetry
      .listWorkspaces()
      .find((workspace) => samePath(workspace.path, candidate));
  }
}

async function resolveWorkspaceEntry(
  workspaceRoot: string,
  requestedPath: string
): Promise<{
  absolutePath: string;
  relativePath: string;
  info: Awaited<ReturnType<typeof lstat>>;
}> {
  const relativePath = normalizeWorkspacePath(requestedPath);
  const absolutePath = relativePath
    ? path.resolve(workspaceRoot, ...relativePath.split("/"))
    : path.resolve(workspaceRoot);
  if (!pathInside(workspaceRoot, absolutePath)) {
    throw new Error("Workspace path escapes the attached directory.");
  }
  const info = await lstat(absolutePath);
  if (info.isSymbolicLink()) {
    throw new Error("Symbolic-link browsing is disabled for workspace safety.");
  }
  const canonical = await realpath(absolutePath);
  if (!pathInside(workspaceRoot, canonical)) {
    throw new Error("Workspace path resolves outside the attached directory.");
  }
  return { absolutePath: canonical, relativePath, info };
}

function normalizeWorkspacePath(value: string): string {
  const requested = String(value ?? "").trim();
  if (!requested || requested === ".") return "";
  if (requested.includes("\0") || path.isAbsolute(requested) || /^[a-z]:/i.test(requested)) {
    throw new Error("Workspace browser paths must be relative to the attached directory.");
  }
  const normalized = path.posix.normalize(requested.replace(/\\/g, "/"));
  if (normalized === ".." || normalized.startsWith("../")) {
    throw new Error("Workspace path escapes the attached directory.");
  }
  return normalized === "." ? "" : normalized.replace(/^\.\//, "");
}

function pathInside(root: string, candidate: string): boolean {
  const rootKey = comparePath(root);
  const candidateKey = comparePath(candidate);
  return candidateKey === rootKey || candidateKey.startsWith(`${rootKey}${path.sep}`);
}

function joinWorkspacePath(parent: string, name: string): string {
  return parent ? `${parent}/${name}` : name;
}

function parentWorkspacePath(relativePath: string): string | undefined {
  if (!relativePath) return undefined;
  const parent = path.posix.dirname(relativePath);
  return parent === "." ? "" : parent;
}

function workspaceMimeType(fileName: string): string {
  const extension = path.extname(fileName).toLowerCase();
  if ([".js", ".jsx", ".mjs", ".cjs"].includes(extension)) {
    return "text/javascript; charset=utf-8";
  }
  if ([".ts", ".tsx"].includes(extension)) return "text/typescript; charset=utf-8";
  if (extension === ".json") return "application/json; charset=utf-8";
  if (extension === ".html") return "text/html; charset=utf-8";
  if (extension === ".css") return "text/css; charset=utf-8";
  if (extension === ".md") return "text/markdown; charset=utf-8";
  if ([".yaml", ".yml", ".toml", ".ini", ".env", ".txt"].includes(extension)) {
    return "text/plain; charset=utf-8";
  }
  return "text/plain; charset=utf-8";
}

async function inspectWorkspace(input: {
  canonicalPath: string;
  name: string;
  source: WorkspaceSource;
  attachedAt?: string;
}): Promise<WorkspaceRecord> {
  const scanned = await scanWorkspace(input.canonicalPath);
  const git = await inspectGit(input.canonicalPath);
  const now = new Date().toISOString();
  return {
    id: workspaceId(input.canonicalPath),
    name: input.name,
    path: input.canonicalPath,
    kind: git ? "git_repository" : "folder",
    scope: git
      ? samePath(git.root, input.canonicalPath)
        ? "repository_root"
        : "subdirectory"
      : "folder",
    source: input.source,
    status: "available",
    isActive: false,
    git,
    languages: scanned.languages,
    manifests: scanned.manifests,
    commands: await detectCommands(input.canonicalPath, scanned.manifests),
    fileCount: scanned.fileCount,
    scanLimitReached: scanned.scanLimitReached,
    sensitiveFileCount: scanned.sensitiveFileCount,
    attachedAt: input.attachedAt ?? now,
    lastOpenedAt: now,
    lastInspectedAt: now
  };
}

async function scanWorkspace(root: string): Promise<{
  fileCount: number;
  scanLimitReached: boolean;
  sensitiveFileCount: number;
  languages: string[];
  manifests: string[];
}> {
  const pending = [root];
  const languageCounts = new Map<string, number>();
  const manifests: string[] = [];
  let fileCount = 0;
  let sensitiveFileCount = 0;
  while (pending.length && fileCount < SCAN_LIMIT) {
    const current = pending.pop()!;
    let entries;
    try {
      entries = await readdir(current, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (fileCount >= SCAN_LIMIT) break;
      const absolute = path.join(current, entry.name);
      if (entry.isDirectory()) {
        if (!EXCLUDED_DIRECTORIES.has(entry.name.toLowerCase())) {
          pending.push(absolute);
        }
        continue;
      }
      if (!entry.isFile()) continue;
      fileCount += 1;
      if (SENSITIVE_FILE.test(entry.name)) sensitiveFileCount += 1;
      const relative = path.relative(root, absolute);
      if (!relative.includes(path.sep) && MANIFEST_NAMES.has(entry.name.toLowerCase())) {
        manifests.push(entry.name);
      }
      const language = LANGUAGE_BY_EXTENSION[path.extname(entry.name).toLowerCase()];
      if (language) {
        languageCounts.set(language, (languageCounts.get(language) ?? 0) + 1);
      }
    }
  }
  const languages = [...languageCounts.entries()]
    .sort((left, right) => right[1] - left[1] || left[0].localeCompare(right[0]))
    .slice(0, 8)
    .map(([language]) => language);
  return {
    fileCount,
    scanLimitReached: pending.length > 0 || fileCount >= SCAN_LIMIT,
    sensitiveFileCount,
    languages,
    manifests: manifests.sort((left, right) => left.localeCompare(right))
  };
}

async function detectCommands(
  root: string,
  manifests: string[]
): Promise<WorkspaceCommand[]> {
  const names = new Set(manifests.map((name) => name.toLowerCase()));
  const commands: WorkspaceCommand[] = [];
  if (names.has("package.json")) {
    try {
      const packageJson = JSON.parse(
        await readFile(path.join(root, "package.json"), "utf8")
      ) as { scripts?: Record<string, string> };
      const packageManager = await detectedPackageManager(root);
      for (const kind of ["test", "build", "lint"] as const) {
        if (packageJson.scripts?.[kind]) {
          commands.push({
            kind,
            executable: packageManager,
            args: packageManager === "npm" ? (kind === "test" ? ["test"] : ["run", kind]) : [kind],
            source: `package.json#scripts.${kind}`
          });
        }
      }
    } catch {
      // An invalid manifest is still shown in the inventory but is never executed.
    }
  }
  if (names.has("pyproject.toml") || names.has("requirements.txt")) {
    commands.push({
      kind: "test",
      executable: "python",
      args: ["-m", "pytest"],
      source: names.has("pyproject.toml") ? "pyproject.toml" : "requirements.txt"
    });
  }
  if (names.has("cargo.toml")) {
    commands.push(
      { kind: "test", executable: "cargo", args: ["test"], source: "Cargo.toml" },
      { kind: "build", executable: "cargo", args: ["build"], source: "Cargo.toml" }
    );
  }
  if (names.has("go.mod")) {
    commands.push({
      kind: "test",
      executable: "go",
      args: ["test", "./..."],
      source: "go.mod"
    });
  }
  return dedupeCommands(commands);
}

async function detectedPackageManager(root: string): Promise<string> {
  for (const [file, manager] of [
    ["pnpm-lock.yaml", "pnpm"],
    ["yarn.lock", "yarn"],
    ["bun.lockb", "bun"],
    ["bun.lock", "bun"]
  ] as const) {
    try {
      await stat(path.join(root, file));
      return manager;
    } catch {
      // Try the next lockfile.
    }
  }
  return "npm";
}

function dedupeCommands(commands: WorkspaceCommand[]): WorkspaceCommand[] {
  const seen = new Set<string>();
  return commands.filter((command) => {
    const key = `${command.kind}:${command.executable}:${command.args.join("\0")}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

async function inspectGit(root: string): Promise<WorkspaceGitInfo | undefined> {
  const gitRoot = await runGit(root, ["rev-parse", "--show-toplevel"]);
  if (!gitRoot) return undefined;
  const resolvedGitRoot = path.resolve(gitRoot);
  if (
    !samePath(resolvedGitRoot, root) &&
    (samePath(resolvedGitRoot, homedir()) ||
      samePath(resolvedGitRoot, path.parse(resolvedGitRoot).root))
  ) {
    return undefined;
  }
  const [branch, head, status] = await Promise.all([
    runGit(root, ["rev-parse", "--abbrev-ref", "HEAD"]),
    runGit(root, ["rev-parse", "--short", "HEAD"]),
    runGit(root, ["status", "--porcelain", "-uno"])
  ]);
  return {
    root: resolvedGitRoot,
    branch: branch && branch !== "HEAD" ? branch : undefined,
    head,
    dirty: Boolean(status?.trim())
  };
}

function runGit(cwd: string, args: string[]): Promise<string | undefined> {
  return new Promise((resolve) => {
    const child = spawn("git", ["-C", cwd, ...args], {
      shell: false,
      windowsHide: true,
      stdio: ["ignore", "pipe", "pipe"]
    });
    const chunks: Buffer[] = [];
    const timer = setTimeout(() => {
      child.kill();
      resolve(undefined);
    }, 5_000);
    child.stdout.on("data", (chunk) => {
      if (Buffer.concat(chunks).length < 64_000) chunks.push(Buffer.from(chunk));
    });
    child.on("error", () => {
      clearTimeout(timer);
      resolve(undefined);
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve(code === 0 ? Buffer.concat(chunks).toString("utf8").trim() : undefined);
    });
  });
}

function workspaceId(canonicalPath: string): string {
  return `workspace:${createHash("sha256")
    .update(comparePath(canonicalPath))
    .digest("hex")
    .slice(0, 24)}`;
}

function samePath(left: string, right: string): boolean {
  return comparePath(left) === comparePath(right);
}

function comparePath(value: string): string {
  const normalized = path.normalize(path.resolve(value)).replace(/[\\/]+$/, "");
  return process.platform === "win32" ? normalized.toLowerCase() : normalized;
}

function cleanName(value: string | undefined): string | undefined {
  const cleaned = value?.trim().replace(/[\r\n\t]/g, " ").slice(0, 80);
  return cleaned || undefined;
}

function workspaceStatus(error: unknown): WorkspaceStatus {
  const code =
    error && typeof error === "object" && "code" in error
      ? String((error as { code?: unknown }).code)
      : "";
  return code === "ENOENT" ? "missing" : "inaccessible";
}

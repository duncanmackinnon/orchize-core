import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { lstat, readFile, readdir, realpath, stat } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { ToolName } from "@orchize/contracts";

export const MANAGED_ENV_ROOT = path.join(
  os.tmpdir(),
  "altcanvas-code",
  "environments"
);

export const SNAPSHOT_BASELINE_SUFFIX = ".baseline";

const EXCLUDED_INTEGRATION_DIRECTORIES = new Set([
  ".git",
  "node_modules",
  "dist",
  "build",
  ".next",
  ".venv",
  "venv"
]);
const MAX_INVENTORY_FILES = 20_000;
const MAX_INVENTORY_BYTES = 256 * 1024 * 1024;

export type ManagedEnvironmentKind = "snapshot" | "git_worktree";
export type ManagedEnvironmentChangeKind = "added" | "modified" | "deleted";

export interface ManagedEnvironmentChange {
  path: string;
  change: ManagedEnvironmentChangeKind;
  baselineSha256?: string;
  proposedSha256?: string;
  targetSha256?: string;
  size: number;
}

export interface ManagedEnvironmentApprovalState {
  version: 1;
  operation: "integrate" | "discard";
  kind: ManagedEnvironmentKind;
  environmentRealPath: string;
  targetRealPath?: string;
  environmentTreeSha256: string;
  baselineTreeSha256?: string;
  targetRelevantSha256?: string;
  patchSha256?: string;
  changes: ManagedEnvironmentChange[];
  stateSha256: string;
}

export interface ManagedIntegrationPlan {
  state: ManagedEnvironmentApprovalState;
  patch?: string;
}

interface InventoryFile {
  path: string;
  absolutePath: string;
  sha256: string;
  size: number;
}

export function snapshotBaselinePath(environmentPath: string): string {
  return `${path.resolve(environmentPath)}${SNAPSHOT_BASELINE_SUFFIX}`;
}

export async function captureManagedEnvironmentApprovalState(
  tool: ToolName,
  args: Record<string, unknown>
): Promise<ManagedEnvironmentApprovalState | undefined> {
  if (tool === "integrate_environment") {
    return (
      await captureManagedIntegrationPlan(
        String(args.environmentPath ?? ""),
        String(args.targetPath ?? ""),
        managedKind(args.environmentKind)
      )
    ).state;
  }
  if (tool !== "discard_environment") return undefined;

  const kind = managedKind(args.environmentKind);
  const environmentRealPath = await canonicalManagedEnvironmentPath(
    String(args.environmentPath ?? "")
  );
  const environment = await inventoryTree(environmentRealPath);
  let baselineTreeSha256: string | undefined;
  if (kind === "snapshot") {
    const baseline = await inventoryTree(
      await canonicalManagedBaselinePath(environmentRealPath)
    );
    baselineTreeSha256 = treeDigest(baseline);
  }
  return finalizeState({
    version: 1,
    operation: "discard",
    kind,
    environmentRealPath,
    environmentTreeSha256: treeDigest(environment),
    baselineTreeSha256,
    changes: []
  });
}

export async function captureManagedIntegrationPlan(
  environmentPath: string,
  targetPath: string,
  expectedKind: ManagedEnvironmentKind
): Promise<ManagedIntegrationPlan> {
  const environmentRealPath = await canonicalManagedEnvironmentPath(
    environmentPath
  );
  const targetRealPath = await canonicalDirectory(targetPath, "integration target");
  return expectedKind === "snapshot"
    ? await captureSnapshotPlan(environmentRealPath, targetRealPath)
    : await captureWorktreePlan(environmentRealPath, targetRealPath);
}

export async function canonicalManagedEnvironmentPath(
  requestedPath: string
): Promise<string> {
  const rawRoot = path.resolve(MANAGED_ENV_ROOT);
  const root = await realpath(MANAGED_ENV_ROOT);
  const candidate = path.resolve(requestedPath);
  const lexicallyInside =
    (isInside(root, candidate) && candidate !== root) ||
    (isInside(rawRoot, candidate) && candidate !== rawRoot);
  if (!requestedPath || !lexicallyInside) {
    throw new Error("Environment path is outside Orchize managed storage.");
  }
  const lexical = await lstat(candidate);
  if (lexical.isSymbolicLink()) {
    throw new Error("Managed environment links and junctions are not permitted.");
  }
  const canonical = await realpath(candidate);
  if (!isInside(root, canonical) || canonical === root) {
    throw new Error("Environment real path is outside Orchize managed storage.");
  }
  const info = await stat(canonical);
  if (!info.isDirectory()) throw new Error("Managed environment is not a directory.");
  return canonical;
}

export async function inspectSafeTargetFile(
  targetRoot: string,
  relativePath: string
): Promise<{ absolutePath: string; sha256?: string; size?: number }> {
  const segments = safeRelativeSegments(relativePath);
  let current = targetRoot;
  for (const segment of segments.slice(0, -1)) {
    current = path.join(current, segment);
    let info: Awaited<ReturnType<typeof lstat>>;
    try {
      info = await lstat(current);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        return {
          absolutePath: path.join(targetRoot, ...segments)
        };
      }
      throw error;
    }
    if (info.isSymbolicLink() || !info.isDirectory()) {
      throw new Error(
        `Integration path contains a link, junction, or non-directory parent: ${relativePath}`
      );
    }
    const canonical = await realpath(current);
    if (!isInside(targetRoot, canonical)) {
      throw new Error(`Integration path escapes the target workspace: ${relativePath}`);
    }
    current = canonical;
  }

  const absolutePath = path.join(current, segments.at(-1)!);
  let info: Awaited<ReturnType<typeof lstat>>;
  try {
    info = await lstat(absolutePath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return { absolutePath };
    }
    throw error;
  }
  if (info.isSymbolicLink() || !info.isFile()) {
    throw new Error(
      `Integration destination is a link, junction, or non-file: ${relativePath}`
    );
  }
  const canonical = await realpath(absolutePath);
  if (!isInside(targetRoot, canonical)) {
    throw new Error(`Integration destination escapes the target workspace: ${relativePath}`);
  }
  return {
    absolutePath: canonical,
    sha256: await hashRegularFile(canonical),
    size: info.size
  };
}

export function managedEnvironmentStateMatches(
  approved: ManagedEnvironmentApprovalState | undefined,
  current: ManagedEnvironmentApprovalState
): boolean {
  return Boolean(
    approved &&
      approved.version === current.version &&
      approved.stateSha256 === current.stateSha256 &&
      stableJson(approved) === stableJson(current)
  );
}

/** Read the exact proposed change set without executing project code. */
export async function managedIntegrationPreview(approved: ManagedEnvironmentApprovalState): Promise<string> {
  if (approved.operation !== "integrate" || !approved.targetRealPath) throw new Error("No integration change set is available.");
  const current = await captureManagedIntegrationPlan(approved.environmentRealPath, approved.targetRealPath, approved.kind);
  if (!managedEnvironmentStateMatches(approved, current.state)) throw new Error("The proposed changes changed before review. Request a fresh preview.");
  if (current.patch !== undefined) return current.patch;
  const baseline = await canonicalManagedBaselinePath(approved.environmentRealPath);
  const sections: string[] = [];
  for (const change of approved.changes) {
    const before = change.baselineSha256 ? await readFile(path.join(baseline, change.path)) : Buffer.alloc(0);
    const after = change.proposedSha256 ? await readFile(path.join(approved.environmentRealPath, change.path)) : Buffer.alloc(0);
    for (const [bytes, expected] of [[before, change.baselineSha256], [after, change.proposedSha256]] as const) {
      if (expected && createHash("sha256").update(bytes).digest("hex") !== expected) throw new Error("A proposed file changed while its preview was being read.");
    }
    const oldText = before.toString("utf8"), newText = after.toString("utf8");
    const header = `diff --git a/${change.path} b/${change.path}`;
    if (before.includes(0) || after.includes(0) || !Buffer.from(oldText).equals(before) || !Buffer.from(newText).equals(after)) {
      sections.push(`${header}\nBinary file ${change.change}; before SHA-256: ${change.baselineSha256 ?? "absent"}; after SHA-256: ${change.proposedSha256 ?? "absent"}\n`);
      continue;
    }
    const lines = (text: string, prefix: string) => text === "" ? [] : text.split("\n").slice(0, text.endsWith("\n") ? -1 : undefined).map(line => prefix + line)
      .concat(text.endsWith("\n") ? [] : ["\\ No newline at end of file"]);
    const oldCount = oldText === "" ? 0 : oldText.split("\n").length - Number(oldText.endsWith("\n"));
    const newCount = newText === "" ? 0 : newText.split("\n").length - Number(newText.endsWith("\n"));
    sections.push([header, `--- ${change.baselineSha256 ? "a/" + change.path : "/dev/null"}`, `+++ ${change.proposedSha256 ? "b/" + change.path : "/dev/null"}`,
      `@@ -${oldCount ? 1 : 0},${oldCount} +${newCount ? 1 : 0},${newCount} @@`, ...lines(oldText, "-"), ...lines(newText, "+")].join("\n") + "\n");
  }
  return sections.join("\n");
}

async function captureSnapshotPlan(
  environmentRealPath: string,
  targetRealPath: string
): Promise<ManagedIntegrationPlan> {
  const baselineRealPath = await canonicalManagedBaselinePath(environmentRealPath);
  const [environmentFiles, baselineFiles] = await Promise.all([
    inventoryTree(environmentRealPath),
    inventoryTree(baselineRealPath)
  ]);
  const environment = new Map(environmentFiles.map((file) => [file.path, file]));
  const baseline = new Map(baselineFiles.map((file) => [file.path, file]));
  const changedPaths = [...new Set([...environment.keys(), ...baseline.keys()])]
    .filter((relativePath) => {
      const before = baseline.get(relativePath);
      const after = environment.get(relativePath);
      return before?.sha256 !== after?.sha256;
    })
    .sort((left, right) => left.localeCompare(right));
  const changes: ManagedEnvironmentChange[] = [];
  const targetBindings: Array<{ path: string; sha256: string | null }> = [];

  for (const relativePath of changedPaths) {
    const before = baseline.get(relativePath);
    const after = environment.get(relativePath);
    const target = await inspectSafeTargetFile(targetRealPath, relativePath);
    if (before) {
      if (target.sha256 !== before.sha256) {
        throw new Error(
          `The project changed after this snapshot started: ${relativePath}. Integration was stopped without overwriting it.`
        );
      }
    } else if (target.sha256 !== undefined) {
      throw new Error(
        `The project now contains ${relativePath}, which the snapshot intended to add. Integration was stopped without overwriting it.`
      );
    }
    const change: ManagedEnvironmentChangeKind = before
      ? after
        ? "modified"
        : "deleted"
      : "added";
    changes.push({
      path: relativePath,
      change,
      baselineSha256: before?.sha256,
      proposedSha256: after?.sha256,
      targetSha256: target.sha256,
      size: after?.size ?? 0
    });
    targetBindings.push({ path: relativePath, sha256: target.sha256 ?? null });
  }

  const state = finalizeState({
    version: 1,
    operation: "integrate",
    kind: "snapshot",
    environmentRealPath,
    targetRealPath,
    environmentTreeSha256: treeDigest(environmentFiles),
    baselineTreeSha256: treeDigest(baselineFiles),
    targetRelevantSha256: hashJson(targetBindings),
    changes
  });
  return { state };
}

async function captureWorktreePlan(
  environmentRealPath: string,
  targetRealPath: string
): Promise<ManagedIntegrationPlan> {
  const inside = await runGit(environmentRealPath, [
    "rev-parse",
    "--is-inside-work-tree"
  ]);
  if (inside.exitCode !== 0 || inside.output.trim() !== "true") {
    throw new Error("The managed Git worktree is no longer valid.");
  }
  const intent = await runGit(environmentRealPath, ["add", "-N", "--", "."]);
  if (intent.exitCode !== 0) throw new Error(intent.output);
  const diff = await runGit(environmentRealPath, [
    "diff",
    "--binary",
    "--no-ext-diff",
    "--no-renames",
    "HEAD",
    "--"
  ]);
  if (diff.exitCode !== 0) throw new Error(diff.output);
  const status = await runGit(environmentRealPath, [
    "diff",
    "--name-status",
    "--no-renames",
    "-z",
    "HEAD",
    "--"
  ]);
  if (status.exitCode !== 0) throw new Error(status.output);
  const tokens = status.output.split("\0").filter(Boolean);
  const changes: ManagedEnvironmentChange[] = [];
  const targetBindings: Array<{ path: string; sha256: string | null }> = [];
  for (let index = 0; index < tokens.length; index += 2) {
    const statusCode = tokens[index] ?? "M";
    const relativePath = normalizeRelativePath(tokens[index + 1] ?? "");
    const target = await inspectSafeTargetFile(targetRealPath, relativePath);
    const proposed = await inspectSafeTargetFile(environmentRealPath, relativePath);
    changes.push({
      path: relativePath,
      change: statusCode.startsWith("A")
        ? "added"
        : statusCode.startsWith("D")
          ? "deleted"
          : "modified",
      proposedSha256: proposed.sha256,
      targetSha256: target.sha256,
      size: proposed.size ?? 0
    });
    targetBindings.push({ path: relativePath, sha256: target.sha256 ?? null });
  }
  changes.sort((left, right) => left.path.localeCompare(right.path));
  targetBindings.sort((left, right) => left.path.localeCompare(right.path));
  const patchSha256 = hashText(diff.output);
  return {
    patch: diff.output,
    state: finalizeState({
      version: 1,
      operation: "integrate",
      kind: "git_worktree",
      environmentRealPath,
      targetRealPath,
      environmentTreeSha256: patchSha256,
      targetRelevantSha256: hashJson(targetBindings),
      patchSha256,
      changes
    })
  };
}

async function canonicalManagedBaselinePath(
  environmentRealPath: string
): Promise<string> {
  const candidate = snapshotBaselinePath(environmentRealPath);
  const root = await realpath(MANAGED_ENV_ROOT);
  if (!isInside(root, candidate)) {
    throw new Error("Snapshot baseline escaped Orchize managed storage.");
  }
  const lexical = await lstat(candidate);
  if (lexical.isSymbolicLink()) {
    throw new Error("Snapshot baseline links and junctions are not permitted.");
  }
  const canonical = await realpath(candidate);
  if (!isInside(root, canonical)) {
    throw new Error("Snapshot baseline real path escaped Orchize managed storage.");
  }
  const info = await stat(canonical);
  if (!info.isDirectory()) throw new Error("Snapshot baseline is not a directory.");
  return canonical;
}

async function canonicalDirectory(candidate: string, label: string): Promise<string> {
  if (!candidate) throw new Error(`${label} path is required.`);
  const lexicalPath = path.resolve(candidate);
  const lexical = await lstat(lexicalPath);
  if (lexical.isSymbolicLink()) {
    throw new Error(`${label} may not be a link or junction.`);
  }
  const canonical = await realpath(lexicalPath);
  const info = await stat(canonical);
  if (!info.isDirectory()) throw new Error(`${label} is not a directory.`);
  return canonical;
}

async function inventoryTree(root: string): Promise<InventoryFile[]> {
  const canonicalRoot = await realpath(root);
  const files: InventoryFile[] = [];
  const pending = [canonicalRoot];
  let totalBytes = 0;
  while (pending.length) {
    const current = pending.pop()!;
    const entries = (await readdir(current, { withFileTypes: true })).sort(
      (left, right) => left.name.localeCompare(right.name)
    );
    for (const entry of entries) {
      if (entry.isSymbolicLink()) {
        throw new Error(
          `Managed integration rejected a link or junction: ${normalizeRelativePath(
            path.relative(canonicalRoot, path.join(current, entry.name))
          )}`
        );
      }
      if (entry.isDirectory() && EXCLUDED_INTEGRATION_DIRECTORIES.has(entry.name)) {
        continue;
      }
      const absolutePath = path.join(current, entry.name);
      const canonical = await realpath(absolutePath);
      if (!isInside(canonicalRoot, canonical)) {
        throw new Error("Managed integration inventory escaped its environment.");
      }
      const info = await lstat(canonical);
      if (info.isDirectory()) {
        pending.push(canonical);
        continue;
      }
      if (!info.isFile()) {
        throw new Error("Managed integration accepts regular files only.");
      }
      totalBytes += info.size;
      if (files.length >= MAX_INVENTORY_FILES || totalBytes > MAX_INVENTORY_BYTES) {
        throw new Error(
          "Managed integration exceeded its 20,000-file or 256 MB safety limit."
        );
      }
      files.push({
        path: normalizeRelativePath(path.relative(canonicalRoot, canonical)),
        absolutePath: canonical,
        sha256: await hashRegularFile(canonical),
        size: info.size
      });
    }
  }
  return files.sort((left, right) => left.path.localeCompare(right.path));
}

/** Digest the source files that the snapshot integration broker can apply. */
export async function managedWorkspaceTreeSha256(root: string): Promise<string> {
  return treeDigest(await inventoryTree(root));
}

function treeDigest(files: InventoryFile[]): string {
  return hashJson(
    files.map((file) => ({
      path: file.path,
      sha256: file.sha256,
      size: file.size
    }))
  );
}

function finalizeState(
  state: Omit<ManagedEnvironmentApprovalState, "stateSha256">
): ManagedEnvironmentApprovalState {
  return { ...state, stateSha256: hashJson(state) };
}

function managedKind(value: unknown): ManagedEnvironmentKind {
  if (value === "snapshot" || value === "git_worktree") return value;
  throw new Error("A managed snapshot or Git worktree kind is required.");
}

function normalizeRelativePath(value: string): string {
  const segments = safeRelativeSegments(value.replaceAll("\\", "/"));
  return segments.join("/");
}

function safeRelativeSegments(value: string): string[] {
  const normalized = value.replaceAll("\\", "/");
  const segments = normalized.split("/").filter(Boolean);
  if (
    !normalized ||
    normalized.startsWith("/") ||
    /^[a-z]:\//iu.test(normalized) ||
    segments.length === 0 ||
    segments.some((segment) => segment === "." || segment === "..")
  ) {
    throw new Error(`Unsafe managed integration path: ${value}`);
  }
  return segments;
}

function isInside(root: string, candidate: string): boolean {
  const relative = path.relative(path.resolve(root), path.resolve(candidate));
  return relative === "" || (!relative.startsWith("..") && !path.isAbsolute(relative));
}

async function hashRegularFile(file: string): Promise<string> {
  return await new Promise<string>((resolve, reject) => {
    const digest = createHash("sha256");
    const stream = createReadStream(file);
    stream.on("data", (chunk) => digest.update(chunk));
    stream.once("error", reject);
    stream.once("end", () => resolve(digest.digest("hex")));
  });
}

function hashText(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

function hashJson(value: unknown): string {
  return hashText(stableJson(value));
}

function stableJson(value: unknown): string {
  if (Array.isArray(value)) {
    return `[${value.map((item) => stableJson(item)).join(",")}]`;
  }
  if (value && typeof value === "object") {
    return `{${Object.entries(value as Record<string, unknown>)
      .filter(([, item]) => item !== undefined)
      .sort(([left], [right]) => left.localeCompare(right))
      .map(([key, item]) => `${JSON.stringify(key)}:${stableJson(item)}`)
      .join(",")}}`;
  }
  return JSON.stringify(value) ?? "null";
}

function runGit(
  cwd: string,
  args: string[]
): Promise<{ output: string; exitCode: number }> {
  return new Promise((resolve, reject) => {
    const child = spawn("git", args, {
      cwd,
      shell: false,
      windowsHide: true,
      stdio: ["ignore", "pipe", "pipe"]
    });
    let output = "";
    child.stdout?.on("data", (chunk) => {
      output += chunk.toString();
    });
    child.stderr?.on("data", (chunk) => {
      output += chunk.toString();
    });
    child.once("error", reject);
    child.once("close", (code) => resolve({ output, exitCode: code ?? 1 }));
  });
}

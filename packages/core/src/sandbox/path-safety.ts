import { createHash } from "node:crypto";
import type { Stats } from "node:fs";
import {
  lstat,
  mkdir,
  open,
  readdir,
  realpath,
  stat
} from "node:fs/promises";
import path from "node:path";
import { SealedRunnerError } from "./errors.js";
import type { AllowedOutput, SealedArtifact } from "./types.js";

export interface TreeDigest {
  sha256: string;
  files: number;
  bytes: number;
}

export interface OutputInventory extends TreeDigest {
  artifacts: readonly SealedArtifact[];
}

export interface OutputUsage {
  files: number;
  bytes: number;
}

export async function resolveContainedDirectory(
  configuredRoot: string,
  requestedDirectory: string,
  options: { create?: boolean; mustBeEmpty?: boolean } = {}
): Promise<{ root: string; directory: string }> {
  rejectDockerMountMetacharacters(configuredRoot);
  rejectDockerMountMetacharacters(requestedDirectory);

  const rootLexical = path.resolve(configuredRoot);
  if (options.create) {
    const targetLexical = path.resolve(requestedDirectory);
    assertLexicallyContained(rootLexical, targetLexical);
    const relative = path.relative(rootLexical, targetLexical);
    if (
      relative === "" ||
      relative.split(path.sep).length !== 1 ||
      relative === "." ||
      relative === ".."
    ) {
      throw new SealedRunnerError(
        "INVALID_PATH",
        "A managed output attempt must be one direct child of its configured root."
      );
    }
    // Constraining creation to a direct child avoids following attacker-controlled
    // symlink/junction ancestors before the real-path containment check.
    try {
      await mkdir(targetLexical);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    }
  }

  const [rootCanonical, directoryCanonical] = await Promise.all([
    realpath(rootLexical),
    realpath(path.resolve(requestedDirectory))
  ]);
  assertContained(rootCanonical, directoryCanonical);

  const metadata = await stat(directoryCanonical);
  if (!metadata.isDirectory()) {
    throw new SealedRunnerError(
      "INVALID_PATH",
      `Expected a directory inside the managed root: ${requestedDirectory}`
    );
  }
  await assertNoLinksOrSpecialFiles(directoryCanonical);

  if (options.mustBeEmpty && (await readdir(directoryCanonical)).length > 0) {
    throw new SealedRunnerError(
      "INVALID_PATH",
      "The managed output directory must be empty before a sealed attempt starts."
    );
  }
  return { root: rootCanonical, directory: directoryCanonical };
}

export async function resolveContainedFile(
  canonicalRoot: string,
  relativeFile: string
): Promise<string> {
  const normalized = normalizeRelativePath(relativeFile);
  const candidate = path.resolve(canonicalRoot, ...normalized.split("/"));
  assertContained(canonicalRoot, candidate);
  const candidateCanonical = await realpath(candidate);
  assertContained(canonicalRoot, candidateCanonical);
  const metadata = await lstat(candidate);
  if (metadata.isSymbolicLink() || !metadata.isFile()) {
    throw new SealedRunnerError(
      "UNSAFE_FILESYSTEM_ENTRY",
      `Expected a regular, non-link file: ${relativeFile}`
    );
  }
  return candidateCanonical;
}

export async function assertNoLinksOrSpecialFiles(
  directory: string
): Promise<void> {
  const canonicalRoot = await realpath(directory);
  await walkTree(canonicalRoot, async (absolute, _relative, metadata) => {
    if (metadata.isSymbolicLink()) {
      throw new SealedRunnerError(
        "UNSAFE_FILESYSTEM_ENTRY",
        `Symbolic links and junctions are not permitted in sealed mounts: ${absolute}`
      );
    }
    if (!metadata.isDirectory() && !metadata.isFile()) {
      throw new SealedRunnerError(
        "UNSAFE_FILESYSTEM_ENTRY",
        `Only regular files and directories are permitted in sealed mounts: ${absolute}`
      );
    }
    const canonical = await realpath(absolute);
    assertContained(canonicalRoot, canonical);
  });
}

export async function hashFile(file: string): Promise<string> {
  const metadata = await lstat(file);
  if (!metadata.isFile() || metadata.isSymbolicLink()) {
    throw new SealedRunnerError(
      "UNSAFE_FILESYSTEM_ENTRY",
      `Cannot hash a non-regular file: ${file}`
    );
  }
  const digest = createHash("sha256");
  const handle = await open(file, "r");
  try {
    const buffer = Buffer.allocUnsafe(64 * 1024);
    for (;;) {
      const { bytesRead } = await handle.read(buffer, 0, buffer.length, null);
      if (bytesRead === 0) break;
      digest.update(buffer.subarray(0, bytesRead));
    }
  } finally {
    await handle.close();
  }
  return digest.digest("hex");
}

export async function hashDirectoryTree(directory: string): Promise<TreeDigest> {
  const canonicalRoot = await realpath(directory);
  const digest = createHash("sha256");
  let files = 0;
  let entries = 0;
  let bytes = 0;

  await walkTree(canonicalRoot, async (absolute, relative, metadata) => {
    entries += 1;
    if (entries > 100_000) {
      throw new SealedRunnerError(
        "OUTPUT_LIMIT_EXCEEDED",
        "A sealed input or verifier tree may contain at most 100,000 entries."
      );
    }
    if (metadata.isSymbolicLink()) {
      throw new SealedRunnerError(
        "UNSAFE_FILESYSTEM_ENTRY",
        `Symbolic links and junctions are not permitted: ${relative}`
      );
    }
    if (metadata.isDirectory()) {
      digest.update(`D\0${relative}\0`);
      return;
    }
    if (!metadata.isFile()) {
      throw new SealedRunnerError(
        "UNSAFE_FILESYSTEM_ENTRY",
        `Special filesystem entries are not permitted: ${relative}`
      );
    }
    files += 1;
    bytes += metadata.size;
    digest.update(`F\0${relative}\0${metadata.size}\0`);
    digest.update(await hashFile(absolute));
    digest.update("\0");
  });
  return { sha256: digest.digest("hex"), files, bytes };
}

export async function inventoryOutput(
  directory: string,
  allowedOutputs: readonly AllowedOutput[],
  limits: { maxOutputBytes: number; maxOutputFiles: number }
): Promise<OutputInventory> {
  const canonicalRoot = await realpath(directory);
  const normalizedAllowed = allowedOutputs.map((entry) => ({
    ...entry,
    path: normalizeRelativePath(entry.path)
  }));
  const digest = createHash("sha256");
  const artifacts: SealedArtifact[] = [];
  let files = 0;
  let entries = 0;
  let bytes = 0;

  await walkTree(canonicalRoot, async (absolute, relative, metadata) => {
    entries += 1;
    if (entries > limits.maxOutputFiles) {
      throw new SealedRunnerError(
        "OUTPUT_LIMIT_EXCEEDED",
        "Generated outputs exceeded the sealed node's declared entry limit.",
        { entries, bytes }
      );
    }
    if (metadata.isSymbolicLink()) {
      throw new SealedRunnerError(
        "OUTPUT_SCOPE_VIOLATION",
        `A generated output attempted to create a symbolic link or junction: ${relative}`
      );
    }
    if (metadata.isDirectory()) {
      if (!isAllowedDirectory(relative, normalizedAllowed)) {
        throw new SealedRunnerError(
          "OUTPUT_SCOPE_VIOLATION",
          `Generated directory was outside the declared output scope: ${relative}`
        );
      }
      digest.update(`D\0${relative}\0`);
      return;
    }
    if (!metadata.isFile()) {
      throw new SealedRunnerError(
        "OUTPUT_SCOPE_VIOLATION",
        `Generated output was not a regular file: ${relative}`
      );
    }
    if (!isAllowedFile(relative, normalizedAllowed)) {
      throw new SealedRunnerError(
        "OUTPUT_SCOPE_VIOLATION",
        `Generated file was outside the declared output scope: ${relative}`
      );
    }

    files += 1;
    bytes += metadata.size;
    if (bytes > limits.maxOutputBytes) {
      throw new SealedRunnerError(
        "OUTPUT_LIMIT_EXCEEDED",
        "Generated outputs exceeded the sealed node's declared limits.",
        { files, bytes }
      );
    }
    const sha256 = await hashFile(absolute);
    digest.update(`F\0${relative}\0${metadata.size}\0${sha256}\0`);
    artifacts.push({ relativePath: relative, sha256, bytes: metadata.size });
  });

  return {
    sha256: digest.digest("hex"),
    files,
    bytes,
    artifacts
  };
}

export async function auditOutputUsage(
  directory: string,
  allowedOutputs: readonly AllowedOutput[],
  limits: { maxOutputBytes: number; maxOutputFiles: number }
): Promise<OutputUsage> {
  const canonicalRoot = await realpath(directory);
  const normalizedAllowed = allowedOutputs.map((entry) => ({
    ...entry,
    path: normalizeRelativePath(entry.path)
  }));
  let files = 0;
  let entries = 0;
  let bytes = 0;
  await walkTree(canonicalRoot, async (_absolute, relative, metadata) => {
    entries += 1;
    if (entries > limits.maxOutputFiles) {
      throw new SealedRunnerError(
        "OUTPUT_LIMIT_EXCEEDED",
        "Generated outputs exceeded the sealed node's declared entry limit.",
        { entries, bytes }
      );
    }
    if (metadata.isSymbolicLink() || (!metadata.isDirectory() && !metadata.isFile())) {
      throw new SealedRunnerError(
        "OUTPUT_SCOPE_VIOLATION",
        `Generated output used an unsafe filesystem entry: ${relative}`
      );
    }
    if (metadata.isDirectory()) {
      if (!isAllowedDirectory(relative, normalizedAllowed)) {
        throw new SealedRunnerError(
          "OUTPUT_SCOPE_VIOLATION",
          `Generated directory was outside the declared output scope: ${relative}`
        );
      }
      return;
    }
    if (!isAllowedFile(relative, normalizedAllowed)) {
      throw new SealedRunnerError(
        "OUTPUT_SCOPE_VIOLATION",
        `Generated file was outside the declared output scope: ${relative}`
      );
    }
    files += 1;
    bytes += metadata.size;
    if (bytes > limits.maxOutputBytes) {
      throw new SealedRunnerError(
        "OUTPUT_LIMIT_EXCEEDED",
        "Generated outputs exceeded the sealed node's declared limits.",
        { files, bytes }
      );
    }
  });
  return { files, bytes };
}

export function normalizeRelativePath(value: string): string {
  if (
    !value ||
    /[\u0000-\u001f\u007f]/u.test(value) ||
    /[<>:"|?*]/u.test(value) ||
    /^[A-Za-z]:/u.test(value)
  ) {
    throw new SealedRunnerError("INVALID_PATH", `Invalid relative path: ${value}`);
  }
  const slashPath = value.replaceAll("\\", "/");
  if (slashPath.startsWith("/") || slashPath.includes("\n") || slashPath.includes("\r")) {
    throw new SealedRunnerError("INVALID_PATH", `Invalid relative path: ${value}`);
  }
  const normalized = path.posix.normalize(slashPath);
  if (
    normalized === "." ||
    normalized === ".." ||
    normalized.startsWith("../") ||
    normalized.endsWith("/")
  ) {
    throw new SealedRunnerError("INVALID_PATH", `Path escapes its managed root: ${value}`);
  }
  for (const segment of normalized.split("/")) {
    if (
      /[ .]$/u.test(segment) ||
      /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\..*)?$/iu.test(segment)
    ) {
      throw new SealedRunnerError(
        "INVALID_PATH",
        `Path is not safe for a Windows portable workspace: ${value}`
      );
    }
  }
  return normalized;
}

function assertLexicallyContained(root: string, target: string): void {
  assertContained(root, target);
}

function assertContained(root: string, target: string): void {
  const relative = path.relative(root, target);
  if (relative === "") return;
  if (relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
    throw new SealedRunnerError(
      "INVALID_PATH",
      `Path is outside its configured managed root: ${target}`
    );
  }
}

async function walkTree(
  root: string,
  visit: (
    absolute: string,
    relative: string,
    metadata: Stats
  ) => Promise<void>
): Promise<void> {
  const walk = async (directory: string): Promise<void> => {
    const entries = await readdir(directory, { withFileTypes: true });
    entries.sort((left, right) => left.name.localeCompare(right.name, "en"));
    for (const entry of entries) {
      const absolute = path.join(directory, entry.name);
      const relative = path.relative(root, absolute).split(path.sep).join("/");
      const metadata = await lstat(absolute);
      await visit(absolute, relative, metadata);
      if (metadata.isDirectory() && !metadata.isSymbolicLink()) await walk(absolute);
    }
  };
  await walk(root);
}

function isAllowedFile(
  relative: string,
  allowed: readonly { path: string; kind: AllowedOutput["kind"] }[]
): boolean {
  return allowed.some(
    (entry) =>
      (entry.kind === "file" && samePath(relative, entry.path)) ||
      (entry.kind === "directory" && isWithin(relative, entry.path))
  );
}

function isAllowedDirectory(
  relative: string,
  allowed: readonly { path: string; kind: AllowedOutput["kind"] }[]
): boolean {
  return allowed.some(
    (entry) =>
      isWithin(relative, entry.path) ||
      isWithin(entry.path, relative) ||
      samePath(relative, entry.path)
  );
}

function isWithin(candidate: string, parent: string): boolean {
  return candidate.startsWith(`${parent}/`);
}

function samePath(left: string, right: string): boolean {
  return process.platform === "win32"
    ? left.toLocaleLowerCase("en-US") === right.toLocaleLowerCase("en-US")
    : left === right;
}

function rejectDockerMountMetacharacters(value: string): void {
  if (value.includes("\0") || value.includes("\n") || value.includes("\r") || value.includes(",")) {
    throw new SealedRunnerError(
      "INVALID_PATH",
      "Managed Docker mount paths may not contain a comma, NUL, or newline."
    );
  }
}

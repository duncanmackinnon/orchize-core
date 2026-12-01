import { createHash, randomUUID } from "node:crypto";
import path from "node:path";
import { probeDockerWsl2Readiness } from "./docker-readiness.js";
import { SealedRunnerError } from "./errors.js";
import {
  hashDirectoryTree,
  hashFile,
  inventoryOutput,
  normalizeRelativePath,
  resolveContainedDirectory,
  resolveContainedFile
} from "./path-safety.js";
import { NodeProcessRunner } from "./process-runner.js";
import {
  DEFAULT_SEALED_RUNNER_LIMITS,
  SHA256_DIGEST_PATTERN,
  SHA256_HEX_PATTERN,
  type DockerReadiness,
  type ExecutionApprovalBinding,
  type ImagePullApproval,
  type ProcessResult,
  type ProcessRunner,
  type SealedExecutionDraft,
  type SealedExecutionRequest,
  type SealedExecutionResult,
  type SealedRunnerConfig,
  type SealedRunnerLimits,
  type SealedRuntime
} from "./types.js";

interface PreparedAttempt {
  inputDirectory: string;
  outputDirectory: string;
  verifierDirectory: string;
  programPath: string;
  programRelativePath: string;
  verifierRelativePath: string;
  programSha256: string;
  inputTreeSha256: string;
  verifierTreeSha256: string;
  manifestSha256: string;
  executable: "node" | "python3";
}

export class SealedDockerRunner {
  readonly limits: Readonly<SealedRunnerLimits>;
  get imageDigest(): string { return this.config.imageDigest; }
  private readonly processRunner: ProcessRunner;
  private readonly dockerExecutable: string;
  private readonly imageReference: string;
  private readonly localImageId: boolean;
  private readonly platform: NodeJS.Platform;

  constructor(
    private readonly config: SealedRunnerConfig,
    processRunner: ProcessRunner = new NodeProcessRunner()
  ) {
    validateConfig(config);
    this.processRunner = processRunner;
    this.dockerExecutable = config.dockerExecutable ?? "docker";
    this.platform = config.platform ?? process.platform;
    this.limits = Object.freeze({
      ...DEFAULT_SEALED_RUNNER_LIMITS,
      ...config.limits
    });
    validateLimits(this.limits);
    this.localImageId =
      config.image === config.imageDigest &&
      SHA256_DIGEST_PATTERN.test(config.image);
    this.imageReference = this.localImageId
      ? config.imageDigest
      : pinnedDockerImageReference(config.image, config.imageDigest);
  }

  async readiness(signal?: AbortSignal): Promise<DockerReadiness> {
    throwIfAborted(signal);
    const readiness = await probeDockerWsl2Readiness(
      withAbortSignal(this.processRunner, signal),
      this.dockerExecutable,
      this.platform
    );
    throwIfAborted(signal);
    return readiness;
  }

  /** Read-only availability check. Setup remains the only path that may pull. */
  async verifyPinnedImageAvailable(): Promise<void> {
    await this.requirePinnedImagePresent();
  }

  /** Pulling is an explicit setup action and cannot be triggered implicitly by execute(). */
  async pullPinnedImage(approval: ImagePullApproval): Promise<void> {
    if (
      approval.approved !== true ||
      approval.image !== this.config.image ||
      approval.digest !== this.config.imageDigest
    ) {
      throw new SealedRunnerError(
        "APPROVAL_MISMATCH",
        "Runner-image approval did not match the exact configured image and digest."
      );
    }
    if (this.localImageId) {
      throw new SealedRunnerError(
        "IMAGE_UNAVAILABLE",
        "A content-addressed local development image cannot be pulled. Rebuild the pinned local runner image instead."
      );
    }
    await this.requireReadiness();
    const result = await this.processRunner.run({
      command: this.dockerExecutable,
      args: ["pull", this.imageReference],
      timeoutMs: this.limits.nodeTimeoutMs,
      maxStdoutBytes: this.limits.maxStdoutBytes,
      maxStderrBytes: this.limits.maxStderrBytes
    });
    if (!succeeded(result)) {
      throw new SealedRunnerError(
        "IMAGE_UNAVAILABLE",
        "The approved immutable runner image could not be pulled.",
        { reason: result.terminationReason, stderr: result.stderr }
      );
    }
    await this.requirePinnedImagePresent();
  }

  async createApprovalBinding(
    request: SealedExecutionDraft
  ): Promise<ExecutionApprovalBinding> {
    throwIfAborted(request.signal);
    const prepared = await this.prepareAttempt(request, true, request.signal);
    throwIfAborted(request.signal);
    return {
      version: 1,
      executable: prepared.executable,
      imageDigest: this.config.imageDigest,
      programSha256: prepared.programSha256,
      inputTreeSha256: prepared.inputTreeSha256,
      verifierTreeSha256: prepared.verifierTreeSha256,
      manifestSha256: prepared.manifestSha256
    };
  }

  async execute(request: SealedExecutionRequest): Promise<SealedExecutionResult> {
    const startedAt = Date.now();
    throwIfAborted(request.signal);
    const prepared = await this.prepareAttempt(request, true, request.signal);
    this.assertApproval(request.approval, prepared);
    throwIfAborted(request.signal);
    await this.requireReadiness(request.signal);
    await this.requirePinnedImagePresent(request.signal);
    throwIfAborted(request.signal);
    this.requireWithinNodeDeadline(startedAt);

    // Re-hash immediately before Docker sees the mounts, catching edits after preview.
    await this.assertTreesUnchanged(prepared);
    throwIfAborted(request.signal);

    const programContainer = containerName(request.attemptId, "program");
    const outputVolume = `orchize-output-${randomUUID()}`;
    const programStartArgs = this.dockerRunArgs({
      containerName: programContainer,
      inputDirectory: prepared.inputDirectory,
      output: { kind: "bounded-volume", name: outputVolume },
      detached: true,
      command: ["sleep", "infinity"]
    });

    const program = await this.runProgramContainer(
      programContainer,
      programStartArgs,
      outputVolume,
      prepared.outputDirectory,
      prepared.executable,
      `/orchize/inputs/${prepared.programRelativePath}`,
      request.program.args ?? [],
      request.allowedOutputs,
      startedAt,
      request.signal
    );
    throwIfAborted(request.signal);
    await this.assertInputUnchanged(prepared);
    throwIfAborted(request.signal);
    const programOutputs = await inventoryOutput(
      prepared.outputDirectory,
      request.allowedOutputs,
      this.limits
    );
    throwIfAborted(request.signal);

    if (!succeeded(program)) {
      return {
        status: "program_failed",
        program,
        artifacts: programOutputs.artifacts,
        inputTreeSha256: prepared.inputTreeSha256,
        outputTreeSha256: programOutputs.sha256
      };
    }

    this.requireWithinNodeDeadline(startedAt);
    await this.assertVerifierUnchanged(prepared);
    throwIfAborted(request.signal);
    const verifierContainer = containerName(request.attemptId, "verifier");
    const verifierArgs = this.dockerRunArgs({
      containerName: verifierContainer,
      inputDirectory: prepared.inputDirectory,
      output: {
        kind: "read-only-bind",
        directory: prepared.outputDirectory
      },
      verifierDirectory: prepared.verifierDirectory,
      detached: false,
      command: [
        runtimeExecutable(request.verifier.runtime),
        `/orchize/verifier/${prepared.verifierRelativePath}`,
        ...(request.verifier.args ?? [])
      ]
    });
    const verifier = await this.runContainer(
      verifierContainer,
      verifierArgs,
      this.processTimeoutWithinDeadline(startedAt),
      request.signal
    );
    throwIfProcessAborted(verifier, request.signal);

    await this.assertTreesUnchanged(prepared);
    throwIfAborted(request.signal);
    const finalOutputs = await inventoryOutput(
      prepared.outputDirectory,
      request.allowedOutputs,
      this.limits
    );
    throwIfAborted(request.signal);
    if (finalOutputs.sha256 !== programOutputs.sha256) {
      throw new SealedRunnerError(
        "INPUT_CHANGED",
        "Managed outputs changed while the read-only verifier was running."
      );
    }

    return {
      status: succeeded(verifier) ? "verified" : "verification_failed",
      program,
      verifier,
      artifacts: finalOutputs.artifacts,
      inputTreeSha256: prepared.inputTreeSha256,
      outputTreeSha256: finalOutputs.sha256
    };
  }

  private async prepareAttempt(
    request: SealedExecutionDraft | SealedExecutionRequest,
    requireEmptyOutput: boolean,
    signal?: AbortSignal
  ): Promise<PreparedAttempt> {
    validateAttempt(request);
    throwIfAborted(signal);
    const [input, output, verifier] = await Promise.all([
      resolveContainedDirectory(this.config.stagingRoot, request.inputDirectory),
      resolveContainedDirectory(this.config.outputRoot, request.outputDirectory, {
        create: true,
        mustBeEmpty: requireEmptyOutput
      }),
      resolveContainedDirectory(this.config.verifierRoot, request.verifier.directory)
    ]);
    throwIfAborted(signal);
    assertDirectChild(input.root, input.directory, "input attempt");
    assertDirectChild(verifier.root, verifier.directory, "verifier bundle");
    assertDisjointDirectories([
      input.directory,
      output.directory,
      verifier.directory
    ]);
    const programRelativePath = normalizeRelativePath(request.program.relativePath);
    const verifierRelativePath = normalizeRelativePath(request.verifier.relativePath);
    const [programPath] = await Promise.all([
      resolveContainedFile(input.directory, programRelativePath),
      resolveContainedFile(verifier.directory, verifierRelativePath)
    ]);
    throwIfAborted(signal);
    const [programSha256, inputTree, verifierTree] = await Promise.all([
      hashFile(programPath),
      hashDirectoryTree(input.directory),
      hashDirectoryTree(verifier.directory)
    ]);
    throwIfAborted(signal);
    if (verifierTree.sha256 !== request.verifier.treeSha256.toLowerCase()) {
      throw new SealedRunnerError(
        "VERIFIER_CHANGED",
        "The verifier tree did not match its predeclared SHA-256 hash."
      );
    }

    const executable = runtimeExecutable(request.program.runtime);
    const manifestSha256 = hashCanonical({
      version: 1,
      attemptId: request.attemptId,
      inputDirectory: input.directory,
      outputDirectory: output.directory,
      program: {
        executable,
        relativePath: programRelativePath,
        args: request.program.args ?? []
      },
      verifier: {
        executable: runtimeExecutable(request.verifier.runtime),
        directory: verifier.directory,
        relativePath: verifierRelativePath,
        args: request.verifier.args ?? []
      },
      allowedOutputs: request.allowedOutputs.map((entry) => ({
        kind: entry.kind,
        path: normalizeRelativePath(entry.path)
      })),
      limits: this.limits,
      image: this.config.image,
      imageDigest: this.config.imageDigest
    });

    return {
      inputDirectory: input.directory,
      outputDirectory: output.directory,
      verifierDirectory: verifier.directory,
      programPath,
      programRelativePath,
      verifierRelativePath,
      programSha256,
      inputTreeSha256: inputTree.sha256,
      verifierTreeSha256: verifierTree.sha256,
      manifestSha256,
      executable
    };
  }

  private assertApproval(
    approval: ExecutionApprovalBinding,
    prepared: PreparedAttempt
  ): void {
    const expected: ExecutionApprovalBinding = {
      version: 1,
      executable: prepared.executable,
      imageDigest: this.config.imageDigest,
      programSha256: prepared.programSha256,
      inputTreeSha256: prepared.inputTreeSha256,
      verifierTreeSha256: prepared.verifierTreeSha256,
      manifestSha256: prepared.manifestSha256
    };
    if (canonicalJson(approval) !== canonicalJson(expected)) {
      throw new SealedRunnerError(
        "APPROVAL_MISMATCH",
        "Execution approval was not bound to the current image, executable, script, inputs, verifier, and manifest."
      );
    }
  }

  private async assertTreesUnchanged(prepared: PreparedAttempt): Promise<void> {
    await Promise.all([
      this.assertInputUnchanged(prepared),
      this.assertVerifierUnchanged(prepared)
    ]);
  }

  private async assertInputUnchanged(prepared: PreparedAttempt): Promise<void> {
    const [programSha256, inputTree] = await Promise.all([
      hashFile(prepared.programPath),
      hashDirectoryTree(prepared.inputDirectory)
    ]);
    if (
      programSha256 !== prepared.programSha256 ||
      inputTree.sha256 !== prepared.inputTreeSha256
    ) {
      throw new SealedRunnerError(
        "INPUT_CHANGED",
        "Sealed inputs changed after the execution grant was created."
      );
    }
  }

  private async assertVerifierUnchanged(prepared: PreparedAttempt): Promise<void> {
    const verifierTree = await hashDirectoryTree(prepared.verifierDirectory);
    if (verifierTree.sha256 !== prepared.verifierTreeSha256) {
      throw new SealedRunnerError(
        "VERIFIER_CHANGED",
        "The read-only verifier changed after the execution grant was created."
      );
    }
  }

  private async requireReadiness(signal?: AbortSignal): Promise<void> {
    const readiness = await this.readiness(signal);
    if (!readiness.ready) {
      throw new SealedRunnerError(
        "DOCKER_UNAVAILABLE",
        "Generated code requires Docker Desktop's WSL2 Linux engine; host execution is never used as a fallback.",
        { diagnostics: readiness.diagnostics }
      );
    }
  }

  private async requirePinnedImagePresent(signal?: AbortSignal): Promise<void> {
    const result = await this.processRunner.run({
      command: this.dockerExecutable,
      args: ["image", "inspect", this.imageReference, "--format", "{{json .Id}}"],
      timeoutMs: 30_000,
      maxStdoutBytes: 64 * 1024,
      maxStderrBytes: 64 * 1024,
      signal
    });
    throwIfProcessAborted(result, signal);
    if (!succeeded(result)) {
      throw new SealedRunnerError(
        "IMAGE_UNAVAILABLE",
        this.localImageId
          ? "The approved immutable local runner image is not present. Rebuild it and launch with its exact Docker image ID."
          : "The approved immutable runner image is not present locally. Setup must pull it by digest first."
      );
    }
  }

  private dockerRunArgs(options: {
    containerName: string;
    inputDirectory: string;
    output:
      | { kind: "bounded-volume"; name: string }
      | { kind: "read-only-bind"; directory: string };
    verifierDirectory?: string;
    detached: boolean;
    command: readonly string[];
  }): string[] {
    const args = this.dockerIsolationArgs(options.containerName, "/orchize/outputs");
    args.push(
      "--env", "ORCHIZE_INPUTS=/orchize/inputs",
      "--env", "ORCHIZE_OUTPUTS=/orchize/outputs",
      "--mount", mountArgument(options.inputDirectory, "/orchize/inputs", true)
    );
    if (!options.detached) args.push("--rm");
    else args.push("--detach");
    if (options.output.kind === "bounded-volume") {
      args.push("--mount", `type=volume,source=${options.output.name},target=/orchize/outputs,volume-nocopy`);
    } else {
      args.push("--mount", mountArgument(options.output.directory, "/orchize/outputs", true));
    }
    if (options.verifierDirectory) {
      args.push(
        "--env", "ORCHIZE_VERIFIER=/orchize/verifier",
        "--mount", mountArgument(options.verifierDirectory, "/orchize/verifier", true)
      );
    }
    args.push(this.imageReference, ...options.command);
    return args;
  }

  private dockerIsolationArgs(name: string, workingDirectory: string): string[] {
    return [
      "run",
      "--name",
      name,
      "--label", `orchize.sealed.resource=${name}`,
      "--pull",
      "never",
      "--init",
      "--network",
      "none",
      "--ipc",
      "none",
      "--read-only",
      "--cap-drop",
      "ALL",
      "--security-opt",
      "no-new-privileges=true",
      "--user",
      "65532:65532",
      "--cpus",
      String(this.limits.cpus),
      "--memory",
      String(this.limits.memoryBytes),
      "--memory-swap",
      String(this.limits.memoryBytes),
      "--pids-limit",
      String(this.limits.pids),
      "--ulimit",
      `fsize=${this.limits.maxOutputBytes}:${this.limits.maxOutputBytes}`,
      "--stop-timeout",
      "1",
      "--tmpfs",
      `/tmp:rw,noexec,nosuid,nodev,size=${this.limits.scratchBytes},uid=65532,gid=65532,mode=700`,
      "--workdir",
      workingDirectory,
      "--env",
      "HOME=/tmp/home",
      "--env",
      "TMPDIR=/tmp",
      "--env",
      "LANG=C.UTF-8",
      "--env",
      "LC_ALL=C.UTF-8"
    ];
  }

  private async runProgramContainer(
    name: string,
    startArgs: readonly string[],
    volume: string,
    outputDirectory: string,
    executable: "node" | "python3",
    entrypoint: string,
    programArgs: readonly string[],
    allowedOutputs: SealedExecutionDraft["allowedOutputs"],
    startedAt: number,
    signal?: AbortSignal
  ): Promise<ProcessResult> {
    const collector = containerName(volume, "collector");
    // The root directory consumes one inode in addition to the accepted entries.
    const mountOptions = `rw,nosuid,nodev,noexec,size=${this.limits.maxOutputBytes},nr_inodes=${this.limits.maxOutputFiles + 1},uid=65532,gid=65532,mode=700`;
    let ownedVolume = false;
    let attemptedProgram = false;
    let attemptedCollector = false;
    try {
      const create = await this.dockerControl([
        "volume", "create", "--driver", "local",
        "--label", `orchize.sealed.owner=${volume}`,
        "--opt", "type=tmpfs", "--opt", "device=tmpfs",
        "--opt", `o=${mountOptions}`, volume
      ], signal);
      throwIfProcessAborted(create, signal);
      const description = await this.inspectOutputVolume(volume, signal);
      ownedVolume = ownsVolume(description, volume);
      const driverMatches = description?.Driver === "local";
      const optionsMatch = canonicalJson(description?.Options) === canonicalJson({ device: "tmpfs", o: mountOptions, type: "tmpfs" });
      if (!succeeded(create) || !ownedVolume || !driverMatches || !optionsMatch) {
        throw new SealedRunnerError("DOCKER_UNAVAILABLE", "Docker could not create and verify the isolated bounded output volume.", {
          createExitCode: create.exitCode, createTerminationReason: create.terminationReason,
          createDurationMs: create.durationMs, inspected: description !== undefined,
          ownedVolume, driverMatches, optionsMatch
        });
      }
      attemptedProgram = true;
      const start = await this.processRunner.run({
        command: this.dockerExecutable, args: startArgs,
        timeoutMs: Math.min(30_000, this.processTimeoutWithinDeadline(startedAt)),
        maxStdoutBytes: 64 * 1024, maxStderrBytes: 64 * 1024,
        signal
      });
      throwIfProcessAborted(start, signal);
      if (!succeeded(start)) {
        throw new SealedRunnerError("DOCKER_UNAVAILABLE", "Docker could not start the sealed generated-code container.",
          { reason: start.terminationReason, stderr: start.stderr });
      }
      const program = await this.processRunner.run({
        command: this.dockerExecutable,
        args: [
          "exec",
          "--user",
          "65532:65532",
          name,
          executable,
          entrypoint,
          ...programArgs
        ],
        timeoutMs: this.processTimeoutWithinDeadline(startedAt),
        maxStdoutBytes: this.limits.maxStdoutBytes,
        maxStderrBytes: this.limits.maxStderrBytes,
        signal
      });
      throwIfProcessAborted(program, signal);

      // Keep every descendant frozen until the read-only collector has finished.
      // docker cp cannot access tmpfs: https://docs.docker.com/reference/cli/docker/container/cp/#corner-cases
      const pause = await this.dockerControl(["pause", name], signal);
      throwIfProcessAborted(pause, signal);
      if (!succeeded(pause)) {
        throw new SealedRunnerError(
          "DOCKER_UNAVAILABLE",
          "Docker could not freeze the sealed container before output collection."
        );
      }
      const collectorArgs = this.dockerIsolationArgs(collector, "/orchize/export");
      collectorArgs.push(
        "--mount", `type=volume,source=${volume},target=/orchize/outputs,readonly,volume-nocopy`,
        "--mount", mountArgument(outputDirectory, "/orchize/export", false),
        "--entrypoint", "/usr/local/bin/node", this.imageReference,
        "--input-type=module", "-e", SEALED_OUTPUT_COLLECTOR_SOURCE,
        JSON.stringify({ maxOutputBytes: this.limits.maxOutputBytes, maxOutputFiles: this.limits.maxOutputFiles,
          allowedOutputs: allowedOutputs.map(entry => ({ kind: entry.kind, path: normalizeRelativePath(entry.path) })) })
      );
      attemptedCollector = true;
      const copy = await this.processRunner.run({
        command: this.dockerExecutable,
        args: collectorArgs,
        timeoutMs: this.processTimeoutWithinDeadline(startedAt),
        maxStdoutBytes: 64 * 1024,
        maxStderrBytes: 64 * 1024,
        signal
      });
      throwIfProcessAborted(copy, signal);
      if (!succeeded(copy)) {
        throw new SealedRunnerError(
          "OUTPUT_SCOPE_VIOLATION",
          "The trusted collector rejected or could not safely copy the generated output area.",
          { reason: copy.terminationReason, stderr: copy.stderr }
        );
      }
      return program;
    } finally {
      // Only exact UUID resources from this attempt; never prune shared Docker state.
      // A timed-out create may still have committed, so ownership is checked again.
      const failures: unknown[] = [];
      if (attemptedCollector) {
        try {
          const removal = await this.dockerControl(["rm", "--force", collector]);
          if (!succeeded(removal) && !/No such container/i.test(removal.stderr)) failures.push("collector removal failed");
        } catch (error) { failures.push(error); }
      }
      if (attemptedProgram) {
        try {
          const removal = await this.dockerControl(["rm", "--force", name]);
          if (!succeeded(removal) && !/No such container/i.test(removal.stderr)) failures.push("program removal failed");
        } catch (error) { failures.push(error); }
      }
      try {
        if (!ownedVolume) ownedVolume = ownsVolume(await this.inspectOutputVolume(volume), volume);
        if (ownedVolume && !succeeded(await this.dockerControl(["volume", "rm", volume]))) failures.push("volume removal failed");
      } catch (error) { failures.push(error); }
      if (failures.length) throw new SealedRunnerError("DOCKER_UNAVAILABLE", "Docker could not finish cleanup of the exact sealed attempt resources.");
    }
  }

  private async inspectOutputVolume(
    name: string,
    signal?: AbortSignal
  ): Promise<Record<string, unknown> | undefined> {
    const result = await this.dockerControl(
      ["volume", "inspect", name, "--format", "{{json .}}"],
      signal
    );
    throwIfProcessAborted(result, signal);
    if (!succeeded(result)) return undefined;
    try { return JSON.parse(result.stdout) as Record<string, unknown>; } catch { return undefined; }
  }

  private async runContainer(
    name: string,
    args: readonly string[],
    timeoutMs: number,
    signal?: AbortSignal
  ): Promise<ProcessResult> {
    try {
      return await this.processRunner.run({
        command: this.dockerExecutable,
        args,
        timeoutMs,
        maxStdoutBytes: this.limits.maxStdoutBytes,
        maxStderrBytes: this.limits.maxStderrBytes,
        signal
      });
    } finally {
      // A killed Docker CLI must not leave an orphaned container behind.
      await this.dockerControl(["rm", "--force", name]);
    }
  }

  private async dockerControl(
    args: readonly string[],
    signal?: AbortSignal
  ): Promise<ProcessResult> {
    return await this.processRunner.run({
      command: this.dockerExecutable,
      args,
      timeoutMs: 10_000,
      maxStdoutBytes: 64 * 1024,
      maxStderrBytes: 64 * 1024,
      signal
    });
  }

  private processTimeoutWithinDeadline(startedAt: number): number {
    const remaining = this.limits.nodeTimeoutMs - (Date.now() - startedAt);
    if (remaining <= 0) {
      throw new SealedRunnerError(
        "INVALID_CONFIGURATION",
        "The sealed node exceeded its hard execution deadline."
      );
    }
    return Math.min(this.limits.processTimeoutMs, remaining);
  }

  private requireWithinNodeDeadline(startedAt: number): void {
    if (Date.now() - startedAt >= this.limits.nodeTimeoutMs) {
      throw new SealedRunnerError(
        "INVALID_CONFIGURATION",
        "The sealed node exceeded its 15-minute hard deadline."
      );
    }
  }
}

/** Fixed trusted collector. Never import, evaluate, execute, or extract an output artifact. */
export const SEALED_OUTPUT_COLLECTOR_SOURCE = String.raw`
import { constants } from "node:fs";
import { lstat, opendir, open, mkdir } from "node:fs/promises";
import path from "node:path";
const sourceRoot = "/orchize/outputs";
const destinationRoot = "/orchize/export";
const config = JSON.parse(process.argv[1]);
const fail = () => { throw new Error("Sealed output validation failed."); };
const fold = value => value.toLocaleLowerCase("en-US");
const within = (value, parent) => fold(value).startsWith(fold(parent) + "/");
const allowed = (relative, directory) => config.allowedOutputs.some(entry =>
  fold(relative) === fold(entry.path) ||
  (entry.kind === "directory" && within(relative, entry.path)) ||
  (directory && within(entry.path, relative)));
const portable = name => name.length > 0 && name !== "." && name !== ".." &&
  !/[\\/\u0000-\u001f\u007f<>:"|?*]/u.test(name) && !/[ .]$/u.test(name) &&
  !/^(?:con|prn|aux|nul|conin\$|conout\$|clock\$|com[1-9¹²³]|lpt[1-9¹²³])(?:\.|$)/iu.test(name) &&
  Buffer.from(name, "utf8").toString("utf8") === name;
const entries = [];
const names = new Set();
let bytes = 0;
const root = await lstat(sourceRoot);
const destination = await lstat(destinationRoot);
if (!root.isDirectory() || root.isSymbolicLink() || !destination.isDirectory() ||
    destination.isSymbolicLink()) fail();
const targetDirectory = await opendir(destinationRoot);
try { if (await targetDirectory.read()) fail(); } finally { await targetDirectory.close(); }
const walk = async (directory, prefix = "") => {
  for await (const entry of await opendir(directory)) {
    const name = entry.name;
    if (!portable(name)) fail();
    const relative = prefix ? prefix + "/" + name : name;
    if (relative.length > 1024 || names.has(fold(relative))) fail();
    names.add(fold(relative));
    if (names.size > config.maxOutputFiles) fail();
    const source = path.join(directory, name);
    const metadata = await lstat(source);
    const isDirectory = metadata.isDirectory();
    if (metadata.isSymbolicLink() || metadata.dev !== root.dev ||
        (!isDirectory && (!metadata.isFile() || metadata.nlink !== 1)) ||
        !allowed(relative, isDirectory)) fail();
    if (!isDirectory) {
      if (!Number.isSafeInteger(metadata.size) || metadata.size < 0) fail();
      bytes += metadata.size;
      if (bytes > config.maxOutputBytes) fail();
    }
    entries.push({ relative, source, metadata, isDirectory });
    if (isDirectory) await walk(source, relative);
  }
};
// Complete validation precedes the first host write; the producing cgroup stays paused.
await walk(sourceRoot);
const buffer = Buffer.alloc(64 * 1024);
for (const entry of entries) {
  const target = path.join(destinationRoot, ...entry.relative.split("/"));
  if (entry.isDirectory) { await mkdir(target, { mode: 0o700 }); continue; }
  const input = await open(entry.source, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const before = await input.stat();
    if (!before.isFile() || before.nlink !== 1 || before.ino !== entry.metadata.ino ||
        before.dev !== entry.metadata.dev || before.size !== entry.metadata.size) fail();
    const output = await open(target, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
    try {
      let position = 0;
      while (position < before.size) {
        const count = (await input.read(buffer, 0, Math.min(buffer.length, before.size - position), position)).bytesRead;
        if (!count) fail();
        let written = 0;
        while (written < count) {
          const amount = (await output.write(buffer, written, count - written, position + written)).bytesWritten;
          if (!amount) fail();
          written += amount;
        }
        position += count;
      }
      const after = await input.stat();
      if (after.size !== before.size || after.mtimeMs !== before.mtimeMs || after.ctimeMs !== before.ctimeMs ||
          (await input.read(buffer, 0, 1, before.size)).bytesRead) fail();
      await output.sync();
    } finally { await output.close(); }
  } finally { await input.close(); }
}
console.log(JSON.stringify({ version: 1, entries: entries.length, bytes }));
`;

function ownsVolume(description: Record<string, unknown> | undefined, name: string): boolean {
  return description?.Name === name && (description.Labels as Record<string, unknown> | undefined)?.["orchize.sealed.owner"] === name;
}

function pinnedDockerImageReference(image: string, digest: string): string {
  const lastSlash = image.lastIndexOf("/");
  const lastColon = image.lastIndexOf(":");
  const repository = lastColon > lastSlash ? image.slice(0, lastColon) : image;
  return `${repository}@${digest}`;
}

function validateConfig(config: SealedRunnerConfig): void {
  if (
    !config.image ||
    config.image.includes("@") ||
    /[\s\0\r\n]/u.test(config.image) ||
    config.image.startsWith("-")
  ) {
    throw new SealedRunnerError(
      "INVALID_CONFIGURATION",
      "A concrete runner image repository and optional tag are required."
    );
  }
  if (!SHA256_DIGEST_PATTERN.test(config.imageDigest)) {
    throw new SealedRunnerError(
      "INVALID_CONFIGURATION",
      "The runner image must be locked to an immutable sha256 digest."
    );
  }
  for (const root of [config.stagingRoot, config.outputRoot, config.verifierRoot]) {
    if (!path.isAbsolute(root)) {
      throw new SealedRunnerError(
        "INVALID_CONFIGURATION",
        "Sealed runner roots must be absolute paths."
      );
    }
  }
}

function validateLimits(limits: SealedRunnerLimits): void {
  const integerLimits: Array<[string, number, number]> = [
    ["memoryBytes", limits.memoryBytes, DEFAULT_SEALED_RUNNER_LIMITS.memoryBytes],
    ["pids", limits.pids, DEFAULT_SEALED_RUNNER_LIMITS.pids],
    ["scratchBytes", limits.scratchBytes, DEFAULT_SEALED_RUNNER_LIMITS.scratchBytes],
    ["maxOutputBytes", limits.maxOutputBytes, DEFAULT_SEALED_RUNNER_LIMITS.maxOutputBytes],
    ["maxOutputFiles", limits.maxOutputFiles, DEFAULT_SEALED_RUNNER_LIMITS.maxOutputFiles],
    ["maxStdoutBytes", limits.maxStdoutBytes, DEFAULT_SEALED_RUNNER_LIMITS.maxStdoutBytes],
    ["maxStderrBytes", limits.maxStderrBytes, DEFAULT_SEALED_RUNNER_LIMITS.maxStderrBytes],
    ["processTimeoutMs", limits.processTimeoutMs, DEFAULT_SEALED_RUNNER_LIMITS.processTimeoutMs],
    ["nodeTimeoutMs", limits.nodeTimeoutMs, DEFAULT_SEALED_RUNNER_LIMITS.nodeTimeoutMs]
  ];
  for (const [name, value, maximum] of integerLimits) {
    if (!Number.isSafeInteger(value) || value <= 0 || value > maximum) {
      throw new SealedRunnerError(
        "INVALID_CONFIGURATION",
        `${name} must be a positive integer no greater than ${maximum}.`
      );
    }
  }
  if (!Number.isFinite(limits.cpus) || limits.cpus <= 0 || limits.cpus > 2) {
    throw new SealedRunnerError(
      "INVALID_CONFIGURATION",
      "cpus must be greater than zero and no greater than two."
    );
  }
}

function validateAttempt(request: SealedExecutionDraft | SealedExecutionRequest): void {
  if (!/^[A-Za-z0-9_.-]{1,80}$/u.test(request.attemptId)) {
    throw new SealedRunnerError(
      "INVALID_CONFIGURATION",
      "A sealed attempt ID may contain only letters, digits, dots, dashes, and underscores."
    );
  }
  if (!SHA256_HEX_PATTERN.test(request.verifier.treeSha256.toLowerCase())) {
    throw new SealedRunnerError(
      "INVALID_CONFIGURATION",
      "The verifier must declare a 64-character SHA-256 tree hash."
    );
  }
  if (request.allowedOutputs.length === 0) {
    throw new SealedRunnerError(
      "INVALID_CONFIGURATION",
      "A generated-code node must predeclare at least one accepted output path."
    );
  }
  for (const value of [
    ...(request.program.args ?? []),
    ...(request.verifier.args ?? [])
  ]) {
    if (value.includes("\0")) {
      throw new SealedRunnerError(
        "INVALID_CONFIGURATION",
        "Container arguments may not contain NUL bytes."
      );
    }
  }
  request.allowedOutputs.forEach((entry) => normalizeRelativePath(entry.path));
}

function runtimeExecutable(runtime: SealedRuntime): "node" | "python3" {
  return runtime === "node" ? "node" : "python3";
}

function mountArgument(source: string, target: string, readOnly: boolean): string {
  return `type=bind,source=${source},target=${target}${readOnly ? ",readonly" : ""}`;
}

function assertDirectChild(root: string, directory: string, label: string): void {
  const relative = path.relative(root, directory);
  if (
    relative === "" ||
    relative === ".." ||
    path.isAbsolute(relative) ||
    relative.split(path.sep).length !== 1
  ) {
    throw new SealedRunnerError(
      "INVALID_PATH",
      `The sealed ${label} must be one direct child of its configured root.`
    );
  }
}

function assertDisjointDirectories(directories: readonly string[]): void {
  for (let leftIndex = 0; leftIndex < directories.length; leftIndex += 1) {
    const left = directories[leftIndex];
    if (!left) continue;
    for (let rightIndex = leftIndex + 1; rightIndex < directories.length; rightIndex += 1) {
      const right = directories[rightIndex];
      if (!right) continue;
      const relative = path.relative(left, right);
      if (
        relative === "" ||
        (!relative.startsWith(`..${path.sep}`) && relative !== ".." && !path.isAbsolute(relative))
      ) {
        throw new SealedRunnerError(
          "INVALID_PATH",
          "Sealed input, output, and verifier directories must not overlap."
        );
      }
      const reverse = path.relative(right, left);
      if (
        reverse === "" ||
        (!reverse.startsWith(`..${path.sep}`) && reverse !== ".." && !path.isAbsolute(reverse))
      ) {
        throw new SealedRunnerError(
          "INVALID_PATH",
          "Sealed input, output, and verifier directories must not overlap."
        );
      }
    }
  }
}

function containerName(attemptId: string, phase: string): string {
  const safeAttempt = attemptId.toLowerCase().replace(/[^a-z0-9_.-]/gu, "-").slice(0, 40);
  return `orchize-${safeAttempt}-${phase}-${randomUUID()}`;
}

function succeeded(result: ProcessResult): boolean {
  return result.exitCode === 0 && result.terminationReason === "completed";
}

function withAbortSignal(
  processRunner: ProcessRunner,
  signal?: AbortSignal
): ProcessRunner {
  if (!signal) return processRunner;
  return {
    run: async (invocation) =>
      await processRunner.run({ ...invocation, signal })
  };
}

function throwIfProcessAborted(
  result: ProcessResult,
  signal?: AbortSignal
): void {
  throwIfAborted(signal);
  if (result.terminationReason === "aborted") throw abortError();
}

function throwIfAborted(signal?: AbortSignal): void {
  if (!signal?.aborted) return;
  throw signal.reason ?? abortError();
}

function abortError(): Error {
  const error = new Error("Sealed execution was cancelled.");
  error.name = "AbortError";
  return error;
}

function hashCanonical(value: unknown): string {
  return createHash("sha256").update(canonicalJson(value)).digest("hex");
}

function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  const object = value as Record<string, unknown>;
  return `{${Object.keys(object)
    .sort()
    .map((key) => `${JSON.stringify(key)}:${canonicalJson(object[key])}`)
    .join(",")}}`;
}

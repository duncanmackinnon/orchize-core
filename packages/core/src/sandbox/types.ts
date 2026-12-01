export const SHA256_DIGEST_PATTERN = /^sha256:[a-f0-9]{64}$/u;
export const SHA256_HEX_PATTERN = /^[a-f0-9]{64}$/u;

export type SealedRuntime = "node" | "python";

export interface ProcessInvocation {
  command: string;
  args: readonly string[];
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  timeoutMs: number;
  maxStdoutBytes: number;
  maxStderrBytes: number;
  signal?: AbortSignal;
}

export type ProcessTerminationReason =
  | "completed"
  | "timeout"
  | "output_limit"
  | "aborted"
  | "spawn_error";

export interface ProcessResult {
  exitCode: number | null;
  stdout: string;
  stderr: string;
  stdoutBytes: number;
  stderrBytes: number;
  durationMs: number;
  terminationReason: ProcessTerminationReason;
}

export interface ProcessRunner {
  run(invocation: ProcessInvocation): Promise<ProcessResult>;
}

export interface DockerReadiness {
  ready: boolean;
  dockerDesktop: boolean;
  linuxEngine: boolean;
  wsl2: boolean;
  serverVersion?: string;
  diagnostics: readonly string[];
}

export interface SealedRunnerLimits {
  cpus: number;
  memoryBytes: number;
  pids: number;
  scratchBytes: number;
  maxOutputBytes: number;
  maxOutputFiles: number;
  maxStdoutBytes: number;
  maxStderrBytes: number;
  processTimeoutMs: number;
  nodeTimeoutMs: number;
}

export const DEFAULT_SEALED_RUNNER_LIMITS: Readonly<SealedRunnerLimits> = {
  cpus: 2,
  memoryBytes: 2 * 1024 * 1024 * 1024,
  pids: 64,
  scratchBytes: 512 * 1024 * 1024,
  maxOutputBytes: 512 * 1024 * 1024,
  maxOutputFiles: 2_000,
  maxStdoutBytes: 1024 * 1024,
  maxStderrBytes: 1024 * 1024,
  processTimeoutMs: 2 * 60 * 1_000,
  nodeTimeoutMs: 15 * 60 * 1_000
};

export interface SealedRunnerConfig {
  dockerExecutable?: string;
  image: string;
  imageDigest: string;
  stagingRoot: string;
  outputRoot: string;
  verifierRoot: string;
  limits?: Partial<SealedRunnerLimits>;
  /** Primarily for deterministic readiness tests. Defaults to process.platform. */
  platform?: NodeJS.Platform;
}

export interface SealedProgram {
  runtime: SealedRuntime;
  relativePath: string;
  args?: readonly string[];
}

export interface SealedVerifier {
  runtime: SealedRuntime;
  directory: string;
  relativePath: string;
  /** SHA-256 of the canonical verifier directory tree, without the `sha256:` prefix. */
  treeSha256: string;
  args?: readonly string[];
}

export type AllowedOutput =
  | { path: string; kind: "file" }
  | { path: string; kind: "directory" };

export interface ExecutionApprovalBinding {
  version: 1;
  executable: "node" | "python3";
  imageDigest: string;
  programSha256: string;
  inputTreeSha256: string;
  verifierTreeSha256: string;
  manifestSha256: string;
}

export interface SealedExecutionRequest {
  attemptId: string;
  signal?: AbortSignal;
  inputDirectory: string;
  outputDirectory: string;
  program: SealedProgram;
  verifier: SealedVerifier;
  allowedOutputs: readonly AllowedOutput[];
  approval: ExecutionApprovalBinding;
}

export type SealedExecutionDraft = Omit<SealedExecutionRequest, "approval">;

export interface SealedArtifact {
  relativePath: string;
  sha256: string;
  bytes: number;
}

export interface SealedExecutionResult {
  status: "verified" | "program_failed" | "verification_failed" | "rejected";
  program: ProcessResult;
  verifier?: ProcessResult;
  artifacts: readonly SealedArtifact[];
  inputTreeSha256: string;
  outputTreeSha256?: string;
}

export interface ImagePullApproval {
  image: string;
  digest: string;
  approved: true;
}

import { randomUUID } from "node:crypto";
import { chmod, cp, mkdir, readdir, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import type { SealedDockerRunner } from "../sandbox/sealed-runner.js";
import { hashDirectoryTree } from "../sandbox/path-safety.js";
import { managedWorkspaceTreeSha256 } from "../execution/managed-environment-state.js";
import type { SealedExecutionDraft } from "../sandbox/types.js";

export interface BenchmarkSealedExecution {
  runner: SealedDockerRunner;
  roots: {
    staging: string;
    output: string;
    verifiers: string;
  };
}

export interface BenchmarkCommandResult {
  output: string;
  exitCode: number;
  workspaceTreeSha256?: string;
}

const WRAPPER_SOURCE = String.raw`
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";

const spec = JSON.parse(readFileSync("/orchize/verifier/benchmark-spec.json", "utf8"));
const executable =
  spec.runtime === "node"
    ? process.execPath
    : spec.runtime === "python"
      ? "python3"
      : "npm";
const result = spawnSync(executable, spec.args, {
  cwd: "/orchize/inputs",
  shell: false,
  encoding: "utf8",
  maxBuffer: 1024 * 1024,
  env: {
    HOME: "/tmp/home",
    TMPDIR: "/tmp",
    LANG: "C.UTF-8",
    LC_ALL: "C.UTF-8",
    PATH: "/usr/local/bin:/usr/bin:/bin",
    CI: "1",
    NO_COLOR: "1",
    ORCHIZE_INPUTS: "/orchize/inputs",
    ORCHIZE_OUTPUTS: "/orchize/outputs"
  }
});
if (result.stdout) process.stdout.write(result.stdout);
if (result.stderr) process.stderr.write(result.stderr);
if (result.error) {
  process.stderr.write(result.error.name + ": " + result.error.message);
  process.exit(126);
}
process.exit(result.status === spec.expectedExitCode ? 0 : 1);
`;

const NOOP_SOURCE = String.raw`
import { writeFileSync } from "node:fs";
writeFileSync("/orchize/outputs/.orchize-benchmark-marker", "verified-input-staged\n", "utf8");
`;

export async function executeSealedBenchmarkCommand(
  sealed: BenchmarkSealedExecution,
  inputWorkspace: string,
  command: { executable: string; args: string[] },
  expectedExitCode: number
): Promise<BenchmarkCommandResult> {
  const runtime = sealedBenchmarkRuntimeFor(command.executable);
  validateArguments(command.args);
  if (!Number.isSafeInteger(expectedExitCode)) {
    throw new Error("Benchmark verifier expectedExitCode must be a safe integer.");
  }
  const attemptId = `benchmark-${randomUUID()}`;
  const inputDirectory = path.join(sealed.roots.staging, attemptId);
  const outputDirectory = path.join(sealed.roots.output, attemptId);
  const verifierDirectory = path.join(sealed.roots.verifiers, attemptId);
  await Promise.all([
    mkdir(sealed.roots.staging, { recursive: true }),
    mkdir(sealed.roots.output, { recursive: true }),
    mkdir(sealed.roots.verifiers, { recursive: true })
  ]);
  try {
    await cp(inputWorkspace, inputDirectory, { recursive: true });
    const workspaceTreeSha256 = await managedWorkspaceTreeSha256(inputDirectory);
    // The immutable evaluation view may already be 0555. The harness adds one
    // hash-bound no-op before Docker remounts the complete input tree read-only.
    await chmod(inputDirectory, 0o755).catch(() => undefined);
    await writeFile(path.join(inputDirectory, ".orchize-benchmark-noop.mjs"), NOOP_SOURCE, { encoding: "utf8", flag: "wx" });
    await mkdir(outputDirectory, { recursive: true });
    await mkdir(verifierDirectory, { recursive: true });
    await writeFile(path.join(verifierDirectory, "benchmark-wrapper.mjs"), WRAPPER_SOURCE, "utf8");
    await writeFile(
      path.join(verifierDirectory, "benchmark-spec.json"),
      `${JSON.stringify({ runtime, args: command.args, expectedExitCode })}\n`,
      "utf8"
    );
    const verifierTree = await hashDirectoryTree(verifierDirectory);
    const draft: SealedExecutionDraft = {
      attemptId,
      inputDirectory,
      outputDirectory,
      program: {
        runtime: "node",
        relativePath: ".orchize-benchmark-noop.mjs"
      },
      verifier: {
        runtime: "node",
        directory: verifierDirectory,
        relativePath: "benchmark-wrapper.mjs",
        treeSha256: verifierTree.sha256
      },
      allowedOutputs: [{ path: ".orchize-benchmark-marker", kind: "file" }]
    };
    const approval = await sealed.runner.createApprovalBinding(draft);
    const result = await sealed.runner.execute({ ...draft, approval });
    const verified = result.status === "verified";
    return {
      output: [
        result.program.stdout,
        result.program.stderr,
        result.verifier?.stdout,
        result.verifier?.stderr,
        `sealed runner status: ${result.status}`
      ].filter(Boolean).join("\n"),
      exitCode: verified ? expectedExitCode : expectedExitCode === 0 ? 1 : 0,
      workspaceTreeSha256
    };
  } finally {
    await makeTreeWritable(inputDirectory).catch(() => undefined);
    await Promise.all([
      rm(inputDirectory, { recursive: true, force: true }),
      rm(outputDirectory, { recursive: true, force: true }),
      rm(verifierDirectory, { recursive: true, force: true })
    ]);
  }
}

async function makeTreeWritable(root: string): Promise<void> {
  await chmod(root, 0o700);
  for (const entry of await readdir(root, { withFileTypes: true })) {
    if (entry.isDirectory()) await makeTreeWritable(path.join(root, entry.name));
  }
}

export function sealedBenchmarkRuntimeFor(
  executable: string
): "node" | "python" | "npm" {
  const name = path.basename(executable).toLowerCase();
  if (["node", "node.exe"].includes(name)) return "node";
  if (["python", "python.exe", "python3", "python3.exe"].includes(name)) return "python";
  if (["npm", "npm.cmd"].includes(name)) return "npm";
  throw new Error(
    `Benchmark verifier executable ${executable} is unavailable in the sealed Node/Python toolchain.`
  );
}

function validateArguments(args: string[]): void {
  if (args.length > 64) throw new Error("Benchmark verifier has too many arguments.");
  for (const argument of args) {
    if (argument.includes("\0") || Buffer.byteLength(argument, "utf8") > 16_384) {
      throw new Error("Benchmark verifier contains an invalid or oversized argument.");
    }
    if (/^[a-zA-Z]:[\\/]/.test(argument)) {
      throw new Error("Benchmark verifier arguments cannot expose host absolute paths.");
    }
  }
}

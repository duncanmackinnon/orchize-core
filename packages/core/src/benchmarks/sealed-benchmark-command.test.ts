import assert from "node:assert/strict";
import { afterEach, describe, it } from "node:test";
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { SealedDockerRunner } from "../sandbox/sealed-runner.js";
import type {
  ExecutionApprovalBinding,
  ProcessResult,
  SealedExecutionDraft,
  SealedExecutionRequest,
  SealedExecutionResult
} from "../sandbox/types.js";
import { executeSealedBenchmarkCommand } from "./sealed-benchmark-command.js";

const temporaryDirectories: string[] = [];

afterEach(async () => {
  await Promise.all(
    temporaryDirectories.splice(0).map((directory) =>
      rm(directory, { recursive: true, force: true })
    )
  );
});

describe("sealed benchmark command adapter", () => {
  it("binds a JSON verifier spec and a nonempty managed output declaration", async () => {
    const fixture = await makeFixture();
    const runner = new CapturingRunner("verified");

    const result = await executeSealedBenchmarkCommand(
      { runner: runner as unknown as SealedDockerRunner, roots: fixture.roots },
      fixture.workspace,
      { executable: "node", args: ["--test", ".orchize-verifier/case.verifier.mjs"] },
      0
    );

    assert.equal(result.exitCode, 0);
    assert.deepEqual(runner.draft?.allowedOutputs, [
      { path: ".orchize-benchmark-marker", kind: "file" }
    ]);
    assert.equal(runner.draft?.verifier.args, undefined);
    assert.deepEqual(runner.spec, {
      runtime: "node",
      args: ["--test", ".orchize-verifier/case.verifier.mjs"],
      expectedExitCode: 0
    });
    assert.match(runner.wrapper, /benchmark-spec\.json/u);
    assert.doesNotMatch(runner.wrapper, /base64url/u);
    await assertAttemptRootsAreEmpty(fixture.roots);
  });

  it("maps a sealed verification failure to a mismatching oracle exit code", async () => {
    const fixture = await makeFixture();
    const runner = new CapturingRunner("verification_failed");

    const result = await executeSealedBenchmarkCommand(
      { runner: runner as unknown as SealedDockerRunner, roots: fixture.roots },
      fixture.workspace,
      { executable: "python3", args: [".orchize-verifier/check.py"] },
      0
    );

    assert.equal(result.exitCode, 1);
    assert.match(result.output, /verification_failed/u);
    await assertAttemptRootsAreEmpty(fixture.roots);
  });
});

class CapturingRunner {
  draft?: SealedExecutionDraft;
  spec?: unknown;
  wrapper = "";

  constructor(
    private readonly status: SealedExecutionResult["status"]
  ) {}

  async createApprovalBinding(
    draft: SealedExecutionDraft
  ): Promise<ExecutionApprovalBinding> {
    this.draft = draft;
    this.spec = JSON.parse(
      await readFile(path.join(draft.verifier.directory, "benchmark-spec.json"), "utf8")
    );
    this.wrapper = await readFile(
      path.join(draft.verifier.directory, draft.verifier.relativePath),
      "utf8"
    );
    return {
      version: 1,
      executable: "node",
      imageDigest: `sha256:${"a".repeat(64)}`,
      programSha256: "b".repeat(64),
      inputTreeSha256: "c".repeat(64),
      verifierTreeSha256: draft.verifier.treeSha256,
      manifestSha256: "d".repeat(64)
    };
  }

  async execute(request: SealedExecutionRequest): Promise<SealedExecutionResult> {
    assert.equal(request.verifier.treeSha256, request.approval.verifierTreeSha256);
    return {
      status: this.status,
      program: processResult(0),
      verifier: processResult(this.status === "verified" ? 0 : 1),
      artifacts: [],
      inputTreeSha256: request.approval.inputTreeSha256
    };
  }
}

function processResult(exitCode: number): ProcessResult {
  return {
    exitCode,
    stdout: "",
    stderr: "",
    stdoutBytes: 0,
    stderrBytes: 0,
    durationMs: 1,
    terminationReason: "completed"
  };
}

async function makeFixture(): Promise<{
  workspace: string;
  roots: { staging: string; output: string; verifiers: string };
}> {
  const root = await mkdtemp(path.join(os.tmpdir(), "orchize-sealed-benchmark-test-"));
  temporaryDirectories.push(root);
  const workspace = path.join(root, "workspace");
  const roots = {
    staging: path.join(root, "runner", "inputs"),
    output: path.join(root, "runner", "outputs"),
    verifiers: path.join(root, "runner", "verifiers")
  };
  await mkdir(workspace, { recursive: true });
  await writeFile(path.join(workspace, "input.txt"), "fixture\n", "utf8");
  return { workspace, roots };
}

async function assertAttemptRootsAreEmpty(roots: {
  staging: string;
  output: string;
  verifiers: string;
}): Promise<void> {
  for (const root of Object.values(roots)) {
    assert.deepEqual(await readdir(root), []);
  }
}

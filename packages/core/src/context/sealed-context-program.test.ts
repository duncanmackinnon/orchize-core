import { test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, mkdir, readFile, readdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { tmpdir } from "node:os";
import { spawn } from "node:child_process";
import { once } from "node:events";
import type { SealedDockerRunner } from "../sandbox/sealed-runner.js";
import type { SealedExecutionDraft, SealedExecutionRequest } from "../sandbox/types.js";
import { hashDirectoryTree } from "../sandbox/path-safety.js";
import { contextHash } from "./context-execution-journal.js";
import { createSealedContextProgramRunner, recoverContextProgramStaging } from "./sealed-context-program.js";

async function roots() {
  const directory = await mkdtemp(path.join(tmpdir(), "orchize-context-sealed-"));
  const roots = { staging: path.join(directory, "inputs"), output: path.join(directory, "outputs"), verifiers: path.join(directory, "verifiers") };
  await Promise.all(Object.values(roots).map(root => mkdir(root)));
  return roots;
}

test("sealed adapter binds its exact application verifier and cleans plaintext staging", async () => {
  const directories = await roots();
  const content = JSON.stringify({ type: "final", answer: "Found A.", citations: [{ sourceId: "s", start: 0, end: 1, quote: "A" }] });
  let draft: SealedExecutionDraft | undefined;
  const runner = {
    imageDigest: `sha256:${"a".repeat(64)}`, limits: { maxOutputBytes: 64_000 },
    createApprovalBinding: async (request: SealedExecutionDraft) => { draft = request; return {}; },
    execute: async (request: SealedExecutionRequest) => {
      assert.equal((await hashDirectoryTree(request.verifier.directory)).sha256, request.verifier.treeSha256);
      assert.deepEqual(JSON.parse(await readFile(path.join(request.inputDirectory, "corpus.json"), "utf8")), [{ sourceId: "s", start: 0, end: 1, content: "A", sha256: contextHash("A") }]);
      await mkdir(request.outputDirectory);
      await writeFile(path.join(request.outputDirectory, "action.json"), content);
      return { status: "verified", artifacts: [{ relativePath: "action.json", bytes: Buffer.byteLength(content), sha256: contextHash(content) }], inputTreeSha256: "input", outputTreeSha256: "output" };
    }
  } as unknown as SealedDockerRunner;
  const execute = createSealedContextProgramRunner(runner, directories);
  const result = await execute({ program: "synthetic program", corpus: [{ sourceId: "s", start: 0, end: 1, content: "A", sha256: contextHash("A") }], receipts: [], signal: new AbortController().signal });
  assert.equal(result.content, content);
  assert.equal(execute.capability.verifierTreeSha256, draft!.verifier.treeSha256);
  assert.equal(execute.capability.imageDigest, runner.imageDigest);
  assert.deepEqual(await readdir(directories.staging), []);
  assert.deepEqual(await readdir(directories.output), []);
  const verifierSource = await readFile(path.join(draft!.verifier.directory, "verify.mjs"), "utf8");
  assert.match(verifierSource, /citations.length<1/);
});

test("startup recovery removes only UUID scopes of a known exited owner", async () => {
  const directories = await roots();
  const child = spawn(process.execPath, ["-e", "process.exit(0)"], { windowsHide: true, stdio: "ignore" });
  const exitedPid = child.pid!;
  await once(child, "exit");
  const dead = `context-${randomUUID()}`, live = `context-${randomUUID()}`;
  for (const [attemptId, pid] of [[dead, exitedPid], [live, process.pid]] as const) {
    await mkdir(path.join(directories.staging, attemptId));
    await writeFile(path.join(directories.staging, attemptId, "corpus.json"), "retained source");
    await mkdir(path.join(directories.output, attemptId));
    await writeFile(path.join(directories.staging, `.${attemptId}.lease.json`), JSON.stringify({ version: 1, attemptId, pid }));
  }
  await mkdir(path.join(directories.staging, "unowned-directory"));
  const malformed = `.context-${randomUUID()}.lease.json`;
  await writeFile(path.join(directories.staging, malformed), '{"version":');
  const diagnostics: string[] = [];
  assert.equal(await recoverContextProgramStaging(directories, message => diagnostics.push(message)), 1);
  assert.equal(diagnostics.length, 1);
  const remaining = await readdir(directories.staging);
  assert.equal(remaining.includes(dead), false);
  assert.equal(remaining.includes(live), true);
  assert.equal(remaining.includes("unowned-directory"), true);
  assert.equal(remaining.includes(malformed), true);
  assert.deepEqual(await readdir(directories.output), [live]);
});

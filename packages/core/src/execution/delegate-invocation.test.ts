import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { DelegateInvocation } from "./delegate-invocation.js";

const identity = { taskId: "task-a", role: "reviewer", turn: 1,
  scopeHash: "a".repeat(64), instructionSha256: "b".repeat(64) };

test("invocation binding survives restart and never releases a claimed dispatch", async t => {
  const directory = await mkdtemp(path.join(tmpdir(), "orchize-delegate-binding-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const file = path.join(directory, "task-mailbox.sqlite");
  const first = DelegateInvocation.bind(file, identity);
  assert.throws(() => first.claimDispatch(), /indeterminate completion/);
  first.bindRequest("c".repeat(64));
  assert.throws(() => first.bindRequest("d".repeat(64)), /request cannot change/);
  first.claimDispatch(); first.close();
  assert.throws(() => DelegateInvocation.bind(file, { ...identity, scopeHash: "f".repeat(64) }), /scope changed/);
  assert.throws(() => DelegateInvocation.bind(file, { ...identity, instructionSha256: "f".repeat(64) }), /instruction cannot change/);
  const resumed = DelegateInvocation.bind(file, identity);
  resumed.bindRequest("c".repeat(64));
  assert.throws(() => resumed.claimDispatch(), /indeterminate completion/);
  resumed.close();
  // A later turn is new work, even if the authorized policy has changed.
  const next = DelegateInvocation.bind(file, { ...identity, turn: 2, scopeHash: "f".repeat(64) });
  next.bindRequest("e".repeat(64)); next.claimDispatch(); next.close();
  const corrupt = new DatabaseSync(file);
  corrupt.exec("UPDATE delegate_invocations SET request_sha256=NULL WHERE turn=1"); corrupt.close();
  const missingRequest = DelegateInvocation.bind(file, identity);
  assert.throws(() => missingRequest.bindRequest("c".repeat(64)), /request cannot change/);
  assert.throws(() => missingRequest.claimDispatch(), /indeterminate completion/);
  missingRequest.close();
});

test("independent processes race for one durable delegate dispatch claim", { timeout: 30_000 }, async t => {
  const directory = await mkdtemp(path.join(tmpdir(), "orchize-delegate-race-"));
  const file = path.join(directory, "task-mailbox.sqlite");
  const seed = DelegateInvocation.bind(file, identity); seed.bindRequest("c".repeat(64)); seed.close();
  const children: ChildProcess[] = [];
  t.after(() => { for (const child of children) if (child.exitCode === null) child.kill(); });
  const launch = () => {
    const source = `
      import { DelegateInvocation } from ${JSON.stringify(new URL("./delegate-invocation.js", import.meta.url).href)};
      const binding = DelegateInvocation.bind(${JSON.stringify(file)}, ${JSON.stringify(identity)});
      process.on("message", () => {
        let status;
        try { binding.claimDispatch(); status = "claimed"; }
        catch { status = "rejected"; }
        binding.close();
        process.send({status}, () => process.disconnect());
      });
      process.send({status: "ready"});
    `;
    const loaderArgs = import.meta.url.endsWith(".ts") ? ["--import", "tsx"] : [];
    const child = spawn(process.execPath, [...loaderArgs, "--input-type=module", "-e", source], { stdio: ["ignore", "ignore", "pipe", "ipc"] });
    children.push(child);
    let readyResolve!: () => void, readyReject!: (error: Error) => void;
    let resultResolve!: (value: string) => void, resultReject!: (error: Error) => void;
    const ready = new Promise<void>((resolve, reject) => { readyResolve = resolve; readyReject = reject; });
    const result = new Promise<string>((resolve, reject) => { resultResolve = resolve; resultReject = reject; });
    void ready.catch(() => {}); void result.catch(() => {});
    let stderr = "";
    child.stderr!.on("data", chunk => { stderr = (stderr + String(chunk)).slice(-2_000); });
    const fail = (error: Error) => { readyReject(error); resultReject(error); };
    const timer = setTimeout(() => { child.kill(); fail(new Error(`Delegate claim timed out: ${stderr}`)); }, 20_000);
    child.on("error", fail);
    child.on("message", value => {
      const message = value as { status: string };
      if (message.status === "ready") readyResolve(); else resultResolve(message.status);
    });
    const exited = new Promise<void>((resolve, reject) => child.on("exit", code => {
      clearTimeout(timer);
      if (code === 0) resolve(); else { const error = new Error(`Delegate claimant exited ${code}: ${stderr}`); fail(error); reject(error); }
    }));
    void exited.catch(() => {});
    return { child, ready, result, exited };
  };
  const racers = [launch(), launch()];
  await Promise.all(racers.map(racer => racer.ready));
  for (const racer of racers) racer.child.send("claim");
  assert.deepEqual((await Promise.all(racers.map(racer => racer.result))).sort(), ["claimed", "rejected"]);
  await Promise.all(racers.map(racer => racer.exited));
  const reopened = DelegateInvocation.bind(file, identity);
  assert.throws(() => reopened.claimDispatch(), /indeterminate completion/); reopened.close();
  await rm(directory, { recursive: true, force: true });
});

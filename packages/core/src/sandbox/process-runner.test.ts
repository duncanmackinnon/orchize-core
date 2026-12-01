import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { NodeProcessRunner } from "./process-runner.js";

describe("NodeProcessRunner", () => {
  it("does not spawn a process for a pre-aborted invocation", async () => {
    const runner = new NodeProcessRunner();
    const result = await runner.run({
      command: "this-command-must-not-be-spawned",
      args: [],
      timeoutMs: 10_000,
      maxStdoutBytes: 64,
      maxStderrBytes: 64,
      signal: AbortSignal.abort()
    });
    assert.equal(result.terminationReason, "aborted");
    assert.equal(result.exitCode, null);
  });

  it("terminates an active process when its signal is aborted", async () => {
    const runner = new NodeProcessRunner();
    const controller = new AbortController();
    const pending = runner.run({
      command: process.execPath,
      args: ["-e", "setInterval(() => {}, 1000)"],
      timeoutMs: 10_000,
      maxStdoutBytes: 64,
      maxStderrBytes: 64,
      signal: controller.signal
    });
    setTimeout(() => controller.abort(), 25).unref();

    const result = await pending;
    assert.equal(result.terminationReason, "aborted");
    assert.equal(result.exitCode, null);
  });

  it("caps captured output and terminates noisy children", async () => {
    const runner = new NodeProcessRunner();
    const result = await runner.run({
      command: process.execPath,
      args: ["-e", "process.stdout.write('x'.repeat(100000))"],
      timeoutMs: 10_000,
      maxStdoutBytes: 64,
      maxStderrBytes: 64
    });
    assert.equal(result.terminationReason, "output_limit");
    assert.equal(Buffer.byteLength(result.stdout), 64);
    assert.ok(result.stdoutBytes > 64);
  });

  it("enforces process timeouts", async () => {
    const runner = new NodeProcessRunner();
    const result = await runner.run({
      command: process.execPath,
      args: ["-e", "setInterval(() => {}, 1000)"],
      timeoutMs: 25,
      maxStdoutBytes: 64,
      maxStderrBytes: 64
    });
    assert.equal(result.terminationReason, "timeout");
  });
});

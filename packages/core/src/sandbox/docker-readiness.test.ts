import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { probeDockerWsl2Readiness } from "./docker-readiness.js";
import type { ProcessInvocation, ProcessResult, ProcessRunner } from "./types.js";

describe("probeDockerWsl2Readiness", () => {
  it("requires Docker Desktop, the Linux engine, and WSL2", async () => {
    const runner = new ProbeRunner((invocation) => {
      if (invocation.command === "docker") {
        return result({
          stdout: JSON.stringify({
            OperatingSystem: "Docker Desktop",
            OSType: "linux",
            Name: "docker-desktop",
            ServerVersion: "28.0.0"
          })
        });
      }
      if (invocation.args[0] === "--status") {
        return result({ stdout: "Default Distribution: Ubuntu\nDefault Version: 2\n" });
      }
      return result({ stdout: "  NAME              STATE           VERSION\n* docker-desktop    Running         2\n" });
    });

    const readiness = await probeDockerWsl2Readiness(runner, "docker", "win32");
    assert.equal(readiness.ready, true);
    assert.equal(readiness.linuxEngine, true);
    assert.equal(readiness.wsl2, true);
  });

  it("fails closed when Docker is unavailable", async () => {
    const runner = new ProbeRunner(() =>
      result({ exitCode: 1, stderr: "daemon unavailable" })
    );
    const readiness = await probeDockerWsl2Readiness(runner, "docker", "win32");
    assert.equal(readiness.ready, false);
    assert.match(readiness.diagnostics.join(" "), /not responding/iu);
    assert.equal(runner.invocations.length, 1);
  });

  it("rejects a Linux-container daemon that is not the WSL2 Docker Desktop backend", async () => {
    const runner = new ProbeRunner((invocation) => {
      if (invocation.command === "docker") {
        return result({
          stdout: JSON.stringify({
            OperatingSystem: "Ubuntu 24.04",
            OSType: "linux",
            Name: "remote-engine"
          })
        });
      }
      return result({ exitCode: 1 });
    });
    const readiness = await probeDockerWsl2Readiness(runner, "docker", "win32");
    assert.equal(readiness.ready, false);
    assert.equal(readiness.dockerDesktop, false);
    assert.equal(readiness.wsl2, false);
  });
});

class ProbeRunner implements ProcessRunner {
  readonly invocations: ProcessInvocation[] = [];

  constructor(
    private readonly respond: (invocation: ProcessInvocation) => ProcessResult
  ) {}

  async run(invocation: ProcessInvocation): Promise<ProcessResult> {
    this.invocations.push(invocation);
    return this.respond(invocation);
  }
}

function result(overrides: Partial<ProcessResult> = {}): ProcessResult {
  return {
    exitCode: 0,
    stdout: "",
    stderr: "",
    stdoutBytes: 0,
    stderrBytes: 0,
    durationMs: 1,
    terminationReason: "completed",
    ...overrides
  };
}

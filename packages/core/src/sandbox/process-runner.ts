import { spawn } from "node:child_process";
import type {
  ProcessInvocation,
  ProcessResult,
  ProcessRunner,
  ProcessTerminationReason
} from "./types.js";

export class NodeProcessRunner implements ProcessRunner {
  async run(invocation: ProcessInvocation): Promise<ProcessResult> {
    const startedAt = Date.now();
    if (invocation.signal?.aborted) {
      return emptyResult("aborted", startedAt);
    }

    return await new Promise<ProcessResult>((resolve) => {
      const child = spawn(invocation.command, [...invocation.args], {
        cwd: invocation.cwd,
        env: invocation.env,
        shell: false,
        windowsHide: true,
        stdio: ["ignore", "pipe", "pipe"]
      });

      const stdout: Buffer[] = [];
      const stderr: Buffer[] = [];
      let stdoutBytes = 0;
      let stderrBytes = 0;
      let reason: ProcessTerminationReason = "completed";
      let settled = false;

      const terminate = (nextReason: ProcessTerminationReason): void => {
        if (reason !== "completed") return;
        reason = nextReason;
        child.kill("SIGKILL");
      };
      const timeout = setTimeout(
        () => terminate("timeout"),
        Math.max(1, invocation.timeoutMs)
      );
      timeout.unref();

      const onAbort = (): void => terminate("aborted");
      invocation.signal?.addEventListener("abort", onAbort, { once: true });
      if (invocation.signal?.aborted) onAbort();

      child.stdout?.on("data", (raw: Buffer | string) => {
        const chunk = Buffer.isBuffer(raw) ? raw : Buffer.from(raw);
        const remaining = invocation.maxStdoutBytes - stdoutBytes;
        if (remaining > 0) stdout.push(chunk.subarray(0, remaining));
        stdoutBytes += chunk.length;
        if (stdoutBytes > invocation.maxStdoutBytes) terminate("output_limit");
      });
      child.stderr?.on("data", (raw: Buffer | string) => {
        const chunk = Buffer.isBuffer(raw) ? raw : Buffer.from(raw);
        const remaining = invocation.maxStderrBytes - stderrBytes;
        if (remaining > 0) stderr.push(chunk.subarray(0, remaining));
        stderrBytes += chunk.length;
        if (stderrBytes > invocation.maxStderrBytes) terminate("output_limit");
      });

      const finish = (exitCode: number | null): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timeout);
        invocation.signal?.removeEventListener("abort", onAbort);
        resolve({
          exitCode,
          stdout: Buffer.concat(stdout).toString("utf8"),
          stderr: Buffer.concat(stderr).toString("utf8"),
          stdoutBytes,
          stderrBytes,
          durationMs: Date.now() - startedAt,
          terminationReason: reason
        });
      };

      child.once("error", (error) => {
        reason = "spawn_error";
        stderr.push(Buffer.from(error.message));
        stderrBytes += Buffer.byteLength(error.message);
        finish(null);
      });
      child.once("close", (code) => finish(code));
    });
  }
}

function emptyResult(
  terminationReason: ProcessTerminationReason,
  startedAt: number
): ProcessResult {
  return {
    exitCode: null,
    stdout: "",
    stderr: "",
    stdoutBytes: 0,
    stderrBytes: 0,
    durationMs: Date.now() - startedAt,
    terminationReason
  };
}

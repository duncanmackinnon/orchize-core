import type { DockerReadiness, ProcessResult, ProcessRunner } from "./types.js";

const PROBE_LIMIT_BYTES = 256 * 1024;

export async function probeDockerWsl2Readiness(
  processRunner: ProcessRunner,
  dockerExecutable = "docker",
  platform: NodeJS.Platform = process.platform
): Promise<DockerReadiness> {
  const diagnostics: string[] = [];
  const info = await processRunner.run({
    command: dockerExecutable,
    args: ["info", "--format", "{{json .}}"],
    timeoutMs: 10_000,
    maxStdoutBytes: PROBE_LIMIT_BYTES,
    maxStderrBytes: PROBE_LIMIT_BYTES
  });

  if (!succeeded(info)) {
    diagnostics.push(
      "Docker Desktop is not responding. Start Docker Desktop and wait for its engine to become ready."
    );
    return {
      ready: false,
      dockerDesktop: false,
      linuxEngine: false,
      wsl2: false,
      diagnostics
    };
  }

  let parsed: Record<string, unknown>;
  try {
    parsed = JSON.parse(info.stdout.trim()) as Record<string, unknown>;
  } catch {
    diagnostics.push("Docker returned an unreadable engine description.");
    return {
      ready: false,
      dockerDesktop: false,
      linuxEngine: false,
      wsl2: false,
      diagnostics
    };
  }

  const operatingSystem = stringField(parsed, "OperatingSystem");
  const engineName = stringField(parsed, "Name");
  const linuxEngine = stringField(parsed, "OSType").toLowerCase() === "linux";
  const dockerDesktop =
    /docker desktop/iu.test(operatingSystem) || /docker-desktop/iu.test(engineName);
  const serverVersion = stringField(parsed, "ServerVersion") || undefined;

  if (!linuxEngine) diagnostics.push("Docker Desktop must be using its Linux container engine.");
  if (!dockerDesktop) diagnostics.push("The active Docker engine is not Docker Desktop.");

  let wsl2 = false;
  if (platform === "win32") {
    const [status, distributions] = await Promise.all([
      runWslProbe(processRunner, ["--status"]),
      runWslProbe(processRunner, ["--list", "--verbose"])
    ]);
    const statusText = stripNuls(`${status.stdout}\n${status.stderr}`);
    const listText = stripNuls(`${distributions.stdout}\n${distributions.stderr}`);
    wsl2 =
      (succeeded(status) && /default\s+version\s*:\s*2/iu.test(statusText)) ||
      (succeeded(distributions) && /docker-desktop[^\r\n]*\s2\s*$/imu.test(listText));
    if (!wsl2) {
      diagnostics.push(
        "Docker Desktop's WSL2 backend was not detected. Enable the WSL2 engine before running generated code."
      );
    }
  } else {
    diagnostics.push("The portable alpha's sealed runner requires Windows 11 with WSL2.");
  }

  const ready = dockerDesktop && linuxEngine && wsl2;
  if (ready) diagnostics.push("Docker Desktop's WSL2 Linux engine is ready.");
  return { ready, dockerDesktop, linuxEngine, wsl2, serverVersion, diagnostics };
}

async function runWslProbe(
  processRunner: ProcessRunner,
  args: readonly string[]
): Promise<ProcessResult> {
  return await processRunner.run({
    command: "wsl.exe",
    args,
    timeoutMs: 10_000,
    maxStdoutBytes: PROBE_LIMIT_BYTES,
    maxStderrBytes: PROBE_LIMIT_BYTES
  });
}

function succeeded(result: ProcessResult): boolean {
  return result.exitCode === 0 && result.terminationReason === "completed";
}

function stringField(object: Record<string, unknown>, key: string): string {
  const value = object[key];
  return typeof value === "string" ? value : "";
}

function stripNuls(value: string): string {
  return value.replaceAll("\0", "");
}

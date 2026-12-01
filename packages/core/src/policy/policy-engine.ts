import type {
  PolicyContext,
  PolicyDecision,
  PolicyProvider,
  ToolName,
  TrustPreset
} from "@orchize/contracts";
import { createHash, randomUUID } from "node:crypto";
import { createReadStream } from "node:fs";
import { lstat, readFile, readdir, realpath, stat } from "node:fs/promises";
import path from "node:path";
import {
  captureManagedEnvironmentApprovalState,
  type ManagedEnvironmentApprovalState
} from "../execution/managed-environment-state.js";

const TRUST_ORDER: TrustPreset[] = [
  "read_only",
  "supervised",
  "workspace_write",
  "full_access"
];

const HARD_DENY =
  /\b(format|diskpart|shutdown|reboot|bcdedit|cipher\s+\/w|git\s+push\s+--force|rm\s+-rf\s+[~/\\]|drop\s+database)\b/i;
const PACKAGE_INSTALL =
  /\b(npm|pnpm|yarn|bun|pip|uv|cargo|go)\s+(install|add|get)\b/i;
const PUBLISH =
  /\b(git\s+push|npm\s+publish|twine\s+upload|docker\s+push|gh\s+pr\s+create)\b/i;
const NETWORK =
  /\b(curl|wget|invoke-webrequest|irm|ssh|scp|http:\/\/|https:\/\/)\b/i;
const CREDENTIAL =
  /(\.env|credential|secret|token|api[_-]?key|password|keychain|secretstorage)/i;

const HOST_EXECUTION_TOOLS = new Set<ToolName>([
  "execute_process",
  "run_terminal",
  "run_tests",
  "run_build",
  "run_lint",
  "prepare_environment",
  "integrate_environment",
  "discard_environment"
]);
const SEALED_VERIFICATION_TOOLS = new Set<ToolName>([
  "run_tests",
  "run_build",
  "run_lint"
]);
const INTERNAL_BINDING_KEY = "_hostExecutionBinding";
export const INTERNAL_HOST_EXECUTION_POLICY_KEY =
  "_orchizeHostExecutionPolicy";

export type BoundHostCommand =
  | { kind: "process"; executable: string; args: string[] }
  | { kind: "shell"; command: string }
  | { kind: "internal"; operation: string; executable: string; args: string[] }
  | { kind: "unavailable"; reason: string };

export interface HostExecutionBinding {
  version: 1;
  tool: ToolName;
  approvalNonce: string;
  workspaceRealPath: string;
  command: BoundHostCommand;
  resolvedExecutable?: string;
  executableSha256?: string;
  launcherRealPath?: string;
  launcherSha256?: string;
  packageManifest?: {
    path: string;
    sha256: string;
  };
  resolvedPackageScript?: {
    name: string;
    source: string;
    sha256: string;
  };
  scriptFiles: Array<{
    path: string;
    sha256: string;
  }>;
  managedEnvironmentState?: ManagedEnvironmentApprovalState;
  bindingSha256: string;
}

export interface PolicyLayer {
  name: string;
  ceiling?: TrustPreset;
  forceApprovalFor?: string[];
  denyPatterns?: string[];
}

export class LocalPolicyProvider implements PolicyProvider {
  constructor(private readonly layers: PolicyLayer[] = []) {}

  async evaluate(context: PolicyContext): Promise<PolicyDecision> {
    const matchedRules: string[] = [];
    const command =
      typeof context.args.command === "string"
        ? context.args.command
        : `${String(context.args.executable ?? "")} ${
            Array.isArray(context.args.args) ? context.args.args.join(" ") : ""
          }`;
    let hostBinding: HostExecutionBinding | undefined;
    if (HOST_EXECUTION_TOOLS.has(context.tool.name)) {
      const autonomousHostExecution = isAutonomousHostExecution(context.args);
      const sealedVerification =
        autonomousHostExecution &&
        isSealedVerificationRequest(
          context.tool.name,
          context.args,
          context.environmentKind
        );
      const boundedEnvironmentPreparation =
        autonomousHostExecution &&
        isBoundedEnvironmentPreparationRequest(
          context.tool.name,
          context.args,
          context.trustPreset
        );
      const boundedEnvironmentControl =
        autonomousHostExecution &&
        isBoundedManagedEnvironmentControlRequest(
          context.tool.name,
          context.args,
          context.environmentKind,
          context.trustPreset
        );
      if (
        autonomousHostExecution &&
        !sealedVerification &&
        !boundedEnvironmentPreparation &&
        !boundedEnvironmentControl
      ) {
        return {
          allowed: false,
          requiresApproval: false,
          reason:
            "Autonomous and generated programs must use the sealed runner; host execution has no fallback.",
          matchedRules: ["host-execute:sealed-only"],
          effectiveTrust: context.trustPreset
        };
      }
      try {
        hostBinding = await createHostExecutionBinding(
          context.tool.name,
          context.args
        );
        context.args[INTERNAL_BINDING_KEY] = hostBinding;
      } catch (error) {
        return {
          allowed: false,
          requiresApproval: false,
          reason: `Host execution could not be bound safely: ${
            error instanceof Error ? error.message : String(error)
          }`,
          matchedRules: ["host-execute:binding-failed"],
          effectiveTrust: context.trustPreset
        };
      }
      if (sealedVerification && hostBinding.command.kind === "shell") {
        return {
          allowed: false,
          requiresApproval: false,
          reason:
            "The sealed runner accepts executable-plus-argument commands only; unrestricted shell strings have no host fallback.",
          matchedRules: ["sealed-runner:argv-required"],
          effectiveTrust: context.trustPreset
        };
      }
    }
    const serialized = JSON.stringify(context.args);
    const inspectedCommand = `${command}\n${hostBinding?.resolvedPackageScript?.source ?? ""}`;

    if (HARD_DENY.test(inspectedCommand)) {
      return {
        allowed: false,
        requiresApproval: false,
        reason: "The command matches a host-destructive hard-deny rule.",
        matchedRules: ["hard-deny:host-destructive"],
        effectiveTrust: context.trustPreset
      };
    }

    for (const layer of this.layers) {
      for (const pattern of layer.denyPatterns ?? []) {
        if (new RegExp(pattern, "i").test(`${inspectedCommand}\n${serialized}`)) {
          return {
            allowed: false,
            requiresApproval: false,
            reason: `${layer.name} policy denied this action.`,
            matchedRules: [`${layer.name}:deny:${pattern}`],
            effectiveTrust: effectiveTrust(context.trustPreset, this.layers)
          };
        }
      }
    }

    const trust = effectiveTrust(context.trustPreset, this.layers);
    if (rank(trust) < rank(context.tool.minimumTrust)) {
      return {
        allowed: false,
        requiresApproval: false,
        reason: `${context.tool.name} requires ${context.tool.minimumTrust} trust.`,
        matchedRules: ["trust:insufficient"],
        effectiveTrust: trust
      };
    }

    if (
      context.tool.controllerOnlyWrite &&
      context.requestedBy !== "controller"
    ) {
      return {
        allowed: false,
        requiresApproval: false,
        reason: "Only the controller agent may authorize write-producing actions.",
        matchedRules: ["agent-role:controller-only-write"],
        effectiveTrust: trust
      };
    }

    let requiresApproval = context.tool.approvalClass === "always";
    if (context.tool.approvalClass === "policy") {
      if (context.tool.sideEffects.includes("write_workspace")) {
        requiresApproval =
          trust === "supervised" ||
          context.environmentKind === "local_checkout";
        matchedRules.push("write:supervised-or-local");
      }
      if (context.tool.sideEffects.includes("execute")) {
        requiresApproval = trust === "read_only";
      }
    }

    if (PACKAGE_INSTALL.test(inspectedCommand)) {
      requiresApproval = true;
      matchedRules.push("command:package-install");
    }
    if (PUBLISH.test(inspectedCommand)) {
      requiresApproval = true;
      matchedRules.push("command:publish");
    }
    if (NETWORK.test(inspectedCommand)) {
      requiresApproval = true;
      matchedRules.push("command:network");
    }
    if (CREDENTIAL.test(`${inspectedCommand}\n${serialized}`)) {
      requiresApproval = true;
      matchedRules.push("data:credential");
    }
    const automaticallyBoundEnvironmentPreparation =
      hostBinding &&
      isAutomaticallyAuthorizedEnvironmentPreparation(
        context.tool.name,
        context.args,
        hostBinding,
        trust
      );
    const sealedVerification = isSealedVerificationRequest(
      context.tool.name,
      context.args,
      context.environmentKind
    );
    if (
      hostBinding &&
      hostBinding.command.kind !== "unavailable" &&
      !automaticallyBoundEnvironmentPreparation &&
      !sealedVerification
    ) {
      requiresApproval = true;
      matchedRules.push("host-execute:exact-once");
    } else if (automaticallyBoundEnvironmentPreparation) {
      matchedRules.push("host-execute:bound-isolated-prepare");
    } else if (sealedVerification) {
      matchedRules.push("execute:sealed-runner");
    }
    const hasConsequentialSideEffects = context.tool.sideEffects.some(
      (sideEffect) => sideEffect !== "none" && sideEffect !== "read_workspace"
    );
    if (
      hasConsequentialSideEffects &&
      (context.riskLevel === "high" || context.riskLevel === "critical")
    ) {
      requiresApproval = true;
      matchedRules.push(`risk:${context.riskLevel}`);
    }

    for (const layer of this.layers) {
      if (
        (layer.forceApprovalFor ?? []).some((value) =>
          context.tool.sideEffects.includes(value as never)
        )
      ) {
        requiresApproval = true;
        matchedRules.push(`${layer.name}:forced-approval`);
      }
    }

    return {
      allowed: true,
      requiresApproval,
      reason: requiresApproval
        ? "Policy permits the action after explicit approval."
        : "Policy permits the action at the effective trust level.",
      matchedRules,
      effectiveTrust: trust
    };
  }
}

function effectiveTrust(
  requested: TrustPreset,
  layers: PolicyLayer[]
): TrustPreset {
  let result = requested;
  for (const layer of layers) {
    if (layer.ceiling && rank(result) > rank(layer.ceiling)) {
      result = layer.ceiling;
    }
  }
  return result;
}

function rank(trust: TrustPreset): number {
  return TRUST_ORDER.indexOf(trust);
}

export async function createHostExecutionBinding(
  tool: ToolName,
  args: Record<string, unknown>,
  actualCommand?: BoundHostCommand
): Promise<HostExecutionBinding> {
  if (!HOST_EXECUTION_TOOLS.has(tool)) {
    throw new Error(`${tool} is not a host-execution tool.`);
  }
  const existing = readHostExecutionBinding(args);
  const workspace = await canonicalWorkspace(
    typeof args.cwd === "string" ? args.cwd : process.cwd()
  );
  const command = actualCommand ?? (await resolvePolicyHostCommand(tool, args, workspace));
  const executable = commandExecutable(command);
  let resolvedExecutable: string | undefined;
  let executableSha256: string | undefined;
  let launcherRealPath: string | undefined;
  let launcherSha256: string | undefined;
  if (executable) {
    resolvedExecutable = await resolveExecutable(executable, workspace);
    executableSha256 = await hashRegularFile(resolvedExecutable);
    if (
      command.kind === "shell" ||
      (process.platform === "win32" && /\.(?:cmd|bat)$/iu.test(resolvedExecutable))
    ) {
      const launcher =
        process.platform === "win32"
          ? process.env.ComSpec ?? "cmd.exe"
          : "/bin/sh";
      launcherRealPath = await resolveExecutable(launcher, workspace);
      launcherSha256 = await hashRegularFile(launcherRealPath);
    }
  }

  const packageManifest = await packageManifestBinding(workspace);
  const resolvedPackageScript = await packageScriptBinding(
    command,
    packageManifest?.path
  );
  const scriptFiles = await scriptFileBindings(
    command,
    workspace,
    resolvedPackageScript?.source
  );
  const managedEnvironmentState = await captureManagedEnvironmentApprovalState(
    tool,
    args
  );
  const approvalNonce = existing?.approvalNonce ?? randomUUID();
  const unsigned = {
    version: 1 as const,
    tool,
    approvalNonce,
    workspaceRealPath: workspace,
    command,
    resolvedExecutable,
    executableSha256,
    launcherRealPath,
    launcherSha256,
    packageManifest,
    resolvedPackageScript,
    scriptFiles,
    managedEnvironmentState
  };
  return {
    ...unsigned,
    bindingSha256: hashJson(unsigned)
  };
}

export async function assertExactHostExecutionApproval(
  tool: ToolName,
  args: Record<string, unknown>,
  requiresApproval: boolean,
  actualCommand?: BoundHostCommand,
  authorization?: { trustPreset?: TrustPreset }
): Promise<HostExecutionBinding> {
  if (
    isAutonomousHostExecution(args) &&
    !isBoundedEnvironmentPreparationRequest(
      tool,
      args,
      authorization?.trustPreset
    ) &&
    !isBoundedManagedEnvironmentControlRequest(
      tool,
      args,
      String(args.environmentKind ?? ""),
      authorization?.trustPreset
    )
  ) {
    throw new Error(
      "Autonomous and generated programs must use the sealed runner; host execution has no fallback."
    );
  }
  const approved = readHostExecutionBinding(args);
  if (!approved) {
    throw new Error(
      "Host process execution approval was missing its executable and script binding."
    );
  }
  const current = await createHostExecutionBinding(tool, args, actualCommand);
  if (stableJson(approved) !== stableJson(current)) {
    throw new Error(
      "Host execution changed after approval; the executable, command, script, or package manifest no longer matches."
    );
  }
  if (
    !requiresApproval &&
    !isAutomaticallyAuthorizedEnvironmentPreparation(
      tool,
      args,
      current,
      authorization?.trustPreset
    )
  ) {
    throw new Error("Host process execution requires an exact one-time approval.");
  }
  return current;
}

function isSealedVerificationRequest(
  tool: ToolName,
  args: Record<string, unknown>,
  environmentKind: string
): boolean {
  return (
    args[INTERNAL_HOST_EXECUTION_POLICY_KEY] === "sealed_only" &&
    SEALED_VERIFICATION_TOOLS.has(tool) &&
    (environmentKind === "snapshot" || environmentKind === "git_worktree") &&
    String(args.environmentKind ?? "") === environmentKind
  );
}

function isBoundedEnvironmentPreparationRequest(
  tool: ToolName,
  args: Record<string, unknown>,
  trustPreset: TrustPreset | undefined
): boolean {
  const environmentKind = String(args.environmentKind ?? "");
  return (
    tool === "prepare_environment" &&
    (trustPreset === "workspace_write" || trustPreset === "full_access") &&
    (environmentKind === "snapshot" || environmentKind === "git_worktree") &&
    String(args.kind ?? "") === environmentKind
  );
}

function isAutomaticallyAuthorizedEnvironmentPreparation(
  tool: ToolName,
  args: Record<string, unknown>,
  binding: HostExecutionBinding,
  trustPreset: TrustPreset | undefined
): boolean {
  const environmentKind = String(args.environmentKind ?? "");
  return (
    tool === "prepare_environment" &&
    binding.command.kind === "internal" &&
    binding.command.operation === "prepare_environment" &&
    (trustPreset === "workspace_write" || trustPreset === "full_access") &&
    (environmentKind === "snapshot" || environmentKind === "git_worktree") &&
    String(args.kind ?? "") === environmentKind
  );
}

function isBoundedManagedEnvironmentControlRequest(
  tool: ToolName,
  args: Record<string, unknown>,
  environmentKind: string,
  trustPreset: TrustPreset | undefined
): boolean {
  const managedKind = environmentKind === "snapshot" || environmentKind === "git_worktree";
  const hasPaths =
    typeof args.environmentPath === "string" &&
    args.environmentPath.trim().length > 0 &&
    (tool !== "integrate_environment" ||
      (typeof args.targetPath === "string" && args.targetPath.trim().length > 0));
  return (
    args[INTERNAL_HOST_EXECUTION_POLICY_KEY] === "sealed_only" &&
    (tool === "integrate_environment" || tool === "discard_environment") &&
    (trustPreset === "workspace_write" || trustPreset === "full_access") &&
    managedKind &&
    String(args.environmentKind ?? "") === environmentKind &&
    hasPaths
  );
}

export function readHostExecutionBinding(
  args: Record<string, unknown>
): HostExecutionBinding | undefined {
  const candidate = args[INTERNAL_BINDING_KEY];
  if (!candidate || typeof candidate !== "object" || Array.isArray(candidate)) {
    return undefined;
  }
  const binding = candidate as Partial<HostExecutionBinding>;
  return binding.version === 1 && typeof binding.bindingSha256 === "string"
    ? (binding as HostExecutionBinding)
    : undefined;
}

function isAutonomousHostExecution(args: Record<string, unknown>): boolean {
  if (args[INTERNAL_HOST_EXECUTION_POLICY_KEY] === "supervised_local") {
    return false;
  }
  const origin = String(
    args.executionOrigin ?? args.executorKind ?? args.executionClass ?? ""
  ).toLowerCase();
  return (
    typeof args.autonomyMode === "string" ||
    args.autonomous === true ||
    args.generated === true ||
    args.generatedCode === true ||
    args.outcomeId !== undefined ||
    args.workNodeId !== undefined ||
    ["generated", "generated_program", "autonomous", "sealed"].includes(origin)
  );
}

async function resolvePolicyHostCommand(
  tool: ToolName,
  args: Record<string, unknown>,
  workspace: string
): Promise<BoundHostCommand> {
  if (tool === "execute_process") {
    return {
      kind: "process",
      executable: String(args.executable ?? "").trim(),
      args: stringArray(args.args)
    };
  }
  if (tool === "run_terminal") {
    return { kind: "shell", command: String(args.command ?? "") };
  }
  if (tool === "run_tests" || tool === "run_build" || tool === "run_lint") {
    return await resolvePolicyProjectCommand(tool, args, workspace);
  }
  const operationArgs = Object.entries(args)
    .filter(([key]) => key !== INTERNAL_BINDING_KEY && key !== "cwd")
    .sort(([left], [right]) => left.localeCompare(right))
    .map(([key, value]) => `${key}=${stableJson(value)}`);
  return {
    kind: "internal",
    operation: tool,
    executable:
      String(args.environmentKind ?? "") === "git_worktree"
        ? "git"
        : process.execPath,
    args: operationArgs
  };
}

async function resolvePolicyProjectCommand(
  tool: "run_tests" | "run_build" | "run_lint",
  args: Record<string, unknown>,
  workspace: string
): Promise<BoundHostCommand> {
  if (tool === "run_tests") {
    const explicit = await explicitPolicyTestCommand(args, workspace);
    if (explicit) return explicit;
  } else if (typeof args.executable === "string") {
    return {
      kind: "process",
      executable: args.executable,
      args: stringArray(args.args)
    };
  }

  const packageJson = await readPackageJson(workspace);
  if (packageJson) {
    const script =
      tool === "run_tests"
        ? "test"
        : tool === "run_build"
          ? packageJson.scripts.typecheck
            ? "typecheck"
            : "build"
          : "lint";
    if (packageJson.scripts[script]) {
      return {
        kind: "process",
        executable: process.platform === "win32" ? "npm.cmd" : "npm",
        args: script === "test" ? ["test"] : ["run", script]
      };
    }
  }
  if (tool === "run_tests") {
    if (await hasPythonTestEvidence(workspace)) {
      return { kind: "process", executable: "python", args: ["-m", "pytest"] };
    }
    if (await regularFileExists(path.join(workspace, "Cargo.toml"))) {
      return { kind: "process", executable: "cargo", args: ["test"] };
    }
    if (await regularFileExists(path.join(workspace, "go.mod"))) {
      return { kind: "process", executable: "go", args: ["test", "./..."] };
    }
  }
  return {
    kind: "unavailable",
    reason: `No supported ${tool.replace("run_", "")} command was found.`
  };
}

async function explicitPolicyTestCommand(
  argsObject: Record<string, unknown>,
  workspace: string
): Promise<BoundHostCommand | undefined> {
  const rawCommand =
    typeof argsObject.command === "string" ? argsObject.command.trim() : "";
  const rawExecutable =
    typeof argsObject.executable === "string"
      ? argsObject.executable.trim()
      : "";
  const args = stringArray(argsObject.args);
  if ((!rawCommand || rawCommand === "auto") && !rawExecutable) return undefined;

  const packageAlias = parsePackageManagerAlias(rawCommand);
  if (packageAlias) return packageAlias;
  const command = rawCommand.toLowerCase();
  const executable = rawExecutable || rawCommand;
  if (/^(?:pytest|py\.test)$/u.test(command)) {
    return {
      kind: "process",
      executable: isPythonExecutable(rawExecutable) ? rawExecutable : "python",
      args: ["-m", "pytest", ...args]
    };
  }
  if (command === "unittest") {
    return {
      kind: "process",
      executable: isPythonExecutable(rawExecutable) ? rawExecutable : "python",
      args: ["-m", "unittest", ...args]
    };
  }
  if (isPythonExecutable(executable)) {
    if (pythonArgsAreNonInteractive(args)) {
      return { kind: "process", executable, args };
    }
    if (await hasPythonTestEvidence(workspace)) {
      return {
        kind: "process",
        executable,
        args: ["-m", "pytest", ...args]
      };
    }
    return {
      kind: "unavailable",
      reason: "The requested Python command is interactive."
    };
  }
  if (rawCommand && rawCommand !== "auto") {
    if (
      /^[^\s"']+$/u.test(rawCommand) ||
      (args.length > 0 &&
        (path.isAbsolute(rawCommand) || /\.(?:exe|cmd|bat)$/iu.test(rawCommand)))
    ) {
      return { kind: "process", executable: rawCommand, args };
    }
    return { kind: "shell", command: rawCommand };
  }
  return { kind: "process", executable: rawExecutable, args };
}

function parsePackageManagerAlias(command: string): BoundHostCommand | undefined {
  const tokens = command.trim().split(/\s+/u);
  const manager = tokens[0]?.toLowerCase();
  if (!manager || !["npm", "pnpm", "yarn", "bun"].includes(manager)) return undefined;
  if (tokens.some((token) => /[;&|`$<>]/u.test(token))) return undefined;
  if (manager === "npm") {
    if (tokens.length === 2 && tokens[1] === "test") {
      return {
        kind: "process",
        executable: process.platform === "win32" ? "npm.cmd" : "npm",
        args: ["test"]
      };
    }
    if (tokens.length === 3 && tokens[1] === "run" && tokens[2]) {
      return {
        kind: "process",
        executable: process.platform === "win32" ? "npm.cmd" : "npm",
        args: ["run", tokens[2]]
      };
    }
    return undefined;
  }
  if (tokens.length === 2 && tokens[1]) {
    return {
      kind: "process",
      executable: windowsPackageCommand(manager),
      args: [tokens[1]]
    };
  }
  if (tokens.length === 3 && tokens[1] === "run" && tokens[2]) {
    return {
      kind: "process",
      executable: windowsPackageCommand(manager),
      args: ["run", tokens[2]]
    };
  }
  return undefined;
}

function commandExecutable(command: BoundHostCommand): string | undefined {
  if (command.kind === "process" || command.kind === "internal") {
    if (!command.executable.trim()) throw new Error("Executable is empty.");
    return command.executable;
  }
  if (command.kind === "shell") {
    return process.platform === "win32"
      ? process.env.ComSpec ?? "cmd.exe"
      : "/bin/sh";
  }
  return undefined;
}

async function canonicalWorkspace(candidate: string): Promise<string> {
  const canonical = await realpath(path.resolve(candidate));
  const info = await stat(canonical);
  if (!info.isDirectory()) throw new Error("Host execution cwd is not a directory.");
  return canonical;
}

async function resolveExecutable(command: string, cwd: string): Promise<string> {
  const normalized = windowsPackageCommand(command);
  if (path.isAbsolute(normalized) || /[\\/]/u.test(normalized)) {
    const candidate = path.isAbsolute(normalized)
      ? normalized
      : path.resolve(cwd, normalized);
    return await canonicalRegularFile(candidate, "executable");
  }
  const extensions =
    process.platform === "win32" && path.extname(normalized) === ""
      ? (process.env.PATHEXT ?? ".COM;.EXE;.BAT;.CMD")
          .split(";")
          .filter(Boolean)
      : [""];
  for (const directory of (process.env.PATH ?? "").split(path.delimiter)) {
    if (!directory) continue;
    for (const extension of extensions) {
      const candidate = path.join(directory, `${normalized}${extension}`);
      try {
        return await canonicalRegularFile(candidate, "executable");
      } catch {
        // Continue searching PATH.
      }
    }
  }
  throw new Error(`Executable could not be resolved on PATH: ${command}`);
}

async function canonicalRegularFile(candidate: string, label: string): Promise<string> {
  const canonical = await realpath(candidate);
  const info = await lstat(canonical);
  if (!info.isFile() || info.isSymbolicLink()) {
    throw new Error(`${label} is not a regular file: ${candidate}`);
  }
  return canonical;
}

async function hashRegularFile(file: string): Promise<string> {
  return await new Promise<string>((resolve, reject) => {
    const digest = createHash("sha256");
    const stream = createReadStream(file);
    stream.on("data", (chunk) => digest.update(chunk));
    stream.once("error", reject);
    stream.once("end", () => resolve(digest.digest("hex")));
  });
}

async function packageManifestBinding(
  workspace: string
): Promise<{ path: string; sha256: string } | undefined> {
  for (const filename of ["package.json", "pyproject.toml", "Cargo.toml", "go.mod"] as const) {
    const candidate = path.join(workspace, filename);
    let lexical: Awaited<ReturnType<typeof lstat>>;
    try {
      lexical = await lstat(candidate);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") continue;
      throw error;
    }
    if (lexical.isSymbolicLink()) {
      throw new Error(`Package manifest is a symbolic link: ${filename}`);
    }
    const canonical = await canonicalRegularFile(candidate, "package manifest");
    if (!isLexicallyInside(workspace, canonical)) {
      throw new Error(`Package manifest escapes the workspace: ${filename}`);
    }
    return { path: canonical, sha256: await hashRegularFile(canonical) };
  }
  return undefined;
}

async function packageScriptBinding(
  command: BoundHostCommand,
  manifestPath: string | undefined
): Promise<HostExecutionBinding["resolvedPackageScript"]> {
  const processCommand =
    command.kind === "shell" ? parsePackageManagerAlias(command.command) : command;
  if (
    !processCommand ||
    processCommand.kind !== "process" ||
    !manifestPath ||
    path.basename(manifestPath).toLowerCase() !== "package.json"
  ) {
    return undefined;
  }
  const executableName = path
    .basename(processCommand.executable)
    .toLowerCase()
    .replace(/\.(?:cmd|exe)$/u, "");
  if (!["npm", "pnpm", "yarn", "bun"].includes(executableName)) return undefined;
  const name =
    executableName === "npm"
      ? processCommand.args[0] === "test"
        ? "test"
        : processCommand.args[0] === "run"
          ? processCommand.args[1]
          : undefined
      : processCommand.args[0] === "run"
        ? processCommand.args[1]
        : processCommand.args[0];
  if (!name) return undefined;
  const packageJson = JSON.parse(await readFile(manifestPath, "utf8")) as {
    scripts?: Record<string, unknown>;
  };
  const source = packageJson.scripts?.[name];
  if (typeof source !== "string") {
    throw new Error(`The resolved package script does not exist: ${name}`);
  }
  return {
    name,
    source,
    sha256: createHash("sha256").update(source).digest("hex")
  };
}

async function scriptFileBindings(
  command: BoundHostCommand,
  workspace: string,
  packageScript?: string
): Promise<Array<{ path: string; sha256: string }>> {
  const tokens =
    command.kind === "process"
      ? [...command.args]
      : command.kind === "shell"
        ? command.command.split(/\s+/u)
        : [];
  if (packageScript) tokens.push(...packageScript.split(/\s+/u));
  const bindings = new Map<string, string>();
  for (const token of tokens) {
    const clean = token.replace(/^["']|["']$/gu, "");
    if (!/\.(?:js|mjs|cjs|ts|mts|cts|py|pl|sh|ps1)$/iu.test(clean)) continue;
    const candidate = path.resolve(workspace, clean);
    if (!isLexicallyInside(workspace, candidate)) {
      throw new Error(`Script path escapes the approved workspace: ${clean}`);
    }
    try {
      const canonical = await canonicalRegularFile(candidate, "script");
      if (!isLexicallyInside(workspace, canonical)) {
        throw new Error(`Script real path escapes the approved workspace: ${clean}`);
      }
      bindings.set(canonical, await hashRegularFile(canonical));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
  }
  return [...bindings.entries()]
    .sort(([left], [right]) => left.localeCompare(right))
    .map(([scriptPath, sha256]) => ({ path: scriptPath, sha256 }));
}

async function readPackageJson(
  workspace: string
): Promise<{ scripts: Record<string, string> } | undefined> {
  try {
    const lexical = await lstat(path.join(workspace, "package.json"));
    if (lexical.isSymbolicLink()) {
      throw new Error("Package manifest symbolic links are not permitted.");
    }
    const candidate = await canonicalRegularFile(
      path.join(workspace, "package.json"),
      "package manifest"
    );
    if (!isLexicallyInside(workspace, candidate)) {
      throw new Error("Package manifest escapes the workspace.");
    }
    const parsed = JSON.parse(await readFile(candidate, "utf8")) as {
      scripts?: Record<string, unknown>;
    };
    return {
      scripts: Object.fromEntries(
        Object.entries(parsed.scripts ?? {}).filter(
          (entry): entry is [string, string] => typeof entry[1] === "string"
        )
      )
    };
  } catch (error) {
    if (error instanceof SyntaxError) throw error;
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
}

async function hasPythonTestEvidence(workspace: string): Promise<boolean> {
  const pending = [workspace];
  let entriesSeen = 0;
  while (pending.length && entriesSeen < 2_000) {
    const current = pending.pop();
    if (!current) break;
    for (const entry of await readdir(current, { withFileTypes: true })) {
      entriesSeen += 1;
      if (entry.isSymbolicLink()) continue;
      const absolute = path.join(current, entry.name);
      if (entry.isDirectory()) {
        if (![".git", "node_modules", "dist", "build", ".venv", "venv"].includes(entry.name)) {
          pending.push(absolute);
        }
        continue;
      }
      const relative = path.relative(workspace, absolute).replaceAll("\\", "/").toLowerCase();
      if (
        ["pyproject.toml", "pytest.ini", "tox.ini"].includes(relative) ||
        /(?:^|\/)test_[^/]+\.py$/u.test(relative) ||
        /(?:^|\/)[^/]+_test\.py$/u.test(relative)
      ) {
        return true;
      }
    }
  }
  return false;
}

async function regularFileExists(candidate: string): Promise<boolean> {
  try {
    return (await lstat(candidate)).isFile();
  } catch {
    return false;
  }
}

function isLexicallyInside(parent: string, candidate: string): boolean {
  const relative = path.relative(path.resolve(parent), path.resolve(candidate));
  return (
    relative === "" ||
    (relative !== ".." &&
      !relative.startsWith(`..${path.sep}`) &&
      !path.isAbsolute(relative))
  );
}

function stringArray(value: unknown): string[] {
  return Array.isArray(value) ? value.map(String) : [];
}

function isPythonExecutable(value: string): boolean {
  return ["python", "python.exe", "py", "py.exe"].includes(
    path.basename(value || "").toLowerCase()
  );
}

function pythonArgsAreNonInteractive(args: string[]): boolean {
  return (
    args.length > 0 &&
    (args.includes("-m") ||
      args.includes("-c") ||
      args.some((arg) => /\.py$/iu.test(arg)))
  );
}

function windowsPackageCommand(command: string): string {
  if (
    process.platform === "win32" &&
    ["npm", "npx", "pnpm", "yarn", "bun"].includes(command.toLowerCase())
  ) {
    return `${command}.cmd`;
  }
  return command;
}

function hashJson(value: unknown): string {
  return createHash("sha256").update(stableJson(value)).digest("hex");
}

function stableJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stableJson).join(",")}]`;
  if (value && typeof value === "object") {
    return `{${Object.entries(value as Record<string, unknown>)
      .sort(([left], [right]) => left.localeCompare(right))
      .map(([key, item]) => `${JSON.stringify(key)}:${stableJson(item)}`)
      .join(",")}}`;
  }
  return JSON.stringify(value) ?? "null";
}

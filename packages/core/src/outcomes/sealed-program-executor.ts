import { createHash, randomUUID } from "node:crypto";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import type { WorkNode } from "@orchize/contracts";
import type { SealedDockerRunner } from "../sandbox/sealed-runner.js";
import { hashDirectoryTree } from "../sandbox/path-safety.js";
import type { AllowedOutput, SealedRuntime } from "../sandbox/types.js";
import type { ContextTreasury } from "./context-treasury.js";
import type {
  ExecutorEstimate,
  NodeExecutionResult,
  OutcomeNodeExecutionContext,
  OutcomeNodeExecutor
} from "./outcome-service.js";

interface SealedPlan {
  capability: "bounded_data_profile_v1";
  runtime: SealedRuntime;
  programSource: string;
  programArgs?: string[];
  allowedOutputs: AllowedOutput[];
  outputMimeTypes?: Record<string, string>;
}

const VERIFIER_SOURCE = `
import { lstat, access } from "node:fs/promises";
import path from "node:path";
const root = "/orchize/outputs";
const manifest = JSON.parse(process.argv[2] || "[]");
for (const item of manifest) {
  const requested = String(item.path || "").replaceAll("\\\\", "/");
  if (!requested || requested.startsWith("/") || requested.split("/").includes("..")) {
    throw new Error("Invalid allowed output path");
  }
  const target = path.posix.resolve(root, requested);
  if (!target.startsWith(root + "/")) throw new Error("Output escaped managed root");
  await access(target);
  const metadata = await lstat(target);
  if (metadata.isSymbolicLink()) throw new Error("Output links are forbidden");
  if (item.kind === "file" && !metadata.isFile()) throw new Error("Required file missing");
  if (item.kind === "directory" && !metadata.isDirectory()) throw new Error("Required directory missing");
}
console.log(JSON.stringify({ verified: true, outputs: manifest.length }));
`.trimStart();

export class SealedProgramOutcomeExecutor implements OutcomeNodeExecutor {
  readonly kind = "sealed_program" as const;
  readonly id = "sealed-docker-wsl2";

  constructor(
    private readonly runner: SealedDockerRunner,
    private readonly treasury: ContextTreasury,
    private readonly roots: {
      staging: string;
      output: string;
      verifiers: string;
    }
  ) {}

  canExecute({ node }: { node: WorkNode }): boolean {
    return Boolean(sealedPlan(node));
  }

  estimate({ node }: { node: WorkNode }): ExecutorEstimate {
    return {
      executor: this.kind,
      executorId: this.id,
      expectedQuality: 0.9,
      expectedCashUsd: 0,
      expectedHumanMinutes: 0,
      expectedLatencyMs: Math.min(node.budget.maxWallTimeMs, 120_000),
      expectedRisk: 0.05,
      rationale: "The built-in bounded CSV/JSON profiler runs in the pinned no-network Docker/WSL2 runner and is accepted only after immutable scope and hash checks."
    };
  }

  async execute(context: OutcomeNodeExecutionContext): Promise<NodeExecutionResult> {
    const plan = sealedPlan(context.node);
    if (!plan) throw new Error("Sealed program node has no bounded program manifest.");
    const readiness = await this.runner.readiness();
    if (!readiness.ready) {
      throw new Error(
        `Generated code cannot run: ${readiness.diagnostics.join(" ")} Host execution is never used as a fallback.`
      );
    }
    const attemptId = `outcome-${shortId(context.outcome.id)}-${shortId(context.node.id)}-${randomUUID().slice(0, 8)}`;
    const inputDirectory = path.join(this.roots.staging, attemptId);
    const outputDirectory = path.join(this.roots.output, attemptId);
    const verifierDirectory = path.join(this.roots.verifiers, "builtin-outcome-v1");
    await Promise.all([
      mkdir(this.roots.staging, { recursive: true }),
      mkdir(this.roots.output, { recursive: true }),
      mkdir(this.roots.verifiers, { recursive: true })
    ]);
    try {
      await Promise.all([
        mkdir(inputDirectory, { recursive: false }),
        ensureVerifier(verifierDirectory)
      ]);
      const programFile = plan.runtime === "node" ? "program.mjs" : "program.py";
      await writeFile(path.join(inputDirectory, programFile), plan.programSource, {
      encoding: "utf8",
      mode: 0o600,
      flag: "wx"
    });
      const artifactDirectory = path.join(inputDirectory, "artifacts");
      await mkdir(artifactDirectory);
      for (const [index, artifact] of context.inputArtifacts.entries()) {
      if (!artifact.localTreasuryId) continue;
      const stored = await this.treasury.get(artifact.localTreasuryId);
      try {
        await writeFile(
          path.join(artifactDirectory, `${index + 1}-${safeName(artifact.kind)}.bin`),
          stored.content,
          { mode: 0o400, flag: "wx" }
        );
      } finally {
        stored.content.fill(0);
      }
      }
      const verifierTree = await hashDirectoryTree(verifierDirectory);
      const draft = {
      attemptId,
      inputDirectory,
      outputDirectory,
      program: {
        runtime: plan.runtime,
        relativePath: programFile,
        args: plan.programArgs ?? []
      },
      verifier: {
        runtime: "node" as const,
        directory: verifierDirectory,
        relativePath: "verify.mjs",
        treeSha256: verifierTree.sha256,
        args: [JSON.stringify(plan.allowedOutputs)]
      },
      allowedOutputs: plan.allowedOutputs
      };
      const approval = await this.runner.createApprovalBinding(draft);
      const result = await this.runner.execute({ ...draft, approval });
      if (result.status !== "verified") {
      throw new Error(
        `Sealed program was not accepted (${result.status}). ${result.verifier?.stderr || result.program.stderr}`.trim()
      );
      }
      const artifacts = [];
      for (const [index, artifact] of result.artifacts.entries()) {
      const outputPath = path.resolve(outputDirectory, ...artifact.relativePath.split("/"));
      const bytes = await readFile(outputPath);
      const requiredOutput = context.node.outputArtifactRequirements[index];
      artifacts.push({
        kind: requiredOutput?.kind ?? `sealed-output:${artifact.relativePath}`,
        mimeType: requiredOutput?.mimeType ??
          plan.outputMimeTypes?.[artifact.relativePath] ?? "application/octet-stream",
        content: bytes,
        contentHash: artifact.sha256,
        sizeBytes: artifact.bytes,
        provenance: "deterministic" as const,
        preview: {
          kind: "text" as const,
          summary: `${artifact.relativePath} verified in the sealed runner (${artifact.bytes} bytes).`
        }
      });
      }
      return {
      artifacts,
      verifications: context.node.verifierChain.map((verifier) => ({
        verifierId: verifier.id,
        status: verifier.kind === "human_review"
          ? "requires_human"
          : verifier.kind === "sealed_command" || verifier.kind === "file_scope" || verifier.kind === "content_hash"
            ? "passed"
            : "unavailable",
        summary:
          verifier.kind === "human_review"
            ? "The sealed output passed scope and integrity checks and now awaits the declared material human review."
            : verifier.kind === "sealed_command" || verifier.kind === "file_scope" || verifier.kind === "content_hash"
            ? "Pinned read-only verifier and host-side scope/hash checks passed."
            : "This verifier kind was not implemented by the sealed program manifest."
      })),
      cashUsd: 0,
      humanMinutes: 0
      };
    } finally {
      await Promise.all([
        rm(inputDirectory, { recursive: true, force: true }).catch(() => undefined),
        rm(outputDirectory, { recursive: true, force: true }).catch(() => undefined)
      ]);
    }
  }
}

function sealedPlan(node: WorkNode): SealedPlan | undefined {
  const value = node.executorConfig?.sealedProgram;
  if (!value || typeof value !== "object") return undefined;
  const plan = value as Partial<SealedPlan>;
  if (
    plan.capability !== "bounded_data_profile_v1" ||
    (plan.runtime !== "node" && plan.runtime !== "python") ||
    typeof plan.programSource !== "string" ||
    !plan.programSource.trim() ||
    !Array.isArray(plan.allowedOutputs) ||
    plan.allowedOutputs.length === 0
  ) {
    return undefined;
  }
  return plan as SealedPlan;
}

async function ensureVerifier(directory: string): Promise<void> {
  await mkdir(directory, { recursive: true });
  const target = path.join(directory, "verify.mjs");
  try {
    const existing = await readFile(target, "utf8");
    if (existing !== VERIFIER_SOURCE) {
      throw new Error("Builtin sealed verifier content does not match the application version.");
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    try {
      await writeFile(target, VERIFIER_SOURCE, { encoding: "utf8", mode: 0o400, flag: "wx" });
    } catch (writeError) {
      if ((writeError as NodeJS.ErrnoException).code !== "EEXIST") throw writeError;
      const existing = await readFile(target, "utf8");
      if (existing !== VERIFIER_SOURCE) {
        throw new Error("Builtin sealed verifier content does not match the application version.");
      }
    }
  }
}

function shortId(value: string): string {
  return createHash("sha256").update(value).digest("hex").slice(0, 10);
}

function safeName(value: string): string {
  return value.replace(/[^a-z0-9._-]+/gi, "-").slice(0, 50) || "artifact";
}

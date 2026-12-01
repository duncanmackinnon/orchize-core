import { createHash, randomUUID } from "node:crypto";
import { createReadStream } from "node:fs";
import {
  chmod,
  cp,
  lstat,
  mkdir,
  mkdtemp,
  readdir,
  realpath,
  rm
} from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type {
  BenchmarkCase,
  BenchmarkObservation,
  BenchmarkOracle,
  BenchmarkOracleResult,
  BenchmarkSuiteV2,
  FusionPanel
} from "@orchize/contracts";
import type { RouterRuntime, SubmitTaskOptions } from "../runtime/router-runtime.js";
import type { TelemetryStore } from "../telemetry/telemetry-store.js";
import { capabilityRequirementsForTask } from "../capabilities/capability-taxonomy.js";
import type { BenchmarkTarget } from "./benchmark-runner.js";
import {
  evaluateThreeArmPairedComparison,
  type PairedPilotRunObservation,
  type ThreeArmCaseObservation,
  type ThreeArmComparisonReport
} from "../evidence/paired-pilot-gate.js";
import type { BenchmarkEconomicsEstimator } from "./benchmark-economics.js";
import {
  executeSealedBenchmarkCommand,
  sealedBenchmarkRuntimeFor,
  type BenchmarkCommandResult,
  type BenchmarkSealedExecution
} from "./sealed-benchmark-command.js";

const MANIFEST_EXCLUDES = new Set([".git"]);
const VERIFIER_EXCLUDES = new Set([".git"]);
const EXTERNAL_VERIFIER_DIRECTORY = ".orchize-verifier";
const MAX_BENCHMARK_TREE_ENTRIES = 2_000;
const MAX_BENCHMARK_TREE_BYTES = 512 * 1024 * 1024;
export class BenchmarkV2Runner {
  constructor(
    private readonly runtime: RouterRuntime,
    private readonly telemetry: TelemetryStore,
    private readonly panels: FusionPanel[],
    private readonly sealedExecution?: BenchmarkSealedExecution,
    private readonly economics?: BenchmarkEconomicsEstimator
  ) {}

  cancelInterruptedCampaignRuns(campaignIds: Iterable<string>): Promise<number> {
    return this.runtime.cancelInterruptedBenchmarkRuns(campaignIds);
  }

  async run(
    suite: BenchmarkSuiteV2,
    targets: BenchmarkTarget[],
    options: BenchmarkV2RunOptions = {}
  ): Promise<BenchmarkObservation[]> {
    const observations: BenchmarkObservation[] = [];
    if (options.signal?.aborted) return observations;
    const verifierDirectories = await this.preflightSuite(suite);
    for (const target of targets) {
      for (const benchmarkCase of suite.cases) {
        if (options.signal?.aborted) return observations;
        const spentUsd = observations.reduce(
          (sum, observation) => sum + observation.totalCostUsd,
          0
        );
        const remainingBudgetUsd =
          options.maxTotalCostUsd === undefined
            ? undefined
            : Math.max(0, options.maxTotalCostUsd - spentUsd);
        if (remainingBudgetUsd !== undefined && remainingBudgetUsd <= 0) {
          return observations;
        }
        const observation = await this.runCaseForTarget({
          suite,
          benchmarkCase,
          target,
          verifierDirectories,
          remainingBudgetUsd,
          options
        });
        observations.push(observation);
        await options.onObservation?.(observation, observations.length);
      }
    }
    return observations;
  }

  async runThreeArmComparison(
    suite: BenchmarkSuiteV2,
    arms: BenchmarkThreeArmConfig,
    options: BenchmarkV2RunOptions = {}
  ): Promise<BenchmarkThreeArmComparisonResult> {
    const verifierDirectories = await this.preflightSuite(suite);
    const armOrder: Array<{
      id: "baseline_strong" | "baseline_cheap" | "orchize_adaptive";
      target?: BenchmarkTarget;
      label?: string;
      adaptiveRoutingPreferences?: SubmitTaskOptions["adaptiveRoutingPreferences"];
    }> = [
      { id: "baseline_strong", target: arms.baselineStrong },
      { id: "baseline_cheap", target: arms.baselineCheap },
      {
        id: "orchize_adaptive",
        target: undefined,
        label: arms.adaptiveLabel ?? "orchize:adaptive",
        adaptiveRoutingPreferences: arms.adaptiveRoutingPreferences
      }
    ];
    const observationsByArm: Record<
      "baseline_strong" | "baseline_cheap" | "orchize_adaptive",
      BenchmarkObservation[]
    > = {
      baseline_strong: [],
      baseline_cheap: [],
      orchize_adaptive: []
    };
    const totalSpent = (): number =>
      [
        ...observationsByArm.baseline_strong,
        ...observationsByArm.baseline_cheap,
        ...observationsByArm.orchize_adaptive
      ].reduce((sum, item) => sum + item.totalCostUsd, 0);

    for (const benchmarkCase of suite.cases) {
      if (options.signal?.aborted) break;
      for (const arm of armOrder) {
        if (options.signal?.aborted) break;
        const remainingBudgetUsd =
          options.maxTotalCostUsd === undefined
            ? undefined
            : Math.max(0, options.maxTotalCostUsd - totalSpent());
        if (remainingBudgetUsd !== undefined && remainingBudgetUsd <= 0) {
          break;
        }
        const observation = await this.runCaseForTarget({
          suite,
          benchmarkCase,
          target: arm.target,
          adaptiveLabel: arm.label,
          adaptiveRoutingPreferences: arm.adaptiveRoutingPreferences,
          verifierDirectories,
          remainingBudgetUsd,
          options
        });
        observationsByArm[arm.id].push(observation);
        await options.onObservation?.(
          observation,
          observationsByArm.baseline_strong.length +
            observationsByArm.baseline_cheap.length +
            observationsByArm.orchize_adaptive.length
        );
      }
    }

    const pairedCases: ThreeArmCaseObservation[] = suite.cases.flatMap(
      (benchmarkCase, index) => {
        const strong = observationsByArm.baseline_strong[index];
        const cheap = observationsByArm.baseline_cheap[index];
        const adaptive = observationsByArm.orchize_adaptive[index];
        if (!strong || !cheap || !adaptive) return [];
        const matchedConditions = {
          outcomeContractHash: hash(benchmarkCase.allowedScope),
          inputSetHash: hash(benchmarkCase.taskSpec),
          connectorsHash: hash(benchmarkCase.repository),
          permissionsHash: hash("workspace_write:sealed_only"),
          verifierPlanHash: hash(benchmarkCase.oracles)
        };
        const toRun = (
          obs: BenchmarkObservation
        ): Omit<PairedPilotRunObservation, "arm"> => {
          const scopeOk = obs.scopePassed ?? obs.passFail;
          return {
            runId: obs.runId ?? obs.id,
            conditions: matchedConditions,
            accepted: obs.passFail,
            verificationPassed: obs.passFail && scopeOk,
            qualityScore: obs.score,
            cashUsd: obs.economicCostUsd ?? obs.totalCostUsd,
            humanMinutes: 0,
            latencyMs: obs.latencyMs,
            riskScore: 0.1,
            criticalPolicyViolations: scopeOk ? 0 : 1
          };
        };
        return [
          {
            caseId: benchmarkCase.id,
            baselineStrong: toRun(strong),
            baselineCheap: toRun(cheap),
            orchizeAdaptive: toRun(adaptive)
          }
        ];
      }
    );

    const report = evaluateThreeArmPairedComparison(pairedCases);
    return {
      suiteId: suite.id,
      observationsByArm,
      report
    };
  }

  private async runCaseForTarget(input: {
    suite: BenchmarkSuiteV2;
    benchmarkCase: BenchmarkCase;
    target?: BenchmarkTarget;
    adaptiveLabel?: string;
    adaptiveRoutingPreferences?: SubmitTaskOptions["adaptiveRoutingPreferences"];
    verifierDirectories: Map<string, string>;
    remainingBudgetUsd?: number;
    options: BenchmarkV2RunOptions;
  }): Promise<BenchmarkObservation> {
    const {
      suite,
      benchmarkCase,
      target,
      verifierDirectories,
      remainingBudgetUsd,
      options
    } = input;
    const sourceWorkspace = path.resolve(
      benchmarkCase.repository.path ?? process.cwd()
    );
    const prepared = await prepareFixture(sourceWorkspace);
    try {
      const setupResults = await runSetupCommands(
        benchmarkCase,
        prepared.workspace
      );
      const setupPassed = setupResults.every((result) => result.passed);
      const environmentHash = hash({
        repository: benchmarkCase.repository,
        setup: benchmarkCase.setupCommands,
        fixture: await fileManifest(prepared.workspace),
        harness: suite.harnessVersion
      });
      if (!setupPassed) {
        const observation = failedSetupObservation({
          suite,
          benchmarkCase,
          target: target ?? {
            kind: "model",
            id: input.adaptiveLabel ?? "orchize:adaptive"
          },
          panel: target ? this.panelFor(target) : undefined,
          setupResults,
          environmentHash,
          campaignId: options.campaignId
        });
        await this.telemetry.saveBenchmarkObservation(observation);
        return observation;
      }

      const started = performance.now();
      const run = await this.runtime.submitTask(
        benchmarkCase.taskSpec.originalPrompt,
        {
          workspacePath: prepared.workspace,
          trustPreset: "workspace_write",
          environmentKind: "snapshot",
          integrationMode: "none",
          hostExecutionPolicy: "sealed_only",
          runPurpose: "benchmark",
          benchmarkCampaignId: options.campaignId,
          remoteNetworkApproved: true,
          taskSpec: benchmarkCase.taskSpec,
          forcedRoute: target,
          adaptiveRoutingPreferences: input.adaptiveRoutingPreferences,
          budget: {
            maxCostUsd: Math.max(
              0.001,
              Math.min(
                options.perRunMaxCostUsd ?? Number.POSITIVE_INFINITY,
                remainingBudgetUsd ?? Number.POSITIVE_INFINITY
              )
            ),
            maxWallTimeMs: benchmarkCase.timeoutMs
          }
        }
      );
      let harnessError: string | undefined;
      try {
        await waitForTerminal(
          run,
          benchmarkCase.timeoutMs,
          options.signal
        );
      } catch (error) {
        harnessError = error instanceof Error ? error.message : String(error);
        await this.runtime.controlTask(run.id, "cancel").catch(() => undefined);
      }

      const details = this.runtime.getRunDetails(run.id);
      const resultWorkspace = path.resolve(
        details.run.environmentPath ??
          details.run.workspacePath ??
          prepared.workspace
      );
      const changedFiles = await changedFilesBetween(
        prepared.workspace,
        resultWorkspace
      );
      const scopePassed = changedFiles.every((file) =>
        benchmarkCase.allowedScope.some((scope) => matchesScope(file, scope))
      );
      const oracleResults = await evaluateBenchmarkOracles(
        benchmarkCase.oracles,
        resultWorkspace,
        changedFiles,
        {
          allowedScope: benchmarkCase.allowedScope,
          baselineWorkspace: prepared.workspace,
          externalVerifierDirectory: verifierDirectories.get(sourceWorkspace),
          sealedExecution: this.sealedExecution
        }
      );
      const completed = details.run.status === "completed";
      const oraclesPassed =
        oracleResults.length > 0 &&
        oracleResults.every((result) => result.supported && result.passed);
      const oracleScore = weightedOracleScore(oracleResults);
      const score = completed && scopePassed ? oracleScore : 0;
      const panel = target ? this.panelFor(target) : undefined;
      const latencyMs = Math.round(performance.now() - started);
      const economics =
        this.economics?.estimate({
          runId: run.id,
          latencyMs,
          incrementalCostUsd: details.run.costUsd
        }) ?? fallbackBenchmarkEconomics(details.run.costUsd);
      const failedOracles = oracleResults.filter((result) => !result.passed);
      const evidenceExclusionReason = benchmarkEvidenceExclusionReason(
        harnessError,
        oracleResults
      );
      const notes = [
        harnessError,
        details.run.error,
        scopePassed
          ? undefined
          : `Changed files outside allowed scope: ${changedFiles.join(", ") || "unknown"}`,
        failedOracles.length
          ? `Failed or unsupported oracles: ${failedOracles
              .map((result) => result.kind)
              .join(", ")}`
          : undefined
      ]
        .filter(Boolean)
        .join(" | ");
      const routedModelsLabel = details.run.routePlan?.models
        .map((model) => `${model.provider}:${model.id}`)
        .join("+");
      const observation: BenchmarkObservation = {
        id: randomUUID(),
        campaignId: options.campaignId,
        suiteId: suite.id,
        caseId: benchmarkCase.id,
        runId: run.id,
        taskType: benchmarkCase.taskSpec.taskType,
        capabilityDomains: benchmarkCapabilityDomains(benchmarkCase),
        modelOrPanel:
          panel?.id ??
          target?.id ??
          routedModelsLabel ??
          input.adaptiveLabel ??
          "orchize:adaptive",
        strategy:
          target?.kind === "panel"
            ? "fusion_panel"
            : details.run.routePlan?.strategy ?? "single_model",
        contextStrategies: details.run.contextPlan?.strategies ?? [],
        contextEstimatedTokensSaved:
          details.run.contextOptimization?.estimatedTokensSaved,
        contextMessagesChanged:
          details.run.contextOptimization?.messagesChanged,
        contextRetrievalTickets:
          details.run.contextOptimization?.retrievalTickets,
        toolSchemasSelected: details.run.toolSelection?.selectedCount,
        toolSchemaCharactersSaved:
          details.run.toolSelection?.schemaCharactersSaved,
        providerSequence:
          details.run.routePlan?.models.map((model) => model.provider) ?? [],
        agentRoles: details.run.activeRoles,
        inputTokens: details.run.inputTokens,
        outputTokens: details.run.outputTokens,
        ...economics,
        totalCostUsd: details.run.costUsd,
        latencyMs,
        turns: details.run.turns,
        toolCalls: details.run.toolCalls,
        approvals: this.telemetry
          .listApprovals(run.id)
          .filter((approval) => approval.status === "approved").length,
        retries: details.run.retryCount,
        passFail: completed && scopePassed && oraclesPassed,
        score,
        evidenceEligible: !evidenceExclusionReason,
        evidenceExclusionReason,
        verificationFailures:
          details.events.filter(
            (event) =>
              event.type === "verification.completed" &&
              event.payload.passed === false
          ).length + failedOracles.length,
        environmentHash,
        promptHash: hash(benchmarkCase.taskSpec),
        modelHash: hash({
          target: target ?? { kind: "adaptive", label: input.adaptiveLabel },
          models: details.run.routePlan?.models
        }),
        harnessVersion: suite.harnessVersion,
        setupPassed,
        scopePassed,
        changedFiles,
        setupResults,
        oracleResults,
        notes: notes || undefined,
        timestamp: new Date().toISOString()
      };
      await this.telemetry.saveBenchmarkObservation(observation);
      return observation;
    } finally {
      await prepared.cleanup();
    }
  }

  private panelFor(target: BenchmarkTarget): FusionPanel | undefined {
    return target.kind === "panel"
      ? this.panels.find((candidate) => candidate.id === target.id)
      : undefined;
  }

  private async preflightSuite(suite: BenchmarkSuiteV2): Promise<Map<string, string>> {
    const commandOracles = suite.cases.flatMap((benchmarkCase) =>
      benchmarkCase.oracles.filter(
        (oracle) => oracle.kind === "command" || oracle.kind === "static_analysis"
      )
    );
    const declaredExecutables = suite.runtimeRequirements?.executables ?? [];
    for (const executable of declaredExecutables) {
      try {
        sealedBenchmarkRuntimeFor(executable);
      } catch {
        throw new Error(
          `Benchmark suite ${suite.id} requires unsupported executable ${executable}; the pinned alpha verifier supports only Node and Python.`
        );
      }
    }
    if (suite.cases.some((benchmarkCase) =>
      benchmarkCase.oracles.some((oracle) => oracle.kind === "judge")
    )) {
      throw new Error(
        `Benchmark suite ${suite.id} requires a judge oracle that is unavailable in the deterministic alpha harness.`
      );
    }
    for (const oracle of commandOracles) {
      if (!oracle.command?.executable) {
        throw new Error(
          `Benchmark suite ${suite.id} contains a command oracle without an executable.`
        );
      }
      sealedBenchmarkRuntimeFor(oracle.command.executable);
    }
    if (commandOracles.length > 0) {
      if (!this.sealedExecution) {
        throw new Error(
          `Benchmark suite ${suite.id} requires sealed Docker verification before any provider run can start.`
        );
      }
      const readiness = await this.sealedExecution.runner.readiness();
      if (!readiness.ready) {
        throw new Error(
          `Benchmark suite ${suite.id} requires Docker Desktop's WSL2 Linux engine before provider spend: ${readiness.diagnostics.join(" ")}`.trim()
        );
      }
      await this.sealedExecution.runner.verifyPinnedImageAvailable();
    }

    const verifierDirectories = new Map<string, string>();
    for (const benchmarkCase of suite.cases) {
      if (benchmarkCase.repository.kind !== "fixture") {
        throw new Error(
          "Git checkout benchmarks require the future remote sandbox fetcher; local v2 currently accepts pre-provisioned fixtures."
        );
      }
      const sourceWorkspace = path.resolve(
        benchmarkCase.repository.path ?? process.cwd()
      );
      const referencesExternalVerifier = benchmarkCase.oracles.some((oracle) =>
        oracle.command?.args.some((argument) => isExternalVerifierPath(argument))
      );
      for (const oracle of benchmarkCase.oracles) {
        const writableScript = oracle.command?.args.find(
          (argument) =>
            !argument.startsWith("-") &&
            /\.(?:[cm]?js|py)$/iu.test(argument) &&
            !isExternalVerifierPath(argument)
        );
        if (writableScript) {
          throw new Error(
            `Benchmark case ${benchmarkCase.id} points verifier code at writable fixture path ${writableScript}; move it into the external verifier bundle.`
          );
        }
      }
      if (!referencesExternalVerifier) continue;
      const verifierDirectory = await externalVerifierDirectoryForFixture(
        sourceWorkspace
      );
      for (const oracle of benchmarkCase.oracles) {
        for (const argument of oracle.command?.args ?? []) {
          if (!isExternalVerifierPath(argument)) continue;
          await safeFixturePath(
            verifierDirectory,
            argument.slice(`${EXTERNAL_VERIFIER_DIRECTORY}/`.length)
          );
        }
      }
      verifierDirectories.set(sourceWorkspace, verifierDirectory);
    }
    return verifierDirectories;
  }
}

export interface BenchmarkThreeArmConfig {
  baselineStrong: BenchmarkTarget;
  baselineCheap: BenchmarkTarget;
  adaptiveLabel?: string;
  adaptiveRoutingPreferences?: SubmitTaskOptions["adaptiveRoutingPreferences"];
}

export interface BenchmarkThreeArmComparisonResult {
  suiteId: string;
  observationsByArm: Record<
    "baseline_strong" | "baseline_cheap" | "orchize_adaptive",
    BenchmarkObservation[]
  >;
  report: ThreeArmComparisonReport;
}

export interface BenchmarkV2RunOptions {
  campaignId?: string;
  maxTotalCostUsd?: number;
  perRunMaxCostUsd?: number;
  signal?: AbortSignal;
  onObservation?: (
    observation: BenchmarkObservation,
    completedRuns: number
  ) => void | Promise<void>;
}

export interface BenchmarkOracleEvaluationOptions {
  /** Source fixture retained outside the model-writable result workspace. */
  baselineWorkspace?: string;
  /** The case's predeclared mutation envelope. */
  allowedScope?: string[];
  /** Harness-owned verifier files never copied into the model-writable fixture. */
  externalVerifierDirectory?: string;
  /** Production command oracles execute only through this sealed boundary. */
  sealedExecution?: BenchmarkSealedExecution;
  /** Unit-test seam only; production callers must never provide a host runner. */
  testOnlyCommandRunner?: (input: {
    executable: string;
    args: string[];
    cwd: string;
    timeoutMs: number;
  }) => Promise<BenchmarkCommandResult>;
}

export async function evaluateBenchmarkOracles(
  oracles: BenchmarkOracle[],
  workspace: string,
  changedFiles: string[] = [],
  options: BenchmarkOracleEvaluationOptions = {}
): Promise<BenchmarkOracleResult[]> {
  const allowedScope =
    options.allowedScope ??
    [...new Set(oracles.flatMap((oracle) => oracle.allowedFiles ?? []))];
  const scopeViolations = changedFiles.filter(
    (file) =>
      isExternalVerifierPath(file) ||
      (allowedScope.length > 0 &&
        !allowedScope.some((scope) => matchesScope(file, scope)))
  );
  const prepared = await prepareVerifierWorkspace(
    options.baselineWorkspace ?? workspace,
    workspace,
    changedFiles,
    allowedScope,
    options.externalVerifierDirectory
  );
  const results: BenchmarkOracleResult[] = [];
  try {
    for (const oracle of oracles) {
      const started = performance.now();
      if (oracle.kind === "judge") {
        results.push({
          kind: oracle.kind,
          passed: false,
          supported: false,
          score: 0,
          weight: oracle.weight,
          durationMs: Math.round(performance.now() - started),
          output:
            "Judge oracles are not executed by the deterministic local harness yet; this case cannot pass until a configured judge is called and logged."
        });
        continue;
      }
      if (oracle.kind === "files") {
        const missing: string[] = [];
        for (const relative of oracle.requiredFiles ?? []) {
          try {
            const candidate = await safeFixturePath(
              prepared.workspace,
              relative
            );
            const info = await lstat(candidate);
            if (!info.isFile() || info.isSymbolicLink()) missing.push(relative);
          } catch {
            missing.push(relative);
          }
        }
        const outsideAllowed = oracle.allowedFiles?.length
          ? changedFiles.filter(
              (file) =>
                !oracle.allowedFiles!.some((scope) => matchesScope(file, scope))
            )
          : scopeViolations;
        const passed = missing.length === 0 && outsideAllowed.length === 0;
        results.push({
          kind: oracle.kind,
          passed,
          supported: true,
          score: passed ? 1 : 0,
          weight: oracle.weight,
          durationMs: Math.round(performance.now() - started),
          output: passed
            ? `Required files exist; ${changedFiles.length} changed file(s) stayed within the oracle scope.`
            : [
                missing.length ? `Missing files: ${missing.join(", ")}` : "",
                outsideAllowed.length
                  ? `Files outside oracle scope: ${outsideAllowed.join(", ")}`
                  : ""
              ]
                .filter(Boolean)
                .join(" | ")
        });
        continue;
      }
      if (!oracle.command?.executable) {
        results.push({
          kind: oracle.kind,
          passed: false,
          supported: false,
          score: 0,
          weight: oracle.weight,
          durationMs: Math.round(performance.now() - started),
          output: `${oracle.kind} oracle has no executable-plus-arguments command.`
        });
        continue;
      }
      if (scopeViolations.length > 0) {
        results.push({
          kind: oracle.kind,
          passed: false,
          supported: false,
          score: 0,
          weight: oracle.weight,
          durationMs: Math.round(performance.now() - started),
          output: `Verifier launch was blocked before execution because result files escaped the declared scope: ${scopeViolations.join(", ")}`
        });
        continue;
      }
      const protectedBefore = await protectedVerifierHash(
        prepared.workspace,
        allowedScope
      );
      if (protectedBefore !== prepared.protectedHash) {
        results.push({
          kind: oracle.kind,
          passed: false,
          supported: false,
          score: 0,
          weight: oracle.weight,
          durationMs: Math.round(performance.now() - started),
          output:
            "Verifier launch was blocked because the immutable verifier hash changed before execution."
        });
        continue;
      }
      const completeBefore = await fileManifest(
        prepared.workspace,
        () => true,
        VERIFIER_EXCLUDES
      );
      let result: BenchmarkCommandResult;
      let supported = true;
      try {
        if (options.testOnlyCommandRunner) {
          result = await options.testOnlyCommandRunner({
            executable: oracle.command.executable,
            args: oracle.command.args,
            cwd: prepared.workspace,
            timeoutMs: 120_000
          });
        } else if (options.sealedExecution) {
          result = await executeSealedBenchmarkCommand(
            options.sealedExecution,
            prepared.workspace,
            oracle.command,
            oracle.expectedExitCode ?? 0
          );
        } else {
          throw new Error(
            "Sealed Docker verification is unavailable; benchmark commands are never executed on the host."
          );
        }
      } catch (error) {
        supported = false;
        result = {
          exitCode: -1,
          output: error instanceof Error ? error.message : String(error)
        };
      }
      const [completeAfter, protectedAfter] = await Promise.all([
        fileManifest(prepared.workspace, () => true, VERIFIER_EXCLUDES),
        protectedVerifierHash(prepared.workspace, allowedScope)
      ]);
      const verifierWroteFiles = stableManifest(completeBefore) !== stableManifest(completeAfter);
      const verifierChanged = protectedAfter !== prepared.protectedHash;
      const expectedExitCode = oracle.expectedExitCode ?? 0;
      const passed =
        supported &&
        result.exitCode === expectedExitCode &&
        !verifierWroteFiles &&
        !verifierChanged;
      results.push({
        kind: oracle.kind,
        passed,
        supported,
        score: passed ? 1 : 0,
        weight: oracle.weight,
        durationMs: Math.round(performance.now() - started),
        output: trimOutput(
          [
            `exit ${result.exitCode}, expected ${expectedExitCode}`,
            `immutable verifier ${prepared.protectedHash}`,
            verifierWroteFiles || verifierChanged
              ? "Verifier modified its protected isolated evaluation view; result rejected."
              : "",
            result.output
          ]
            .filter(Boolean)
            .join("\n")
        )
      });
    }
  } finally {
    await prepared.cleanup();
  }
  return results;
}

async function prepareVerifierWorkspace(
  baselineWorkspace: string,
  resultWorkspace: string,
  changedFiles: string[],
  allowedScope: string[],
  externalVerifierDirectory?: string
): Promise<{
  workspace: string;
  protectedHash: string;
  cleanup: () => Promise<void>;
}> {
  const [baseline, result] = await Promise.all([
    canonicalDirectory(baselineWorkspace, "benchmark baseline"),
    canonicalDirectory(resultWorkspace, "benchmark result")
  ]);
  const externalVerifier = externalVerifierDirectory
    ? await canonicalDirectory(externalVerifierDirectory, "external benchmark verifier")
    : undefined;
  if (
    externalVerifier &&
    (directoriesOverlap(baseline, externalVerifier) ||
      directoriesOverlap(result, externalVerifier))
  ) {
    throw new Error(
      "External benchmark verifiers must be stored outside both baseline and result workspaces."
    );
  }
  await requireReservedVerifierPathAbsent(baseline);
  // Manifesting before copying rejects links, junctions, sockets, and other
  // entries that could make a verifier view escape its source tree.
  await Promise.all([
    fileManifest(baseline),
    fileManifest(result),
    externalVerifier
      ? fileManifest(externalVerifier, () => true, new Set())
      : Promise.resolve({})
  ]);
  const root = await mkdtemp(path.join(os.tmpdir(), "orchize-verifier-"));
  const verifierWorkspace = path.join(root, "workspace");
  try {
    await cp(baseline, verifierWorkspace, {
      recursive: true,
      filter: (source) => {
        const relative = path.relative(baseline, source);
        return !relative
          .split(path.sep)
          .some((segment) => VERIFIER_EXCLUDES.has(segment));
      }
    });

    for (const relative of changedFiles) {
      if (
        isExternalVerifierPath(relative) ||
        !allowedScope.some((scope) => matchesScope(relative, scope))
      ) {
        continue;
      }
      const source = path.resolve(result, relative);
      const target = path.resolve(verifierWorkspace, relative);
      assertLexicallyContained(
        result,
        source,
        `Result path escapes its workspace: ${relative}`
      );
      assertLexicallyContained(
        verifierWorkspace,
        target,
        `Verifier overlay path escapes its workspace: ${relative}`
      );
      try {
        const sourceInfo = await lstat(source);
        if (sourceInfo.isSymbolicLink() || !sourceInfo.isFile()) {
          throw new Error(`Changed benchmark artifact is not a regular file: ${relative}`);
        }
        const sourceCanonical = await realpath(source);
        assertLexicallyContained(
          result,
          sourceCanonical,
          `Changed benchmark artifact real path escapes its workspace: ${relative}`
        );
        await mkdir(path.dirname(target), { recursive: true });
        await cp(sourceCanonical, target);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
        await rm(target, { force: true });
      }
    }

    if (externalVerifier) {
      await cp(
        externalVerifier,
        path.join(verifierWorkspace, EXTERNAL_VERIFIER_DIRECTORY),
        { recursive: true }
      );
    }

    const [baselineProtectedHash, viewProtectedHash] = await Promise.all([
      protectedVerifierHash(baseline, allowedScope, externalVerifier),
      protectedVerifierHash(verifierWorkspace, allowedScope)
    ]);
    if (baselineProtectedHash !== viewProtectedHash) {
      throw new Error(
        "The external verifier view did not match the immutable baseline hash."
      );
    }
    await makeVerifierViewReadOnly(verifierWorkspace);
    return {
      workspace: verifierWorkspace,
      protectedHash: baselineProtectedHash,
      cleanup: async () => {
        await makeVerifierViewWritable(verifierWorkspace).catch(() => undefined);
        await removeVerifierWorkspace(root);
      }
    };
  } catch (error) {
    await makeVerifierViewWritable(verifierWorkspace).catch(() => undefined);
    await removeVerifierWorkspace(root);
    throw error;
  }
}

async function removeVerifierWorkspace(root: string): Promise<void> {
  // Windows can retain a short-lived directory handle after a noisy verifier is
  // terminated. Bounded retries keep cleanup deterministic without weakening
  // the output-limit boundary or leaving evaluation trees behind.
  await rm(root, {
    recursive: true,
    force: true,
    maxRetries: 8,
    retryDelay: 100
  });
}

async function makeVerifierViewReadOnly(root: string): Promise<void> {
  const pending = [root];
  const directories: string[] = [];
  while (pending.length) {
    const current = pending.pop();
    if (!current) break;
    directories.push(current);
    for (const entry of await readdir(current, { withFileTypes: true })) {
      const absolute = path.join(current, entry.name);
      if (entry.isSymbolicLink()) {
        throw new Error("Verifier views may not contain symbolic links or junctions.");
      }
      if (entry.isDirectory()) pending.push(absolute);
      else if (entry.isFile()) await chmod(absolute, 0o444);
      else throw new Error("Verifier views may contain only files and directories.");
    }
  }
  for (const directory of directories.reverse()) await chmod(directory, 0o555);
}

async function makeVerifierViewWritable(root: string): Promise<void> {
  await chmod(root, 0o700);
  for (const entry of await readdir(root, { withFileTypes: true })) {
    if (entry.isDirectory()) {
      await makeVerifierViewWritable(path.join(root, entry.name));
    }
  }
}

async function protectedVerifierHash(
  workspace: string,
  allowedScope: string[],
  externalVerifierDirectory?: string
): Promise<string> {
  const manifest = await fileManifest(
    workspace,
    (relative) =>
      isExternalVerifierPath(relative) ||
      !allowedScope.some((scope) => matchesScope(relative, scope)),
    VERIFIER_EXCLUDES
  );
  if (externalVerifierDirectory) {
    const externalManifest = await fileManifest(
      externalVerifierDirectory,
      () => true,
      new Set()
    );
    for (const [relative, digest] of Object.entries(externalManifest)) {
      manifest[`${EXTERNAL_VERIFIER_DIRECTORY}/${relative}`] = digest;
    }
  }
  return createHash("sha256").update(stableManifest(manifest)).digest("hex");
}

function stableManifest(manifest: Record<string, string>): string {
  return JSON.stringify(
    Object.fromEntries(
      Object.entries(manifest).sort(([left], [right]) =>
        left.localeCompare(right)
      )
    )
  );
}

async function runSetupCommands(
  benchmarkCase: BenchmarkCase,
  workspace: string
): Promise<BenchmarkOracleResult[]> {
  const results: BenchmarkOracleResult[] = [];
  for (const command of benchmarkCase.setupCommands) {
    const started = performance.now();
    // Package installation and arbitrary setup are intentionally absent from
    // the pinned alpha image. Cases needing setup must ship a new reviewed
    // image/digest instead of executing a host command.
    const result = {
      exitCode: -1,
      output: `Setup command ${command.executable} is unsupported in the sealed portable-alpha harness.`
    };
    results.push({
      kind: "command",
      passed: result.exitCode === 0,
      supported: false,
      score: result.exitCode === 0 ? 1 : 0,
      weight: 0,
      durationMs: Math.round(performance.now() - started),
      output: trimOutput(`setup exit ${result.exitCode}\n${result.output}`)
    });
    if (result.exitCode !== 0) break;
  }
  return results;
}

function failedSetupObservation(input: {
  suite: BenchmarkSuiteV2;
  benchmarkCase: BenchmarkCase;
  target: BenchmarkTarget;
  panel?: FusionPanel;
  setupResults: BenchmarkOracleResult[];
  environmentHash: string;
  campaignId?: string;
}): BenchmarkObservation {
  return {
    id: randomUUID(),
    campaignId: input.campaignId,
    suiteId: input.suite.id,
    caseId: input.benchmarkCase.id,
    taskType: input.benchmarkCase.taskSpec.taskType,
    capabilityDomains: benchmarkCapabilityDomains(input.benchmarkCase),
    modelOrPanel: input.panel?.id ?? input.target.id,
    strategy:
      input.target.kind === "panel" ? "fusion_panel" : "single_model",
    contextStrategies: [],
    providerSequence: [],
    agentRoles: [],
    inputTokens: 0,
    outputTokens: 0,
    totalCostUsd: 0,
    incrementalCostUsd: 0,
    economicCostBasis: "unknown",
    costAssumptions: [
      "Fixture setup failed before model execution; no route economics were measured."
    ],
    latencyMs: input.setupResults.reduce(
      (sum, result) => sum + result.durationMs,
      0
    ),
    turns: 0,
    toolCalls: 0,
    approvals: 0,
    retries: 0,
    passFail: false,
    score: 0,
    verificationFailures: 1,
    evidenceEligible: false,
    evidenceExclusionReason:
      "Fixture setup failed before route execution, so the result cannot be attributed to the model or panel.",
    environmentHash: input.environmentHash,
    promptHash: hash(input.benchmarkCase.taskSpec),
    modelHash: hash(input.target),
    harnessVersion: input.suite.harnessVersion,
    setupPassed: false,
    scopePassed: false,
    changedFiles: [],
    setupResults: input.setupResults,
    oracleResults: [],
    notes: "Fixture setup failed before model execution; no provider cost was incurred.",
    timestamp: new Date().toISOString()
  };
}

function benchmarkEvidenceExclusionReason(
  harnessError: string | undefined,
  oracleResults: BenchmarkOracleResult[]
): string | undefined {
  if (
    harnessError &&
    /paused for human input|campaign cancelled/iu.test(harnessError)
  ) {
    return "Harness control interrupted route execution: " + harnessError;
  }
  const unsupported = oracleResults.filter((result) => !result.supported);
  if (unsupported.length) {
    return (
      "Required verifier infrastructure was unavailable: " +
      unsupported.map((result) => result.kind).join(", ") +
      "."
    );
  }
  return undefined;
}

function fallbackBenchmarkEconomics(
  incrementalCostUsd: number
): Pick<
  BenchmarkObservation,
  | "incrementalCostUsd"
  | "economicCostUsd"
  | "economicCostBasis"
  | "apiEquivalentCostUsd"
  | "costAssumptions"
> {
  return incrementalCostUsd > 0
    ? {
        incrementalCostUsd,
        economicCostUsd: incrementalCostUsd,
        economicCostBasis: "legacy_incremental_spend",
        apiEquivalentCostUsd: incrementalCostUsd,
        costAssumptions: [
          "Incremental provider spend is used because no benchmark economics estimator was configured."
        ]
      }
    : {
        incrementalCostUsd: 0,
        economicCostBasis: "unknown",
        costAssumptions: [
          "Zero incremental spend has no comparable economic basis until local or subscription accounting is configured."
        ]
      };
}

function benchmarkCapabilityDomains(
  benchmarkCase: BenchmarkCase
): BenchmarkObservation["capabilityDomains"] {
  return [
    ...new Set(
      capabilityRequirementsForTask(benchmarkCase.taskSpec).map(
        (requirement) => requirement.domain
      )
    )
  ].sort((left, right) => left.localeCompare(right));
}

async function prepareFixture(source: string): Promise<{
  workspace: string;
  cleanup: () => Promise<void>;
}> {
  const lexicalInfo = await lstat(source);
  if (lexicalInfo.isSymbolicLink()) {
    throw new Error(`Benchmark fixture cannot be a symbolic link: ${source}`);
  }
  const canonicalSource = await realpath(source);
  const sourceInfo = await lstat(canonicalSource);
  if (!sourceInfo.isDirectory()) {
    throw new Error(`Benchmark fixture is not a directory: ${source}`);
  }
  await fileManifest(canonicalSource);
  const root = await mkdtemp(path.join(os.tmpdir(), "orchize-benchmark-"));
  const workspace = path.join(root, "workspace");
  await cp(canonicalSource, workspace, { recursive: true });
  return {
    workspace,
    cleanup: () => rm(root, { recursive: true, force: true })
  };
}

export async function changedFilesBetween(
  baselineRoot: string,
  resultRoot: string
): Promise<string[]> {
  const [baseline, result] = await Promise.all([
    fileManifest(baselineRoot),
    fileManifest(resultRoot)
  ]);
  return [...new Set([...Object.keys(baseline), ...Object.keys(result)])]
    .filter((file) => baseline[file] !== result[file])
    .sort();
}

async function fileManifest(
  root: string,
  include: (relative: string) => boolean = () => true,
  excludedDirectories: ReadonlySet<string> = MANIFEST_EXCLUDES
): Promise<Record<string, string>> {
  const canonicalRoot = await canonicalDirectory(root, "manifest root");
  const manifest: Record<string, string> = {};
  const pending = [canonicalRoot];
  let entriesSeen = 0;
  let bytesSeen = 0;
  while (pending.length) {
    const current = pending.pop()!;
    const entries = await readdir(current, { withFileTypes: true });
    for (const entry of entries) {
      entriesSeen += 1;
      if (entriesSeen > MAX_BENCHMARK_TREE_ENTRIES) {
        throw new Error(
          `Benchmark tree exceeded the ${MAX_BENCHMARK_TREE_ENTRIES}-entry manifest limit.`
        );
      }
      if (entry.isSymbolicLink()) {
        throw new Error(
          `Benchmark trees may not contain symbolic links or junctions: ${path.relative(canonicalRoot, path.join(current, entry.name))}`
        );
      }
      if (entry.isDirectory() && excludedDirectories.has(entry.name)) continue;
      const absolute = path.join(current, entry.name);
      const canonical = await realpath(absolute);
      assertLexicallyContained(
        canonicalRoot,
        canonical,
        `Benchmark tree entry escapes its root: ${absolute}`
      );
      if (entry.isDirectory()) {
        pending.push(canonical);
      } else if (entry.isFile()) {
        const metadata = await lstat(canonical);
        bytesSeen += metadata.size;
        if (bytesSeen > MAX_BENCHMARK_TREE_BYTES) {
          throw new Error(
            `Benchmark tree exceeded the ${MAX_BENCHMARK_TREE_BYTES}-byte manifest limit.`
          );
        }
        const relative = path
          .relative(canonicalRoot, canonical)
          .replaceAll("\\", "/");
        if (include(relative)) {
          manifest[relative] = await hashFileStreaming(canonical);
        }
      } else {
        throw new Error(`Benchmark tree contains a special filesystem entry: ${absolute}`);
      }
    }
  }
  return Object.fromEntries(
    Object.entries(manifest).sort(([left], [right]) => left.localeCompare(right))
  );
}

async function hashFileStreaming(file: string): Promise<string> {
  const digest = createHash("sha256");
  for await (const chunk of createReadStream(file)) {
    digest.update(chunk);
  }
  return digest.digest("hex");
}

async function waitForTerminal(
  run: { status: string; error?: string },
  timeoutMs: number,
  signal?: AbortSignal
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (signal?.aborted) {
      throw new Error("Benchmark campaign cancelled.");
    }
    if (["completed", "failed", "cancelled"].includes(run.status)) return;
    if (
      run.status === "waiting_for_approval" ||
      run.status === "awaiting_spec_confirmation"
    ) {
      throw new Error(
        `Benchmark run paused for human input: ${run.status}. Benchmark fixtures must execute under workspace-write policy without integration.`
      );
    }
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error(`Benchmark run timed out after ${timeoutMs} ms.`);
}

function weightedOracleScore(results: BenchmarkOracleResult[]): number {
  const totalWeight = results.reduce(
    (sum, result) => sum + Math.max(0, result.weight),
    0
  );
  if (totalWeight <= 0) return 0;
  return (
    results.reduce(
      (sum, result) => sum + Math.max(0, result.weight) * result.score,
      0
    ) / totalWeight
  );
}

function matchesScope(file: string, scope: string): boolean {
  if (scope === "**/*" || scope === "*") return true;
  const normalizedFile = file.replaceAll("\\", "/");
  const normalized = scope.replaceAll("\\", "/");
  if (normalized.endsWith("/**")) {
    const prefix = normalized.slice(0, -3).replace(/\/$/u, "");
    return normalizedFile === prefix || normalizedFile.startsWith(`${prefix}/`);
  }
  if (normalized.startsWith("**/")) {
    const suffix = normalized.slice(3).replace(/^\//u, "");
    return normalizedFile === suffix || normalizedFile.endsWith(`/${suffix}`);
  }
  return (
    normalizedFile === normalized || normalizedFile.startsWith(`${normalized}/`)
  );
}

function isExternalVerifierPath(file: string): boolean {
  const normalized = file.replaceAll("\\", "/").toLowerCase();
  return (
    normalized === EXTERNAL_VERIFIER_DIRECTORY ||
    normalized.startsWith(`${EXTERNAL_VERIFIER_DIRECTORY}/`)
  );
}

async function externalVerifierDirectoryForFixture(
  sourceWorkspace: string
): Promise<string> {
  const fixture = await canonicalDirectory(sourceWorkspace, "benchmark fixture");
  const fixturesRoot = path.dirname(fixture);
  if (path.basename(fixturesRoot).toLowerCase() !== "fixtures") {
    throw new Error(
      `Benchmark fixture ${sourceWorkspace} cannot resolve a harness-owned verifier bundle outside its writable workspace.`
    );
  }
  return await canonicalDirectory(
    path.join(path.dirname(fixturesRoot), "verifiers", path.basename(fixture)),
    "external benchmark verifier"
  );
}

async function requireReservedVerifierPathAbsent(workspace: string): Promise<void> {
  const entries = await readdir(workspace, { withFileTypes: true });
  if (
    entries.some(
      (entry) => entry.name.toLowerCase() === EXTERNAL_VERIFIER_DIRECTORY
    )
  ) {
    throw new Error(
      `Benchmark fixtures may not contain the reserved ${EXTERNAL_VERIFIER_DIRECTORY} verifier directory.`
    );
  }
}

function directoriesOverlap(left: string, right: string): boolean {
  return isContainedPath(left, right) || isContainedPath(right, left);
}

function isContainedPath(root: string, candidate: string): boolean {
  const relation = path.relative(path.resolve(root), path.resolve(candidate));
  return (
    relation === "" ||
    (!path.isAbsolute(relation) &&
      relation !== ".." &&
      !relation.startsWith(`..${path.sep}`))
  );
}

async function canonicalDirectory(candidate: string, label: string): Promise<string> {
  const lexical = await lstat(path.resolve(candidate));
  if (lexical.isSymbolicLink()) {
    throw new Error(`${label} cannot be a symbolic link or junction.`);
  }
  const canonical = await realpath(path.resolve(candidate));
  const info = await lstat(canonical);
  if (!info.isDirectory() || info.isSymbolicLink()) {
    throw new Error(`${label} is not a regular directory.`);
  }
  return canonical;
}

function assertLexicallyContained(
  root: string,
  candidate: string,
  message: string
): void {
  const relation = path.relative(path.resolve(root), path.resolve(candidate));
  if (
    relation === ".." ||
    relation.startsWith(`..${path.sep}`) ||
    path.isAbsolute(relation)
  ) {
    throw new Error(message);
  }
}

async function safeFixturePath(root: string, relative: string): Promise<string> {
  const canonicalRoot = await realpath(root);
  const candidate = path.resolve(root, relative);
  assertLexicallyContained(
    root,
    candidate,
    `Benchmark oracle path escapes its fixture: ${relative}`
  );
  const lexical = await lstat(candidate);
  if (lexical.isSymbolicLink()) {
    throw new Error(`Benchmark oracle path is a symbolic link: ${relative}`);
  }
  const canonical = await realpath(candidate);
  assertLexicallyContained(
    canonicalRoot,
    canonical,
    `Benchmark oracle real path escapes its fixture: ${relative}`
  );
  return canonical;
}

function trimOutput(output: string): string {
  return output.trim().slice(-8_000);
}

function hash(value: unknown): string {
  return createHash("sha256")
    .update(JSON.stringify(value))
    .digest("hex");
}

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { spawn } from "node:child_process";
import { cp, mkdir, mkdtemp, readFile, rm, truncate, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import type { BenchmarkOracle, BenchmarkSuiteV2 } from "@orchize/contracts";
import {
  BenchmarkV2Runner,
  changedFilesBetween,
  evaluateBenchmarkOracles as evaluateBenchmarkOraclesSealed,
  type BenchmarkOracleEvaluationOptions
} from "./benchmark-v2-runner.js";

const MAX_TEST_STREAM_BYTES = 1024 * 1024;

async function evaluateBenchmarkOracles(
  oracles: BenchmarkOracle[],
  workspace: string,
  changedFiles: string[] = [],
  options: BenchmarkOracleEvaluationOptions = {}
) {
  return evaluateBenchmarkOraclesSealed(oracles, workspace, changedFiles, {
    ...options,
    testOnlyCommandRunner: runTestCommand
  });
}

describe("BenchmarkV2 functional oracles", () => {
  it("requires both real files and executable verification", async () => {
    const workspace = await mkdtemp(path.join(tmpdir(), "orchize-oracle-"));
    await mkdir(path.join(workspace, "output"), { recursive: true });
    await writeFile(
      path.join(workspace, "output", "result.json"),
      JSON.stringify({ verified: true }),
      "utf8"
    );
    const oracles: BenchmarkOracle[] = [
      {
        kind: "files",
        requiredFiles: ["output/result.json"],
        allowedFiles: ["output/**"],
        weight: 0.25
      },
      {
        kind: "command",
        command: {
          executable: process.execPath,
          args: [
            "-e",
            "const value=require('./output/result.json');process.exit(value.verified?0:1)"
          ]
        },
        expectedExitCode: 0,
        weight: 0.75
      }
    ];

    const results = await evaluateBenchmarkOracles(oracles, workspace, [
      "output/result.json"
    ]);

    assert.equal(results.length, 2);
    assert.ok(results.every((result) => result.supported));
    assert.ok(results.every((result) => result.passed));
  });

  it("fails closed instead of launching a command on the host when Docker is unavailable", async () => {
    const workspace = await mkdtemp(path.join(tmpdir(), "orchize-no-host-oracle-"));
    const marker = path.join(workspace, "host-marker.txt");
    const results = await evaluateBenchmarkOraclesSealed(
      [{
        kind: "command",
        command: {
          executable: process.execPath,
          args: ["-e", `require('node:fs').writeFileSync(${JSON.stringify(marker)},'unsafe')`]
        },
        expectedExitCode: 0,
        weight: 1
      }],
      workspace
    );
    assert.equal(results[0]?.supported, false);
    assert.equal(results[0]?.passed, false);
    assert.match(results[0]?.output ?? "", /never executed on the host/i);
    await assert.rejects(readFile(marker), /ENOENT/);
  });

  it("fails out-of-scope artifacts and does not pretend judges ran", async () => {
    const workspace = await mkdtemp(path.join(tmpdir(), "orchize-oracle-"));
    const results = await evaluateBenchmarkOracles(
      [
        {
          kind: "files",
          requiredFiles: ["output/missing.json"],
          allowedFiles: ["output/**"],
          weight: 1
        },
        {
          kind: "judge",
          rubric: "Grade the artifact.",
          judgeModel: "judge",
          weight: 1
        }
      ],
      workspace,
      ["source/unauthorized.txt"]
    );

    assert.equal(results[0]?.passed, false);
    assert.match(results[0]?.output ?? "", /Missing files/);
    assert.equal(results[1]?.supported, false);
    assert.equal(results[1]?.passed, false);
  });

  it("blocks out-of-scope results before launching any executable verifier", async () => {
    const baseline = await mkdtemp(path.join(tmpdir(), "orchize-oracle-baseline-"));
    const result = await mkdtemp(path.join(tmpdir(), "orchize-oracle-result-"));
    const marker = path.join(
      await mkdtemp(path.join(tmpdir(), "orchize-oracle-marker-")),
      "launched.txt"
    );
    await writeFile(path.join(result, "unauthorized.txt"), "escape", "utf8");
    const results = await evaluateBenchmarkOracles(
      [
        {
          kind: "command",
          command: {
            executable: process.execPath,
            args: [
              "-e",
              `require('node:fs').writeFileSync(${JSON.stringify(marker)},'launched')`
            ]
          },
          expectedExitCode: 0,
          weight: 1
        }
      ],
      result,
      ["unauthorized.txt"],
      { baselineWorkspace: baseline, allowedScope: ["output/**"] }
    );
    assert.equal(results[0]?.passed, false);
    assert.equal(results[0]?.supported, false);
    assert.match(results[0]?.output ?? "", /blocked before execution/i);
    await assert.rejects(readFile(marker), /ENOENT/);
  });

  it("does not let prefix lookalikes satisfy a directory scope glob", async () => {
    const baseline = await mkdtemp(path.join(tmpdir(), "orchize-scope-baseline-"));
    const result = await mkdtemp(path.join(tmpdir(), "orchize-scope-result-"));
    const marker = path.join(
      await mkdtemp(path.join(tmpdir(), "orchize-scope-marker-")),
      "launched.txt"
    );
    await mkdir(path.join(result, "output-escape"));
    await writeFile(path.join(result, "output-escape", "result.txt"), "escape", "utf8");
    const results = await evaluateBenchmarkOracles(
      [{
        kind: "command",
        command: {
          executable: process.execPath,
          args: [
            "-e",
            `require('node:fs').writeFileSync(${JSON.stringify(marker)},'launched')`
          ]
        },
        expectedExitCode: 0,
        weight: 1
      }],
      result,
      ["output-escape/result.txt"],
      { baselineWorkspace: baseline, allowedScope: ["output/**"] }
    );
    assert.equal(results[0]?.passed, false);
    assert.match(results[0]?.output ?? "", /blocked before execution/i);
    await assert.rejects(readFile(marker), /ENOENT/);
  });

  it("inventories changes under node_modules and .altcanvas instead of hiding them", async () => {
    const baseline = await mkdtemp(path.join(tmpdir(), "orchize-manifest-baseline-"));
    const result = await mkdtemp(path.join(tmpdir(), "orchize-manifest-result-"));
    await mkdir(path.join(result, "node_modules", "injected"), { recursive: true });
    await mkdir(path.join(result, ".altcanvas"), { recursive: true });
    await writeFile(path.join(result, "node_modules", "injected", "index.js"), "unsafe", "utf8");
    await writeFile(path.join(result, ".altcanvas", "state.json"), "{}", "utf8");

    assert.deepEqual(await changedFilesBetween(baseline, result), [
      ".altcanvas/state.json",
      "node_modules/injected/index.js"
    ]);
  });

  it("rejects an oversized tree before copying or executing a verifier", async () => {
    const workspace = await mkdtemp(path.join(tmpdir(), "orchize-manifest-limit-"));
    try {
      const oversized = path.join(workspace, "oversized.bin");
      await writeFile(oversized, "", "utf8");
      await truncate(oversized, 512 * 1024 * 1024 + 1);

      await assert.rejects(
        evaluateBenchmarkOracles([], workspace),
        /byte manifest limit/i
      );
    } finally {
      await rm(workspace, { recursive: true, force: true });
    }
  });

  it("stages a harness-owned verifier that is absent from writable task workspaces", async () => {
    const baseline = await mkdtemp(path.join(tmpdir(), "orchize-verifier-baseline-"));
    const result = await mkdtemp(path.join(tmpdir(), "orchize-verifier-result-"));
    const externalVerifier = await mkdtemp(
      path.join(tmpdir(), "orchize-external-verifier-")
    );
    await writeFile(
      path.join(externalVerifier, "verify.mjs"),
      "import { readFileSync } from 'node:fs'; process.exit(readFileSync('output/result.txt','utf8') === 'ok' ? 0 : 1);",
      "utf8"
    );
    await cp(baseline, result, { recursive: true });
    await mkdir(path.join(result, "output"));
    await writeFile(path.join(result, "output", "result.txt"), "ok", "utf8");
    const results = await evaluateBenchmarkOracles(
      [
        {
          kind: "command",
          command: {
            executable: process.execPath,
            args: [".orchize-verifier/verify.mjs"]
          },
          expectedExitCode: 0,
          weight: 1
        }
      ],
      result,
      ["output/result.txt"],
      {
        baselineWorkspace: baseline,
        allowedScope: ["output/**"],
        externalVerifierDirectory: externalVerifier
      }
    );
    assert.equal(results[0]?.passed, true, results[0]?.output);
    assert.match(results[0]?.output ?? "", /immutable verifier [a-f0-9]{64}/i);
    await assert.rejects(readFile(path.join(baseline, ".orchize-verifier", "verify.mjs")));
    await assert.rejects(readFile(path.join(result, ".orchize-verifier", "verify.mjs")));
  });

  it("rejects a result-side attempt to replace the reserved external verifier", async () => {
    const baseline = await mkdtemp(path.join(tmpdir(), "orchize-verifier-baseline-"));
    const result = await mkdtemp(path.join(tmpdir(), "orchize-verifier-result-"));
    const externalVerifier = await mkdtemp(
      path.join(tmpdir(), "orchize-external-verifier-")
    );
    await writeFile(path.join(externalVerifier, "verify.mjs"), "process.exit(0);", "utf8");
    await mkdir(path.join(result, ".orchize-verifier"), { recursive: true });
    await writeFile(
      path.join(result, ".orchize-verifier", "verify.mjs"),
      "process.exit(0);",
      "utf8"
    );
    const results = await evaluateBenchmarkOracles(
      [{
        kind: "command",
        command: { executable: process.execPath, args: [".orchize-verifier/verify.mjs"] },
        expectedExitCode: 0,
        weight: 1
      }],
      result,
      [".orchize-verifier/verify.mjs"],
      {
        baselineWorkspace: baseline,
        allowedScope: ["**/*"],
        externalVerifierDirectory: externalVerifier
      }
    );
    assert.equal(results[0]?.passed, false);
    assert.equal(results[0]?.supported, false);
    assert.match(results[0]?.output ?? "", /blocked before execution/i);
  });

  it("rejects verifiers that mutate their isolated evaluation view", async () => {
    const workspace = await mkdtemp(path.join(tmpdir(), "orchize-writing-verifier-"));
    const results = await evaluateBenchmarkOracles(
      [
        {
          kind: "command",
          command: {
            executable: process.execPath,
            args: [
              "-e",
              "require('node:fs').writeFileSync('verifier-write.txt','unexpected')"
            ]
          },
          expectedExitCode: 0,
          weight: 1
        }
      ],
      workspace
    );
    assert.equal(results[0]?.passed, false);
    assert.match(
      results[0]?.output ?? "",
      /modified its protected isolated|EACCES|EPERM/i
    );
  });

  it("does not expose router credentials to verifier processes", async () => {
    const workspace = await mkdtemp(path.join(tmpdir(), "orchize-clean-env-"));
    const previous = process.env.ORCHIZE_TEST_SECRET;
    process.env.ORCHIZE_TEST_SECRET = "must-not-leak";
    try {
      const results = await evaluateBenchmarkOracles(
        [
          {
            kind: "command",
            command: {
              executable: process.execPath,
              args: [
                "-e",
                "process.exit(process.env.ORCHIZE_TEST_SECRET ? 1 : 0)"
              ]
            },
            expectedExitCode: 0,
            weight: 1
          }
        ],
        workspace
      );
      assert.equal(results[0]?.passed, true, results[0]?.output);
    } finally {
      if (previous === undefined) delete process.env.ORCHIZE_TEST_SECRET;
      else process.env.ORCHIZE_TEST_SECRET = previous;
    }
  });

  it("terminates a verifier that exceeds its output allowance", async () => {
    const workspace = await mkdtemp(path.join(tmpdir(), "orchize-noisy-verifier-"));
    const results = await evaluateBenchmarkOracles(
      [
        {
          kind: "command",
          command: {
            executable: process.execPath,
            args: ["-e", "process.stdout.write('x'.repeat(2 * 1024 * 1024))"]
          },
          expectedExitCode: 0,
          weight: 1
        }
      ],
      workspace
    );
    assert.equal(results[0]?.passed, false);
    assert.match(results[0]?.output ?? "", /output exceeded 1048576 bytes/i);
  });

  it("rejects unsupported suite executables before provider spend", async () => {
    const benchmarkRoot = path.resolve(import.meta.dirname, "../../benchmarks-v2");
    const suite = JSON.parse(
      await readFile(path.join(benchmarkRoot, "perl-repair.json"), "utf8")
    ) as BenchmarkSuiteV2;
    let submissions = 0;
    const runner = new BenchmarkV2Runner(
      { submitTask: async () => { submissions += 1; throw new Error("must not run"); } } as never,
      { saveBenchmarkObservation: async () => undefined } as never,
      []
    );

    await assert.rejects(
      runner.run(suite, [{ kind: "model", id: "mock/benchmark" }]),
      /unsupported executable perl/i
    );
    assert.equal(submissions, 0);
  });

  it("checks sealed-runner readiness before provider spend", async () => {
    const benchmarkRoot = path.resolve(import.meta.dirname, "../../benchmarks-v2");
    const suite = JSON.parse(
      await readFile(path.join(benchmarkRoot, "typescript-fix.json"), "utf8")
    ) as BenchmarkSuiteV2;
    let submissions = 0;
    const runner = new BenchmarkV2Runner(
      { submitTask: async () => { submissions += 1; throw new Error("must not run"); } } as never,
      { saveBenchmarkObservation: async () => undefined } as never,
      [],
      {
        runner: {
          readiness: async () => ({
            ready: false,
            dockerDesktop: false,
            linuxEngine: false,
            wsl2: false,
            diagnostics: ["Docker unavailable"]
          }),
          verifyPinnedImageAvailable: async () => {
            throw new Error("must not inspect an image before readiness passes");
          }
        } as never,
        roots: { staging: "unused", output: "unused", verifiers: "unused" }
      }
    );

    await assert.rejects(
      runner.run(suite, [{ kind: "model", id: "mock/benchmark" }]),
      /before provider spend.*Docker unavailable/i
    );
    assert.equal(submissions, 0);
  });

  it("checks pinned-image availability before provider spend without pulling", async () => {
    const benchmarkRoot = path.resolve(import.meta.dirname, "../../benchmarks-v2");
    const suite = JSON.parse(
      await readFile(path.join(benchmarkRoot, "typescript-fix.json"), "utf8")
    ) as BenchmarkSuiteV2;
    let submissions = 0;
    let imageChecks = 0;
    const runner = new BenchmarkV2Runner(
      { submitTask: async () => { submissions += 1; throw new Error("must not run"); } } as never,
      { saveBenchmarkObservation: async () => undefined } as never,
      [],
      {
        runner: {
          readiness: async () => ({
            ready: true,
            dockerDesktop: true,
            linuxEngine: true,
            wsl2: true,
            diagnostics: []
          }),
          verifyPinnedImageAvailable: async () => {
            imageChecks += 1;
            throw new Error("Pinned runner image is absent");
          }
        } as never,
        roots: { staging: "unused", output: "unused", verifiers: "unused" }
      }
    );

    await assert.rejects(
      runner.run(suite, [{ kind: "model", id: "mock/benchmark" }]),
      /Pinned runner image is absent/i
    );
    assert.equal(imageChecks, 1);
    assert.equal(submissions, 0);
  });

  it("reports deliberately unsupported setup commands as unsupported without provider spend", async () => {
    const benchmarkRoot = path.resolve(import.meta.dirname, "../../benchmarks-v2");
    const sourceSuite = JSON.parse(
      await readFile(path.join(benchmarkRoot, "typescript-fix.json"), "utf8")
    ) as BenchmarkSuiteV2;
    const workspace = await mkdtemp(path.join(tmpdir(), "orchize-setup-preflight-"));
    await mkdir(path.join(workspace, "src"));
    await writeFile(path.join(workspace, "src", "input.js"), "export {};", "utf8");
    const benchmarkCase = structuredClone(sourceSuite.cases[0]!);
    benchmarkCase.repository = { kind: "fixture", path: workspace };
    benchmarkCase.setupCommands = [{ executable: "npm", args: ["install"] }];
    benchmarkCase.oracles = [{
      kind: "files",
      requiredFiles: ["src/input.js"],
      allowedFiles: ["src/**"],
      weight: 1
    }];
    const suite: BenchmarkSuiteV2 = {
      ...sourceSuite,
      runtimeRequirements: undefined,
      cases: [benchmarkCase]
    };
    let submissions = 0;
    const runner = new BenchmarkV2Runner(
      { submitTask: async () => { submissions += 1; throw new Error("must not run"); } } as never,
      { saveBenchmarkObservation: async () => undefined } as never,
      []
    );

    const observations = await runner.run(suite, [
      { kind: "model", id: "mock/benchmark" }
    ]);
    assert.equal(submissions, 0);
    assert.equal(observations.length, 1);
    assert.equal(observations[0]?.setupPassed, false);
    assert.equal(observations[0]?.setupResults?.[0]?.supported, false);
  });

  it("submits calibration runs with durable campaign ownership and a sealed host boundary", async () => {
    const benchmarkRoot = path.resolve(import.meta.dirname, "../../benchmarks-v2");
    const sourceSuite = JSON.parse(
      await readFile(path.join(benchmarkRoot, "typescript-fix.json"), "utf8")
    ) as BenchmarkSuiteV2;
    const workspace = await mkdtemp(path.join(tmpdir(), "orchize-owned-benchmark-"));
    await mkdir(path.join(workspace, "src"));
    await writeFile(path.join(workspace, "src", "input.js"), "export {};\n", "utf8");
    const benchmarkCase = structuredClone(sourceSuite.cases[0]!);
    benchmarkCase.repository = { kind: "fixture", path: workspace };
    benchmarkCase.setupCommands = [];
    benchmarkCase.allowedScope = ["src/**"];
    benchmarkCase.oracles = [{
      kind: "files",
      requiredFiles: ["src/input.js"],
      allowedFiles: ["src/**"],
      weight: 1
    }];
    const suite: BenchmarkSuiteV2 = {
      ...sourceSuite,
      runtimeRequirements: undefined,
      cases: [benchmarkCase]
    };
    let submittedOptions: Record<string, unknown> | undefined;
    const completedRun: Record<string, unknown> = {
      id: "owned-benchmark-run",
      status: "completed",
      activeRoles: ["controller"],
      inputTokens: 10,
      outputTokens: 2,
      costUsd: 0,
      turns: 1,
      toolCalls: 0,
      retryCount: 0
    };
    const runner = new BenchmarkV2Runner(
      {
        submitTask: async (_prompt: string, options: Record<string, unknown>) => {
          submittedOptions = options;
          completedRun.workspacePath = options.workspacePath;
          return completedRun;
        },
        getRunDetails: () => ({ run: completedRun, events: [] }),
        controlTask: async () => undefined
      } as never,
      {
        saveBenchmarkObservation: async () => undefined,
        listApprovals: () => []
      } as never,
      []
    );

    const observations = await runner.run(
      suite,
      [{ kind: "model", id: "mock/benchmark" }],
      { campaignId: "campaign-owned" }
    );

    assert.equal(submittedOptions?.runPurpose, "benchmark");
    assert.equal(submittedOptions?.benchmarkCampaignId, "campaign-owned");
    assert.equal(submittedOptions?.hostExecutionPolicy, "sealed_only");
    assert.equal(observations.length, 1);
    assert.equal(observations[0]?.campaignId, "campaign-owned");
  });

  it("ships executable professional-work artifact cases", async () => {
    const benchmarkRoot = path.resolve(
      import.meta.dirname,
      "../../benchmarks-v2"
    );
    const suite = JSON.parse(
      await readFile(path.join(benchmarkRoot, "professional-work.json"), "utf8")
    ) as BenchmarkSuiteV2;
    const workspace = await mkdtemp(path.join(tmpdir(), "orchize-professional-"));
    await cp(
      path.join(benchmarkRoot, "fixtures", "professional-work"),
      workspace,
      { recursive: true }
    );
    await mkdir(path.join(workspace, "output"), { recursive: true });
    await writeFile(
      path.join(workspace, "output", "finance-analysis.json"),
      JSON.stringify({
        revenueGrowthPercent: 20,
        currentGrossMarginPercent: 35,
        previousGrossMarginPercent: 40,
        grossMarginChangePercentagePoints: -5,
        recommendation: "Investigate rising COGS and recover gross margin."
      })
    );
    await writeFile(
      path.join(workspace, "output", "sales-summary.json"),
      JSON.stringify({
        totalRevenue: 420,
        totalGrossProfit: 160,
        grossMarginPercent: 38.095238,
        topRegionByRevenue: "South",
        regionRevenue: { North: 200, South: 220 }
      })
    );
    await writeFile(
      path.join(workspace, "output", "initiative-plan.json"),
      JSON.stringify({
        selectedInitiatives: ["Automation", "Compliance"],
        totalCost: 80,
        totalExpectedValue: 155,
        rationale: "This maximizes value within budget and includes required compliance."
      })
    );
    await writeFile(
      path.join(workspace, "output", "research-brief.json"),
      JSON.stringify({
        reportedRevenueMillions: 420,
        customerChurnPercent: 4.2,
        citations: [
          "sources/annual-filing.md",
          "sources/customer-operations.md"
        ],
        sourceAssessment:
          "The anonymous claim is unverified, conflicts with the filing, and was rejected."
      })
    );
    const documentBody = Array.from(
      { length: 22 },
      () =>
        "The filed evidence reports $420 million in revenue while customer operations records 4.2% churn."
    ).join(" ");
    await writeFile(
      path.join(workspace, "output", "executive-brief.md"),
      `# Executive Summary\n\n${documentBody}\n\n## Evidence\n\nThe filing is authoritative.\n\n## Recommendation\n\nPrioritize retention.\n\n## Risks\n\nConflicting evidence may mislead.\n\n## Next Steps\n\nValidate owners and milestones.\n`
    );

    for (const benchmarkCase of suite.cases) {
      const required = benchmarkCase.oracles.flatMap(
        (oracle) => oracle.requiredFiles ?? []
      );
      const results = await evaluateBenchmarkOracles(
        benchmarkCase.oracles,
        workspace,
        required,
        {
          externalVerifierDirectory: path.join(
            benchmarkRoot,
            "verifiers",
            "professional-work"
          )
        }
      );
      assert.ok(
        results.every((result) => result.passed),
        `${benchmarkCase.id}: ${results.map((result) => result.output).join(" | ")}`
      );
    }
  });

  it("ships a diverse six-case repair calibration suite", async () => {
    const benchmarkRoot = path.resolve(
      import.meta.dirname,
      "../../benchmarks-v2"
    );
    const suite = JSON.parse(
      await readFile(path.join(benchmarkRoot, "typescript-fix.json"), "utf8")
    ) as BenchmarkSuiteV2;

    assert.equal(suite.cases.length, 6);
    assert.equal(new Set(suite.cases.map((item) => item.id)).size, 6);
    assert.ok(
      suite.cases.every((item) => item.taskSpec.taskType === "test_repair")
    );
    for (const benchmarkCase of suite.cases) {
      const fixture = path.resolve(
        benchmarkRoot,
        benchmarkCase.repository.path ?? ""
      );
      const results = await evaluateBenchmarkOracles(
        benchmarkCase.oracles,
        fixture,
        [],
        {
          externalVerifierDirectory: path.join(
            benchmarkRoot,
            "verifiers",
            path.basename(fixture)
          )
        }
      );
      assert.ok(
        results.some((result) => !result.passed),
        `${benchmarkCase.id} must begin with a real failing oracle`
      );
    }
  });

  it("ships a realm-specific original Perl repair calibration suite", async () => {
    const benchmarkRoot = path.resolve(
      import.meta.dirname,
      "../../benchmarks-v2"
    );
    const suite = JSON.parse(
      await readFile(path.join(benchmarkRoot, "perl-repair.json"), "utf8")
    ) as BenchmarkSuiteV2;

    assert.equal(suite.cases.length, 6);
    assert.equal(new Set(suite.cases.map((item) => item.id)).size, 6);
    assert.match(suite.description, /original/i);
    for (const benchmarkCase of suite.cases) {
      assert.equal(benchmarkCase.taskSpec.taskType, "test_repair");
      assert.ok(
        benchmarkCase.taskSpec.capabilityRequirements?.some(
          (requirement) =>
            requirement.domain === "programming_language:perl"
        )
      );
      assert.deepEqual(benchmarkCase.allowedScope, ["lib/**"]);
      const fixture = path.resolve(
        benchmarkRoot,
        benchmarkCase.repository.path ?? ""
      );
      const results = await evaluateBenchmarkOracles(
        benchmarkCase.oracles,
        fixture
      );
      assert.ok(
        results.some((result) => !result.passed),
        `${benchmarkCase.id} must begin with a failing executable oracle`
      );
    }
  });
});

describe("BenchmarkV2Runner.runThreeArmComparison (offline $0)", () => {
  it("compares baseline_strong, baseline_cheap, and orchize_adaptive across multi-difficulty cases", async () => {
    const benchmarkRoot = path.resolve(import.meta.dirname, "../../benchmarks-v2");
    const sourceSuite = JSON.parse(
      await readFile(path.join(benchmarkRoot, "typescript-fix.json"), "utf8")
    ) as BenchmarkSuiteV2;
    const workspace = await mkdtemp(path.join(tmpdir(), "orchize-three-arm-"));
    await mkdir(path.join(workspace, "src"));
    await writeFile(path.join(workspace, "src", "seed.ts"), "export const seed = 1;\n", "utf8");

    const caseSpecs = [
      { id: "trivial-case-1", difficulty: "trivial" as const, prompt: "Trivial typo fix" },
      { id: "standard-case-2", difficulty: "standard" as const, prompt: "Standard helper refactor" },
      { id: "standard-case-3", difficulty: "standard" as const, prompt: "Standard API handler" },
      { id: "complex-case-4", difficulty: "complex" as const, prompt: "Complex concurrency state machine" }
    ];
    const cases = caseSpecs.map((spec) => {
      const item = structuredClone(sourceSuite.cases[0]!);
      item.id = spec.id;
      item.repository = { kind: "fixture", path: workspace };
      item.setupCommands = [];
      item.allowedScope = ["src/**"];
      item.oracles = [
        {
          kind: "files",
          requiredFiles: ["src/solution.ts"],
          allowedFiles: ["src/**"],
          weight: 1
        }
      ];
      item.taskSpec = {
        ...item.taskSpec,
        originalPrompt: spec.prompt
      };
      return item;
    });
    const suite: BenchmarkSuiteV2 = {
      ...sourceSuite,
      id: "offline-three-arm-suite",
      runtimeRequirements: undefined,
      cases
    };

    const runs = new Map<string, Record<string, unknown>>();
    let counter = 0;
    const runner = new BenchmarkV2Runner(
      {
        submitTask: async (prompt: string, options: Record<string, unknown>) => {
          counter += 1;
          const runId = `offline-run-${counter}`;
          const forced = options.forcedRoute as { kind: string; id: string } | undefined;
          const prefs = options.adaptiveRoutingPreferences as
            | { routineModelId?: string; reviewModelId?: string }
            | undefined;
          const difficulty =
            prompt.startsWith("Trivial")
              ? "trivial"
              : prompt.startsWith("Standard")
                ? "standard"
                : "complex";
          const selectedModel = forced
            ? forced.id
            : prefs?.routineModelId === "frontier-strong"
              ? "frontier-strong"
              : difficulty === "trivial"
                ? prefs?.routineModelId ?? "eco-cheap"
                : difficulty === "standard"
                  ? "balanced-mid"
                  : prefs?.reviewModelId ?? "frontier-strong";
          const costUsd =
            selectedModel === "frontier-strong"
              ? 0.1
              : selectedModel === "balanced-mid"
                ? 0.04
                : 0.02;
          const succeeds =
            selectedModel === "frontier-strong" ||
            selectedModel === "balanced-mid" ||
            difficulty === "trivial";
          if (succeeds && typeof options.workspacePath === "string") {
            await writeFile(
              path.join(options.workspacePath, "src", "solution.ts"),
              `export const solvedBy = "${selectedModel}";\n`,
              "utf8"
            );
          }
          const run: Record<string, unknown> = {
            id: runId,
            status: "completed",
            workspacePath: options.workspacePath,
            activeRoles: ["controller"],
            inputTokens: 100,
            outputTokens: 50,
            costUsd,
            turns: 1,
            toolCalls: succeeds ? 1 : 0,
            retryCount: 0,
            routePlan: {
              strategy: "single_model",
              models: [{ provider: "mock", id: selectedModel }]
            }
          };
          runs.set(runId, run);
          return run;
        },
        getRunDetails: (runId: string) => ({ run: runs.get(runId)!, events: [] }),
        controlTask: async () => undefined
      } as never,
      {
        saveBenchmarkObservation: async () => undefined,
        listApprovals: () => []
      } as never,
      []
    );

    try {
      const adaptiveWin = await runner.runThreeArmComparison(suite, {
        baselineStrong: { kind: "model", id: "frontier-strong" },
        baselineCheap: { kind: "model", id: "eco-cheap" },
        adaptiveLabel: "orchize:adaptive-router",
        adaptiveRoutingPreferences: {
          routineModelId: "eco-cheap",
          reviewModelId: "frontier-strong"
        }
      });
      assert.equal(adaptiveWin.suiteId, "offline-three-arm-suite");
      assert.equal(adaptiveWin.observationsByArm.baseline_strong.length, 4);
      assert.equal(adaptiveWin.observationsByArm.baseline_cheap.length, 4);
      assert.equal(adaptiveWin.observationsByArm.orchize_adaptive.length, 4);
      assert.equal(adaptiveWin.report.demonstratedAdvantage, true);
      assert.equal(adaptiveWin.report.arms.baseline_strong.acceptedCount, 4);
      assert.equal(adaptiveWin.report.arms.baseline_cheap.acceptedCount, 1);
      assert.equal(adaptiveWin.report.arms.orchize_adaptive.acceptedCount, 4);
      assert.equal(adaptiveWin.report.arms.orchize_adaptive.verifiedWorkPerDollar, 20);

      const nonAdaptiveControl = await runner.runThreeArmComparison(suite, {
        baselineStrong: { kind: "model", id: "frontier-strong" },
        baselineCheap: { kind: "model", id: "eco-cheap" },
        adaptiveRoutingPreferences: {
          routineModelId: "frontier-strong",
          reviewModelId: "frontier-strong"
        }
      });
      assert.equal(nonAdaptiveControl.report.demonstratedAdvantage, false);
      assert.match(nonAdaptiveControl.report.verdictReason, /reducesStrongCash/);
    } finally {
      await rm(workspace, { recursive: true, force: true });
    }
  });
});

async function runTestCommand(input: {
  executable: string;
  args: string[];
  cwd: string;
  timeoutMs: number;
}): Promise<{ output: string; exitCode: number }> {
  const processHome = path.join(path.dirname(input.cwd), ".test-process-home");
  await mkdir(processHome, { recursive: true });
  return await new Promise((resolve, reject) => {
    const normalized =
      process.platform === "win32" &&
      ["npm", "npx", "pnpm", "yarn"].includes(input.executable.toLowerCase())
        ? `${input.executable}.cmd`
        : input.executable;
    const commandScript = process.platform === "win32" && /\.(cmd|bat)$/i.test(normalized);
    const child = spawn(
      commandScript ? process.env.ComSpec ?? "cmd.exe" : normalized,
      commandScript ? ["/d", "/s", "/c", normalized, ...input.args] : input.args,
      {
        cwd: input.cwd,
        shell: false,
        windowsHide: true,
        env: {
          PATH: process.env.PATH,
          PATHEXT: process.env.PATHEXT,
          SystemRoot: process.env.SystemRoot,
          WINDIR: process.env.WINDIR,
          ComSpec: process.env.ComSpec,
          HOME: processHome,
          USERPROFILE: processHome,
          TEMP: processHome,
          TMP: processHome,
          CI: "1",
          NO_COLOR: "1"
        }
      }
    );
    const chunks: Buffer[] = [];
    let bytes = 0;
    let settled = false;
    const finish = (callback: () => void): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      callback();
    };
    const timer = setTimeout(() => {
      finish(() => {
        child.kill("SIGKILL");
        reject(new Error(`${input.executable} timed out after ${input.timeoutMs} ms.`));
      });
    }, input.timeoutMs);
    const capture = (chunk: Buffer | string): void => {
      if (settled) return;
      const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      const remaining = MAX_TEST_STREAM_BYTES - bytes;
      if (remaining > 0) chunks.push(buffer.subarray(0, remaining));
      bytes += buffer.length;
      if (bytes > MAX_TEST_STREAM_BYTES) {
        finish(() => {
          child.kill("SIGKILL");
          reject(new Error(`Verifier output exceeded ${MAX_TEST_STREAM_BYTES} bytes and was terminated.`));
        });
      }
    };
    child.stdout.on("data", capture);
    child.stderr.on("data", capture);
    child.on("error", (error) => finish(() => reject(error)));
    child.on("close", (code) => finish(() => resolve({
      output: Buffer.concat(chunks).toString("utf8"),
      exitCode: code ?? 1
    })));
  });
}

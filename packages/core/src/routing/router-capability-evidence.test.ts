import { describe, it } from "node:test";
import assert from "node:assert/strict";
import type {
  BenchmarkProfile,
  CapabilityBenchmarkObservation,
  CapabilityEvidenceSource,
  ContextPlan,
  ModelDescriptor,
  TaskSpec,
  TaskType
} from "@orchize/contracts";
import { defaultPanels, type RouterConfig } from "../config.js";
import {
  CapabilityEvidenceService,
  type CapabilityEvidenceStore
} from "../capabilities/capability-evidence-service.js";
import { RouterOptimizer } from "./router-optimizer.js";

const config: RouterConfig = {
  host: "127.0.0.1",
  port: 43110,
  mobileToken: "test",
  defaultProvider: "openrouter",
  dataDir: ".test",
  mobileRoot: ".",
  runtimeDir: ".",
  maxTaskBudgetUsd: 1,
  spendLimits: { dailyUsd: 5, monthlyUsd: 100 },
  models: {
    cheap: "vendor/finance-specialist",
    mid: "vendor/code-specialist",
    frontier: "vendor/code-specialist",
    judge: "vendor/code-specialist"
  }
};

describe("RouterOptimizer capability priors", () => {
  it("changes the selected route when neutral benchmark scores are reversed", () => {
    const candidateA = model("candidate/a", 0.5);
    const candidateB = model("candidate/b", 0.5);
    const selectedModel = (scoreA: number, scoreB: number): string | undefined => {
      const optimizer = new RouterOptimizer(
        config,
        defaultPanels(config),
        [candidateA, candidateB],
        capabilityService([
          row(candidateA.id, "software_engineering", scoreA),
          row(candidateA.id, "code_editing", scoreA),
          row(candidateB.id, "software_engineering", scoreB),
          row(candidateB.id, "code_editing", scoreB)
        ])
      );
      return optimizer.createRoutePlan(
        task("Refactor the parser without changing behavior", "code_editing", "medium"),
        context(),
        [],
        {
          executableProviderIds: ["openrouter"],
          effortClass: "medium",
          meaningfulness: "high"
        }
      ).models[0]?.id;
    };

    assert.equal(selectedModel(0.9, 0.6), candidateA.id);
    assert.equal(selectedModel(0.6, 0.9), candidateB.id);
  });

  it("keeps the strongest measured route when incomplete evidence requires human review", () => {
    const measured = model("candidate/measured", 0.4);
    const unmeasured = model("candidate/unmeasured-frontier", 0.05);
    const optimizer = new RouterOptimizer(
      config,
      defaultPanels(config),
      [measured, unmeasured],
      capabilityService([
        row(measured.id, "software_engineering", 0.82),
        row(measured.id, "code_editing", 0.84)
      ])
    );
    const highRiskTask = task(
      "Review and implement a security-sensitive parser change",
      "code_editing",
      "high"
    );
    const plan = optimizer.createRoutePlan(
      highRiskTask,
      context(),
      [],
      {
        executableProviderIds: ["openrouter"],
        effortClass: "large",
        meaningfulness: "critical"
      }
    );

    assert.equal(plan.strategy, "human_review");
    assert.equal(plan.models[0]?.id, measured.id);
    assert.equal(plan.selectionEvidence, "external_benchmark_prior");
    assert.equal(plan.measurement?.status, "partially_measured");
  });

  it("routes an executable benchmark variant with its exact wire settings", () => {
    const base = {
      ...model("openai/gpt-measured", 0.5),
      supportedReasoningEfforts: ["high" as const]
    };
    const variantRows = ["software_engineering", "code_editing"].map(
      (domain) => ({
        ...row(
          "openai/gpt-measured:reasoning-high",
          domain,
          0.9
        ),
        subjectKind: "model_variant" as const
      })
    );
    const optimizer = new RouterOptimizer(
      config,
      defaultPanels(config),
      [base],
      capabilityService(variantRows)
    );

    const plan = optimizer.createRoutePlan(
      task("Repair the parser and verify it", "code_editing", "medium"),
      context(),
      [],
      {
        executableProviderIds: ["openrouter"],
        effortClass: "medium",
        meaningfulness: "high"
      }
    );

    assert.equal(plan.models[0]?.id, "openai/gpt-measured:reasoning-high");
    assert.equal(plan.models[0]?.baseModelId, "openai/gpt-measured");
    assert.deepEqual(plan.models[0]?.executionSettings, {
      reasoningEffort: "high"
    });
  });

  it("selects different models for finance and code from domain evidence", () => {
    const models = [
      model("vendor/finance-specialist", 0.5),
      model("vendor/code-specialist", 0.6)
    ];
    const evidence = capabilityService([
      row(models[0]!.id, "finance", 0.92),
      row(models[0]!.id, "data_analysis", 0.88),
      row(models[0]!.id, "software_engineering", 0.43),
      row(models[0]!.id, "code_editing", 0.4),
      row(models[1]!.id, "finance", 0.48),
      row(models[1]!.id, "data_analysis", 0.52),
      row(models[1]!.id, "software_engineering", 0.9),
      row(models[1]!.id, "code_editing", 0.87)
    ]);
    const optimizer = new RouterOptimizer(
      config,
      defaultPanels(config),
      models,
      evidence
    );

    const finance = optimizer.createRoutePlan(
      task("Analyze this cash-flow statement", "financial_analysis", "low"),
      context(),
      [],
      { executableProviderIds: ["openrouter"] }
    );
    const code = optimizer.createRoutePlan(
      task("Refactor the parser without changing behavior", "code_editing", "medium"),
      context(),
      [],
      { executableProviderIds: ["openrouter"] }
    );

    assert.equal(finance.models[0]?.id, "vendor/finance-specialist");
    assert.equal(code.models[0]?.id, "vendor/code-specialist");
    assert.equal(finance.selectionEvidence, "external_benchmark_prior");
    assert.equal(code.selectionEvidence, "external_benchmark_prior");
    assert.ok((finance.capabilityEvidenceUsed?.length ?? 0) >= 2);
    assert.match(finance.rationale, /third-party capability prior/);
  });

  it("uses measured task economics instead of a one-call token estimate to rank capable routes", () => {
    const apparentlyCheap = model("vendor/apparently-cheap", 0.01);
    const measuredEfficient = model("vendor/measured-efficient", 10);
    const withCost = (
      observation: CapabilityBenchmarkObservation,
      costPerTaskUsd: number
    ): CapabilityBenchmarkObservation => ({
      ...observation,
      evaluationConfig: { costPerTaskUsd }
    });
    const evidence = capabilityService([
      withCost(
        row(apparentlyCheap.id, "software_engineering", 0.84),
        1
      ),
      withCost(row(apparentlyCheap.id, "code_editing", 0.84), 1),
      withCost(
        row(measuredEfficient.id, "software_engineering", 0.84),
        0.05
      ),
      withCost(row(measuredEfficient.id, "code_editing", 0.84), 0.05)
    ]);
    const optimizer = new RouterOptimizer(
      config,
      defaultPanels(config),
      [apparentlyCheap, measuredEfficient],
      evidence
    );

    const plan = optimizer.createRoutePlan(
      task("Repair the repository and verify the tests", "code_editing", "medium"),
      context(),
      [],
      {
        executableProviderIds: ["openrouter"],
        effortClass: "medium",
        meaningfulness: "high"
      }
    );
    const cheapCandidate = plan.candidates.find(
      (candidate) => candidate.id === `openrouter:${apparentlyCheap.id}`
    );
    const efficientCandidate = plan.candidates.find(
      (candidate) => candidate.id === `openrouter:${measuredEfficient.id}`
    );

    assert.ok(cheapCandidate);
    assert.ok(efficientCandidate);
    assert.ok(
      cheapCandidate.expectedCostUsd < efficientCandidate.expectedCostUsd,
      "the raw one-call estimate should make the first model look cheaper"
    );
    assert.ok(
      (cheapCandidate.routingCostBasisUsd ?? 0) >
        (efficientCandidate.routingCostBasisUsd ?? Number.POSITIVE_INFINITY),
      "measured end-to-end task cost should reverse that comparison"
    );
    assert.equal(plan.models[0]?.id, measuredEfficient.id);
    assert.equal(plan.routingCostBasis, "external_benchmark_task");
    assert.match(plan.rationale, /benchmark-reported median/i);
  });

  it("blocks an unmeasured frontier heuristic when a measured sufficient route exists", () => {
    const measured = model("vendor/measured-efficient", 0.2);
    const unmeasured = model("vendor/unmeasured-frontier", 8);
    const measuredConfig: RouterConfig = {
      ...config,
      models: {
        cheap: measured.id,
        mid: unmeasured.id,
        frontier: unmeasured.id,
        judge: unmeasured.id
      }
    };
    const optimizer = new RouterOptimizer(
      measuredConfig,
      defaultPanels(measuredConfig),
      [measured, unmeasured],
      capabilityService([
        row(measured.id, "software_engineering", 0.78),
        row(measured.id, "code_editing", 0.76)
      ])
    );

    const plan = optimizer.createRoutePlan(
      task("Refactor the parser and preserve behavior", "code_editing", "medium"),
      context(),
      [],
      {
        executableProviderIds: ["openrouter"],
        effortClass: "medium",
        meaningfulness: "high"
      }
    );

    assert.equal(plan.models[0]?.id, measured.id);
    assert.equal(plan.measurement?.status, "externally_supported");
    assert.equal(plan.measurement?.automaticEligible, true);
    const frontier = plan.candidates.find(
      (candidate) => candidate.id === `openrouter:${unmeasured.id}`
    );
    assert.ok(frontier);
    assert.equal(frontier.measurement?.status, "unmeasured");
    assert.equal(frontier.measurement?.automaticEligible, false);
    assert.ok(frontier.rejectionReasons.includes("measurement_unproven"));
  });

  it("does not treat a broad model-judge proxy as functional software evidence", () => {
    const candidate = model("vendor/proxy-only", 0.1);
    const proxyRows = [
      row(candidate.id, "software_engineering", 0.98),
      row(candidate.id, "code_editing", 0.98)
    ].map((observation) => ({
      ...observation,
      methodology: {
        maturity: "emerging" as const,
        realmSpecificity: "composite" as const,
        evaluationMethod: "model_judge" as const,
        contaminationControl: "unknown" as const
      }
    }));
    const optimizer = new RouterOptimizer(
      config,
      defaultPanels(config),
      [candidate],
      capabilityService(proxyRows)
    );

    const plan = optimizer.createRoutePlan(
      task("Implement the repository change", "code_editing", "medium"),
      context(),
      [],
      {
        executableProviderIds: ["openrouter"],
        effortClass: "medium",
        meaningfulness: "high"
      }
    );

    const route = plan.candidates.find(
      (item) => item.id === `openrouter:${candidate.id}`
    );
    assert.ok(route);
    assert.equal(route.measurement?.status, "partially_measured");
    assert.equal(route.measurement?.observedDirectCoverage, 0);
    assert.equal(route.measurement?.observedFunctionalCoverage, 0);
    assert.ok(route.rejectionReasons.includes("measurement_unproven"));
    assert.equal(plan.strategy, "human_review");
  });

  it("does not treat computer-science knowledge QA as executable software evidence", () => {
    const candidate = model("vendor/knowledge-only", 0.1);
    const knowledgeRows = [
      row(candidate.id, "software_engineering", 0.98),
      row(candidate.id, "code_editing", 0.98)
    ].map((observation) => ({
      ...observation,
      methodology: {
        maturity: "established" as const,
        realmSpecificity: "direct" as const,
        evaluationMethod: "knowledge_qa" as const,
        contaminationControl: "static" as const
      }
    }));
    const optimizer = new RouterOptimizer(
      config,
      defaultPanels(config),
      [candidate],
      capabilityService(knowledgeRows)
    );

    const plan = optimizer.createRoutePlan(
      task("Implement the repository change", "code_editing", "medium"),
      context(),
      [],
      {
        executableProviderIds: ["openrouter"],
        effortClass: "medium",
        meaningfulness: "high"
      }
    );
    const route = plan.candidates.find(
      (item) => item.id === `openrouter:${candidate.id}`
    );

    assert.ok(route);
    assert.equal(route.measurement?.observedDirectCoverage, 1);
    assert.equal(route.measurement?.observedFunctionalCoverage, 0);
    assert.equal(route.measurement?.automaticEligible, false);
    assert.ok(route.rejectionReasons.includes("measurement_unproven"));
    assert.equal(plan.strategy, "human_review");
  });

  it("requires functional evidence for executable scientific workflows", () => {
    const candidate = model("vendor/science-knowledge-only", 0.1);
    const knowledgeRows = [
      row(candidate.id, "research", 0.98),
      row(candidate.id, "long_context", 0.98),
      row(candidate.id, "scientific_coding", 0.98),
      row(candidate.id, "scientific_reproduction", 0.98)
    ].map((observation) => ({
      ...observation,
      methodology: {
        maturity: "state_of_art" as const,
        realmSpecificity: "direct" as const,
        evaluationMethod: "knowledge_qa" as const,
        contaminationControl: "live" as const
      }
    }));
    const optimizer = new RouterOptimizer(
      config,
      defaultPanels(config),
      [candidate],
      capabilityService(knowledgeRows)
    );

    const plan = optimizer.createRoutePlan(
      task(
        "Reproduce the published study and implement its numerical simulation",
        "research_synthesis",
        "medium"
      ),
      context(),
      [],
      {
        executableProviderIds: ["openrouter"],
        effortClass: "medium",
        meaningfulness: "high"
      }
    );
    const route = plan.candidates.find(
      (item) => item.id === `openrouter:${candidate.id}`
    );

    assert.ok(route);
    assert.equal(route.measurement?.observedCoverage, 1);
    assert.equal(route.measurement?.observedDirectCoverage, 1);
    assert.equal(route.measurement?.observedFunctionalCoverage, 0);
    assert.equal(route.measurement?.automaticEligible, false);
    assert.ok(route.rejectionReasons.includes("measurement_unproven"));
    assert.equal(plan.strategy, "human_review");
  });

  it("does not auto-route on established evidence when current state-of-the-art coverage is required", () => {
    const candidate = model("vendor/established-only", 0.1);
    const establishedRows = [
      row(candidate.id, "software_engineering", 0.94),
      row(candidate.id, "code_editing", 0.93)
    ].map((observation) => ({
      ...observation,
      methodology: {
        ...observation.methodology!,
        maturity: "established" as const
      }
    }));
    const optimizer = new RouterOptimizer(
      config,
      defaultPanels(config),
      [candidate],
      capabilityService(establishedRows)
    );

    const plan = optimizer.createRoutePlan(
      task("Implement the repository change", "code_editing", "medium"),
      context(),
      [],
      {
        executableProviderIds: ["openrouter"],
        effortClass: "medium",
        meaningfulness: "high"
      }
    );
    const route = plan.candidates.find(
      (item) => item.id === `openrouter:${candidate.id}`
    );
    assert.ok(route);
    assert.equal(route.measurement?.observedStateOfArtCoverage, 0);
    assert.equal(route.measurement?.minimumStateOfArtCoverage, 0.35);
    assert.equal(route.measurement?.automaticEligible, false);
    assert.ok(route.rejectionReasons.includes("measurement_unproven"));
    assert.equal(plan.strategy, "human_review");
  });

  it("does not combine separate static-current and functional-old results into current workflow proof", () => {
    const candidate = model("candidate/mixed-evidence", 0.1);
    const establishedFunctional = {
      ...row(candidate.id, "software_engineering", 0.94),
      methodology: {
        maturity: "established" as const,
        realmSpecificity: "direct" as const,
        evaluationMethod: "executable_tests" as const,
        taskShape: "artifact_generation" as const,
        contaminationControl: "held_out" as const
      }
    };
    const currentStatic = {
      ...row(candidate.id, "instruction_following", 0.96),
      methodology: {
        maturity: "state_of_art" as const,
        realmSpecificity: "direct" as const,
        evaluationMethod: "objective_ground_truth" as const,
        taskShape: "static_response" as const,
        contaminationControl: "live" as const
      }
    };
    const optimizer = new RouterOptimizer(
      config,
      defaultPanels(config),
      [candidate],
      capabilityService([establishedFunctional, currentStatic])
    );
    const mixedTask = task(
      "Implement the repository change",
      "code_editing",
      "medium"
    );
    mixedTask.capabilityRequirements = [
      {
        domain: "software_engineering",
        weight: 0.6,
        rationale: "Executable engineering work",
        source: "user"
      },
      {
        domain: "instruction_following",
        weight: 0.4,
        rationale: "Current instruction adherence",
        source: "user"
      }
    ];

    const plan = optimizer.createRoutePlan(mixedTask, context(), [], {
      executableProviderIds: ["openrouter"],
      effortClass: "medium",
      meaningfulness: "high"
    });
    const route = plan.candidates.find(
      (item) => item.id === `openrouter:${candidate.id}`
    );

    assert.ok(route);
    assert.equal(route.measurement?.observedFunctionalCoverage, 0.6);
    assert.equal(route.measurement?.observedStateOfArtCoverage, 0.4);
    assert.equal(route.measurement?.observedFunctionalStateOfArtCoverage, 0);
    assert.equal(route.measurement?.minimumFunctionalStateOfArtCoverage, 0.25);
    assert.equal(route.measurement?.automaticEligible, false);
    assert.ok(route.rejectionReasons.includes("measurement_unproven"));
  });

  it("does not launder direct static and composite functional results into realm workflow proof", () => {
    const candidate = model("candidate/non-laundered", 0.4);
    const directBase = row(candidate.id, "software_engineering", 0.9);
    const functionalBase = row(candidate.id, "code_editing", 0.9);
    const observations = [
      {
        ...directBase,
        id: `${directBase.id}:direct-static`,
        benchmarkId: `${directBase.benchmarkId}:direct-static`,
        methodology: {
          maturity: "state_of_art" as const,
          realmSpecificity: "direct" as const,
          evaluationMethod: "knowledge_qa" as const,
          taskShape: "knowledge_response" as const,
          contaminationControl: "held_out" as const
        }
      },
      {
        ...functionalBase,
        id: `${functionalBase.id}:composite-functional`,
        benchmarkId: `${functionalBase.benchmarkId}:composite-functional`,
        methodology: {
          maturity: "state_of_art" as const,
          realmSpecificity: "composite" as const,
          evaluationMethod: "executable_tests" as const,
          taskShape: "environment_interaction" as const,
          contaminationControl: "held_out" as const
        }
      }
    ];
    const optimizer = new RouterOptimizer(
      config,
      defaultPanels(config),
      [candidate],
      capabilityService(observations)
    );
    const plan = optimizer.createRoutePlan(
      task("Implement and verify the parser change", "code_editing", "medium"),
      context(),
      [],
      {
        executableProviderIds: ["openrouter"],
        effortClass: "medium",
        meaningfulness: "high"
      }
    );
    const measured = plan.candidates.find(
      (item) => item.id === `openrouter:${candidate.id}`
    );

    assert.ok(measured);
    assert.ok((measured.capabilityAssessment?.directCoverage ?? 0) > 0.35);
    assert.ok((measured.capabilityAssessment?.functionalCoverage ?? 0) > 0.4);
    assert.equal(measured.capabilityAssessment?.directFunctionalCoverage, 0);
    assert.equal(
      measured.measurement?.observedDirectFunctionalCoverage,
      0
    );
    assert.ok(measured.rejectionReasons.includes("measurement_unproven"));
    assert.equal(plan.strategy, "human_review");
  });

  it("requires independent corroboration before a high-risk external prior is automatic", () => {
    const candidate = model("vendor/one-source-only", 0.1);
    const optimizer = new RouterOptimizer(
      config,
      defaultPanels(config),
      [candidate],
      capabilityService([
        row(candidate.id, "software_engineering", 0.96),
        row(candidate.id, "code_editing", 0.95)
      ])
    );

    const plan = optimizer.createRoutePlan(
      task("Implement a high-risk repository migration", "code_editing", "high"),
      context(),
      [],
      {
        executableProviderIds: ["openrouter"],
        effortClass: "large",
        meaningfulness: "high"
      }
    );
    const route = plan.candidates.find(
      (item) => item.id === `openrouter:${candidate.id}`
    );
    assert.ok(route);
    assert.equal(route.measurement?.sourceCount, 1);
    assert.equal(route.measurement?.minimumSourceCount, 2);
    assert.equal(route.measurement?.automaticEligible, false);
    assert.ok(route.rejectionReasons.includes("measurement_unproven"));
  });

  it("permits an unmeasured route only for an explicitly trivial low-risk exploration", () => {
    const candidate = model("vendor/tiny-local", 0);
    candidate.provider = "local";
    candidate.pricing = {
      inputPerMillionUsd: 0,
      outputPerMillionUsd: 0
    };
    candidate.metadata = { local: true, parameterCountBillions: 3 };
    const optimizer = new RouterOptimizer(
      config,
      defaultPanels(config),
      [candidate],
      capabilityService([])
    );

    const plan = optimizer.createRoutePlan(
      task("Which file exports the router?", "repo_qa", "low"),
      context(),
      [],
      {
        executableProviderIds: ["local"],
        effortClass: "trivial",
        meaningfulness: "low"
      }
    );

    assert.equal(plan.models[0]?.id, candidate.id);
    assert.equal(plan.measurement?.required, false);
    assert.equal(plan.measurement?.status, "unmeasured");
    assert.equal(plan.measurement?.automaticEligible, true);
    assert.match(plan.rationale, /exploratory route/i);
  });

  it("lets verified Orchize outcomes supersede public capability priors", () => {
    const financeModel = model("vendor/finance-specialist", 0.5);
    const codeModel = model("vendor/code-specialist", 0.6);
    const evidence = capabilityService([
      row(financeModel.id, "software_engineering", 0.3),
      row(financeModel.id, "code_editing", 0.3),
      row(codeModel.id, "software_engineering", 0.95),
      row(codeModel.id, "code_editing", 0.95)
    ]);
    const optimizer = new RouterOptimizer(
      config,
      defaultPanels(config),
      [financeModel, codeModel],
      evidence
    );
    const profile: BenchmarkProfile = {
      id: "verified-finance-model-code-profile",
      name: "verified route",
      taskType: "code_editing",
      modelOrPanel: financeModel.id,
      strategy: "single_model",
      successRate: 0.9,
      successLowerBound: 0.82,
      averageScore: 0.9,
      averageCostUsd: 0.004,
      medianCostUsd: 0.004,
      p50LatencyMs: 500,
      p95LatencyMs: 900,
      averageLatencyMs: 600,
      capabilityPerDollar: 82,
      sampleSize: 12,
      usableByRouter: true,
      updatedAt: "2026-07-29T00:00:00.000Z"
    };

    const plan = optimizer.createRoutePlan(
      task("Change the parser", "code_editing", "medium"),
      context(),
      [profile],
      { executableProviderIds: ["openrouter"] }
    );

    assert.equal(plan.models[0]?.id, financeModel.id);
    assert.equal(plan.selectionEvidence, "qualified_benchmark");
    assert.equal(plan.benchmarkProfileUsed, profile.id);
    assert.equal(plan.measurement?.status, "locally_qualified");
    assert.equal(plan.measurement?.minimumStateOfArtCoverage, 0);
    assert.equal(plan.measurement?.observedStateOfArtCoverage, 0);
    assert.equal(plan.measurement?.minimumSourceCount, 1);
    assert.equal(plan.measurement?.sourceCount, 1);
  });

  it("does not let an uncovered task capability auto-qualify a route", () => {
    const models = [
      model("vendor/finance-specialist", 0.5),
      model("vendor/code-specialist", 0.6)
    ];
    const optimizer = new RouterOptimizer(
      config,
      defaultPanels(config),
      models,
      capabilityService([])
    );

    const plan = optimizer.createRoutePlan(
      task(
        "Implement the supplied product mockup as a pixel-accurate, accessible interface",
        "code_editing",
        "low"
      ),
      context(),
      [],
      { executableProviderIds: ["openrouter"] }
    );

    assert.equal(plan.strategy, "human_review");
    assert.equal(plan.models.length, 1);
    assert.equal(plan.selectionEvidence, "catalog_estimate");
    assert.equal(plan.measurement?.status, "unmeasured");
    assert.equal(plan.measurement?.automaticEligible, false);
    assert.ok(
      plan.candidates.some((candidate) =>
        candidate.rejectionReasons.includes("measurement_unproven") &&
        candidate.capabilityAssessment?.coverage === 0
      )
    );
    assert.match(plan.rationale, /No route satisfies/i);
  });

  it("keeps benchmark-strong routes when a large catalog is shortlisted", () => {
    const models = Array.from({ length: 40 }, (_, index) =>
      model(`vendor/model-${String(index).padStart(2, "0")}`, index + 1)
    );
    const strongest = models.at(-1)!;
    const observations = models.flatMap((candidate, index) => [
      row(
        candidate.id,
        "software_engineering",
        index === models.length - 1 ? 0.96 : 0.3
      ),
      row(
        candidate.id,
        "code_editing",
        index === models.length - 1 ? 0.95 : 0.3
      )
    ]);
    const wideConfig: RouterConfig = {
      ...config,
      models: {
        cheap: strongest.id,
        mid: strongest.id,
        frontier: strongest.id,
        judge: strongest.id
      }
    };
    const optimizer = new RouterOptimizer(
      wideConfig,
      defaultPanels(wideConfig),
      models,
      capabilityService(observations)
    );

    const plan = optimizer.createRoutePlan(
      task("Refactor the parser without changing behavior", "code_editing", "low"),
      context(),
      [],
      { executableProviderIds: ["openrouter"] }
    );

    assert.equal(plan.models[0]?.id, strongest.id);
    assert.ok(
      plan.candidates.some(
        (candidate) => candidate.id === `openrouter:${strongest.id}`
      )
    );
    assert.ok(
      plan.candidates.filter((candidate) =>
        candidate.id.startsWith("openrouter:vendor/model-")
      ).length <= 36
    );
  });
});

const benchmarkSource: CapabilityEvidenceSource = {
  id: "independent-realms",
  name: "Independent realms",
  publisher: "test",
  description: "test",
  homepageUrl: "https://example.test",
  dataUrl: "https://example.test/data",
  adapter: "static_json",
  evidenceTier: "independent_reproducible",
  independentlyEvaluated: true,
  reproducible: true,
  routeEligible: true,
  license: {
    id: "test",
    attribution: "test",
    redistribution: "facts_with_attribution"
  },
  domains: [],
  snapshotId: "independent-realms:snapshot",
  benchmarkVersion: "1",
  retrievedAt: "2026-07-29T00:00:00.000Z",
  contentSha256: "a".repeat(64)
};

function capabilityService(
  observations: CapabilityBenchmarkObservation[]
): CapabilityEvidenceService {
  const store: CapabilityEvidenceStore = {
    async saveCapabilityEvidenceSnapshot() {},
    listCapabilityEvidenceSources: () => [benchmarkSource],
    listCapabilityBenchmarkObservations: () => observations
  };
  return new CapabilityEvidenceService(store);
}

function row(
  modelId: string,
  domain: string,
  normalizedScore: number
): CapabilityBenchmarkObservation {
  return {
    id: `${modelId}:${domain}`,
    sourceId: benchmarkSource.id,
    snapshotId: benchmarkSource.snapshotId,
    benchmarkId: `realm-${domain}`,
    benchmarkName: `Realm ${domain}`,
    benchmarkVersion: "1",
    subjectId: modelId,
    subjectDisplayName: modelId,
    subjectKind: "model",
    modelId,
    modelAliases: [modelId],
    domains: [domain],
    metric: "accuracy",
    score: normalizedScore,
    normalizedScore,
    higherIsBetter: true,
    sampleSize: 500,
    evaluationDate: "2026-07-01",
    retrievedAt: benchmarkSource.retrievedAt,
    resultUrl: benchmarkSource.homepageUrl,
    evidenceTier: "independent_reproducible",
    independentlyVerified: true,
    routingEligible: true,
    methodology: {
      maturity: "state_of_art",
      realmSpecificity: "direct",
      evaluationMethod: "executable_tests",
      contaminationControl: "held_out"
    }
  };
}

function model(id: string, inputPrice: number): ModelDescriptor {
  return {
    id,
    provider: "openrouter",
    displayName: id,
    capabilities: {
      chat: true,
      tools: true,
      reasoning: true,
      vision: false,
      embeddings: false,
      fim: false,
      structuredOutput: true
    },
    contextWindow: 128_000,
    maxOutputTokens: 16_000,
    privacyClass: "confidential",
    pricing: {
      inputPerMillionUsd: inputPrice,
      outputPerMillionUsd: inputPrice * 2
    },
    health: {
      available: true,
      successRate: 1,
      p50LatencyMs: 1_000,
      p95LatencyMs: 2_000,
      consecutiveFailures: 0,
      checkedAt: "2026-07-29T00:00:00.000Z"
    },
    enabled: true
  };
}

function task(
  prompt: string,
  taskType: TaskType,
  riskLevel: TaskSpec["riskLevel"]
): TaskSpec {
  return {
    id: `task:${taskType}`,
    originalPrompt: prompt,
    normalizedGoal: prompt,
    deliverables: [prompt],
    acceptanceCriteria: [],
    constraints: [],
    excludedScope: [],
    domain: taskType === "financial_analysis" ? "finance" : "software",
    taskType,
    riskLevel,
    ambiguity: 0,
    confidence: 0.9,
    expectedRepositoryScope: "module",
    requiredCapabilities:
      taskType === "code_editing" ? ["tools", "structured_output"] : [],
    preferredContext: ["minimal"],
    verification: {
      commands: [],
      requireTests: taskType === "code_editing",
      requireBuild: false,
      requireLint: false,
      expectedExitCode: 0,
      successCriteria: []
    },
    clarifications: [],
    requiresConfirmation: false,
    createdAt: "2026-07-29T00:00:00.000Z"
  };
}

function context(): ContextPlan {
  return {
    id: "context",
    taskSpecId: "task",
    strategies: ["minimal"],
    sources: [],
    tokenBudget: 8_000,
    rationale: "test",
    createdAt: "2026-07-29T00:00:00.000Z"
  };
}

import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import type {
  ContextPlan,
  ModelDescriptor,
  TaskSpec
} from "@orchize/contracts";
import type { RouterConfig } from "../config.js";
import { TelemetryStore } from "../telemetry/telemetry-store.js";
import { RouterOptimizer } from "../routing/router-optimizer.js";
import { loadBundledCapabilityEvidence } from "./capability-bundle.js";
import {
  CapabilityEvidenceService,
  matchModelIdentity
} from "./capability-evidence-service.js";

describe("bundled third-party capability evidence", () => {
  it("loads, persists, and assesses independently sourced realm data offline", async () => {
    const bundle = await loadBundledCapabilityEvidence(
      path.resolve(process.cwd(), "packages", "router")
    );
    assert.ok(bundle);
    assert.ok(bundle.sources.length >= 24);
    assert.ok(bundle.observations.length >= 4_675);
    for (const sourceId of [
      "tiger-mmlu-pro-realms",
      "multi-lcb-language-results",
      "harbor-terminal-bench-2",
      "xlang-osworld-2",
      "xplug-osworld-mcp",
      "nebius-swe-rebench",
      "princeton-hal-scientific-workflows",
      "berkeley-bfcl-v4",
      "microsoft-state-bench",
      "amazon-tau2-bench-verified",
      "spreadsheetbench-v2",
      "berkeley-data-agent-bench",
      "edison-labbench2",
      "latchbio-scbench",
      "kaust-medcta",
      "tencent-artifactsbench",
      "android-bench-v1"
    ]) {
      assert.ok(
        bundle.sources.some((source) => source.id === sourceId),
        `expected bundled source ${sourceId}`
      );
    }
    assert.ok(
      bundle.observations.every((observation) => observation.methodology),
      "every bundled result must declare how it was evaluated"
    );
    const expectedFunctionalTaskShapes = new Map<
      string,
      NonNullable<
        NonNullable<
          (typeof bundle.observations)[number]["methodology"]
        >["taskShape"]
      >
    >([
      ["aider-polyglot", "artifact_generation"],
      ["multi-lcb-language-results", "artifact_generation"],
      ["harbor-terminal-bench-2", "environment_interaction"],
      ["xlang-osworld-2", "environment_interaction"],
      ["xplug-osworld-mcp", "mixed_workflow"],
      ["nebius-swe-rebench", "environment_interaction"],
      ["berkeley-bfcl-v4", "tool_interaction"],
      ["microsoft-state-bench", "environment_interaction"]
    ]);
    for (const observation of bundle.observations.filter(
      (row) => row.routingEligible && expectedFunctionalTaskShapes.has(row.sourceId)
    )) {
      assert.equal(
        observation.methodology?.taskShape,
        expectedFunctionalTaskShapes.get(observation.sourceId),
        `${observation.sourceId} must explicitly declare the functional task shape instead of relying on legacy inference`
      );
    }

    const directory = await mkdtemp(path.join(tmpdir(), "orchize-capabilities-"));
    const database = path.join(directory, "telemetry.sqlite");
    const first = await TelemetryStore.open(database);
    const service = new CapabilityEvidenceService(first);
    await service.importBundle(bundle);
    const snapshot = service.snapshot();

    assert.ok(snapshot.sourceCount >= 24);
    assert.ok(snapshot.routeEligibleObservationCount >= 3_600);
    for (const domain of [
      "medicine",
      "medicine:clinical_tool_use",
      "medicine:multimodal",
      "biology",
      "biology:bioinformatics",
      "biology:single_cell_analysis",
      "biology:cell_typing",
      "biology:differential_expression",
      "physics",
      "finance",
      "business",
      "customer_service",
      "long_context",
      "code_editing",
      "ui_implementation",
      "computer_use",
      "terminal_agent",
      "scientific_coding",
      "mobile_development",
      "ui:mobile"
    ]) {
      assert.ok(
        snapshot.domainCoverage.some(
          (coverage) =>
            coverage.domain === domain &&
            coverage.routeEligibleObservationCount > 0
        ),
        `expected route-eligible ${domain} evidence`
      );
    }
    for (const quarantinedDomain of [
      "biology:sequence_analysis",
      "biology:clinical_trials",
      "data_agent",
      "database_work",
      "spreadsheet_work",
      "mcp_tool_use",
      "scientific_reproduction"
    ]) {
      const coverage = snapshot.domainCoverage.find(
        (entry) => entry.domain === quarantinedDomain
      );
      assert.ok(coverage && coverage.observationCount > 0, quarantinedDomain);
      assert.equal(
        coverage.routeEligibleObservationCount,
        0,
        `expected ${quarantinedDomain} to remain reference-only until SPDX commercial clearance`
      );
    }
    assert.equal(
      snapshot.domainCoverage.find(
        (coverage) => coverage.domain === "computer_use"
      )?.routeEligibleSourceCount ?? 0,
      1,
      "only the commercially cleared computer-use source (xlang-osworld-2) may route"
    );
    assert.ok(
      (snapshot.domainCoverage.find(
        (coverage) => coverage.domain === "ui_implementation"
      )?.routeEligibleSourceCount ?? 0) >= 2,
      "UI evidence should be corroborated by more than one source"
    );
    assert.ok(
      (snapshot.domainCoverage.find(
        (coverage) => coverage.domain === "tool_use"
      )?.routeEligibleSourceCount ?? 0) >= 2,
      "tool-use evidence should be corroborated by more than one source"
    );

    const terminalRows = bundle.observations.filter(
      (observation) => observation.sourceId === "harbor-terminal-bench-2"
    );
    assert.ok(terminalRows.length >= 100);
    assert.ok(
      terminalRows
        .filter((observation) => observation.routingEligible)
        .every(
          (observation) =>
            observation.evaluationConfig?.agent === "Terminus 2" &&
            observation.subjectKind !== "system" &&
            observation.methodology?.attributionScope ===
              "controlled_harness_transfer"
        ),
      "only the fixed Terminus 2 comparison cohort may inform model routes"
    );
    assert.ok(
      terminalRows
        .filter(
          (observation) =>
            observation.evaluationConfig?.agent !== "Terminus 2"
        )
        .every(
          (observation) =>
            observation.subjectKind === "system" &&
            !observation.routingEligible &&
            observation.methodology?.attributionScope === "system_only"
        ),
      "distinct terminal-agent systems must not masquerade as base-model evidence"
    );
    const terminalAssessment = service.assessModel(
      openAiModel("gpt-5.2", "openai"),
      [
        {
          domain: "terminal_agent",
          weight: 1,
          rationale: "test",
          source: "user"
        }
      ]
    );
    assert.ok(terminalAssessment);
    assert.ok(
      terminalAssessment.sourceIds.includes("harbor-terminal-bench-2")
    );

    const osWorld2Rows = bundle.observations.filter(
      (observation) => observation.sourceId === "xlang-osworld-2"
    );
    assert.ok(osWorld2Rows.length >= 30);
    assert.ok(
      osWorld2Rows
        .filter((observation) => observation.routingEligible)
        .every(
          (observation) =>
            observation.subjectKind === "model_variant" &&
            observation.evaluationConfig?.stepBudget === 500 &&
            observation.methodology?.taskShape ===
              "environment_interaction" &&
            observation.methodology?.attributionScope ===
              "controlled_harness_transfer"
        ),
      "OSWorld 2.0 routing evidence must retain exact 500-step route configuration"
    );
    const osWorldGpt = osWorld2Rows.find(
      (observation) =>
        observation.routingEligible &&
        observation.modelId ===
          "openai/gpt-5.5:reasoning-xhigh:tools-batch-tool:steps-500"
    );
    assert.ok(osWorldGpt);
    assert.equal(
      matchModelIdentity(openAiModel("gpt-5.5", "openai"), osWorldGpt),
      undefined,
      "a configured OSWorld route must not qualify the provider default"
    );
    assert.equal(
      matchModelIdentity(
        openAiModel(
          "gpt-5.5:reasoning-xhigh:tools-batch-tool:steps-500",
          "openai"
        ),
        osWorldGpt
      ),
      "exact"
    );

    const osWorldMcpSource = bundle.sources.find(
      (source) => source.id === "xplug-osworld-mcp"
    );
    assert.equal(osWorldMcpSource?.routeEligible, false);
    assert.equal(osWorldMcpSource?.license.commercialRoutingAllowed, false);
    const osWorldMcpRows = bundle.observations.filter(
      (observation) => observation.sourceId === "xplug-osworld-mcp"
    );
    assert.ok(osWorldMcpRows.length >= 45);
    assert.ok(
      osWorldMcpRows.every((observation) => !observation.routingEligible),
      "OSWorld-MCP has no stated repo SPDX license and must stay commercially quarantined"
    );
    const computerUseAssessment = service.assessModel(
      openAiModel("gemini-2.5-pro", "google"),
      [
        {
          domain: "computer_use",
          weight: 1,
          rationale: "test",
          source: "user"
        }
      ]
    );
    assert.ok(computerUseAssessment);
    assert.ok(
      !computerUseAssessment.sourceIds.includes("xplug-osworld-mcp")
    );

    const sweRebenchRows = bundle.observations.filter(
      (observation) => observation.sourceId === "nebius-swe-rebench"
    );
    assert.ok(sweRebenchRows.length >= 20);
    assert.ok(
      sweRebenchRows.filter((observation) => observation.routingEligible)
        .length >= 3
    );
    assert.ok(
      sweRebenchRows
        .filter((observation) => observation.routingEligible)
        .every(
          (observation) =>
            observation.metric === "resolved_rate" &&
            observation.subjectKind !== "system" &&
            observation.evaluationConfig?.contaminationRisk === false &&
            observation.methodology?.attributionScope ===
              "controlled_harness_transfer"
        ),
      "only uncontaminated single-run model results may inform software routes"
    );
    assert.ok(
      sweRebenchRows
        .filter(
          (observation) =>
            observation.metric === "pass_at_5" ||
            observation.evaluationConfig?.contaminationRisk === true
        )
        .every((observation) => !observation.routingEligible),
      "retry-envelope and contamination-risk rows must remain reference-only"
    );
    assert.ok(
      sweRebenchRows
        .filter((observation) => observation.subjectKind === "system")
        .every(
          (observation) =>
            !observation.routingEligible &&
            observation.methodology?.attributionScope === "system_only"
        ),
      "complete coding agents must not masquerade as base-model measurements"
    );
    const sweDeepSeek = sweRebenchRows.find(
      (observation) =>
        observation.routingEligible &&
        observation.modelId ===
          "deepseek/deepseek-v4-pro:reasoning-high"
    );
    assert.ok(sweDeepSeek);
    assert.equal(
      matchModelIdentity(
        openAiModel("deepseek-v4-pro", "deepseek"),
        sweDeepSeek
      ),
      undefined,
      "a high-reasoning benchmark route must not qualify an unspecified provider route"
    );
    assert.equal(
      matchModelIdentity(
        openAiModel(
          "deepseek-v4-pro:reasoning-high",
          "deepseek"
        ),
        sweDeepSeek
      ),
      "exact"
    );
    assert.ok(
      Number(sweDeepSeek.evaluationConfig?.costPerTaskUsd) > 0 &&
        Number(sweDeepSeek.evaluationConfig?.tokensPerTask) > 0
    );
    const sweQwen = sweRebenchRows.find(
      (observation) =>
        observation.routingEligible &&
        observation.modelId === "qwen/qwen3.6-27b"
    );
    assert.ok(sweQwen);
    assert.equal(
      matchModelIdentity(
        openAiModel("qwen3.6-27b", "qwen"),
        sweQwen
      ),
      "exact",
      "official decimal model IDs should match current provider catalogs exactly"
    );

    const halSource = bundle.sources.find(
      (source) => source.id === "princeton-hal-scientific-workflows"
    );
    assert.equal(halSource?.routeEligible, false);
    assert.equal(halSource?.license.commercialRoutingAllowed, false);
    const halRows = bundle.observations.filter(
      (observation) =>
        observation.sourceId === "princeton-hal-scientific-workflows"
    );
    assert.ok(halRows.length >= 80);
    assert.ok(
      halRows.every((observation) => !observation.routingEligible),
      "HAL has no stated repository SPDX license and must stay commercially quarantined"
    );
    const halReasoningVariant = halRows.find(
      (observation) =>
        observation.modelId === "openai/gpt-5:reasoning-medium"
    );
    assert.ok(halReasoningVariant);
    assert.equal(
      matchModelIdentity(
        openAiModel("gpt-5", "openai"),
        halReasoningVariant
      ),
      undefined,
      "HAL reasoning settings must not qualify an unspecified provider route"
    );
    const halAssessment = service.assessModel(
      openAiModel("deepseek-v3.1", "deepseek"),
      [
        {
          domain: "scientific_reproduction",
          weight: 1,
          rationale: "test",
          source: "user"
        }
      ]
    );
    assert.ok(halAssessment);
    assert.ok(
      !halAssessment.sourceIds.includes(
        "princeton-hal-scientific-workflows"
      )
    );
    const sweAssessment = service.assessModel(
      openAiModel(
        "deepseek-v4-pro:reasoning-high",
        "deepseek"
      ),
      [
        {
          domain: "software_engineering",
          weight: 1,
          rationale: "test",
          source: "user"
        }
      ]
    );
    assert.ok(sweAssessment);
    assert.ok(sweAssessment.sourceIds.includes("nebius-swe-rebench"));
    assert.ok((sweAssessment.benchmarkCostPerTaskUsd ?? 0) > 0);
    assert.equal(
      sweAssessment.evidence.find(
        (item) => item.sourceId === "nebius-swe-rebench"
      )?.evidenceQuality,
      "top_direct_functional"
    );

    const bfclRows = bundle.observations.filter(
      (observation) => observation.sourceId === "berkeley-bfcl-v4"
    );
    assert.ok(bfclRows.length >= 900);
    assert.ok(
      bfclRows
        .filter(
          (observation) =>
            String(observation.evaluationConfig?.invocationMode).startsWith(
              "native_function_calling"
            )
        )
        .every((observation) => observation.routingEligible),
      "provider-native BFCL variants should be route eligible"
    );
    assert.ok(
      bfclRows
        .filter(
          (observation) =>
            String(observation.evaluationConfig?.invocationMode).startsWith(
              "prompt"
            )
        )
        .every((observation) => !observation.routingEligible),
      "prompt-emulated BFCL variants must remain reference-only"
    );
    assert.ok(
      bfclRows.every(
        (observation) =>
          observation.methodology?.maturity === "state_of_art" &&
          observation.methodology.realmSpecificity === "direct" &&
          observation.methodology.evaluationMethod === "executable_tests" &&
          observation.methodology.contaminationControl === "live"
      )
    );

    const toolAssessment = service.assessModel(
      openAiModel("claude-opus-4-5-20251101", "anthropic"),
      [
        {
          domain: "tool_use",
          weight: 1,
          rationale: "test",
          source: "user"
        }
      ]
    );
    assert.ok(toolAssessment);
    assert.ok(toolAssessment.coverage > 0);
    assert.ok(toolAssessment.sourceIds.includes("berkeley-bfcl-v4"));

    const stateRows = bundle.observations.filter(
      (observation) =>
        observation.sourceId === "microsoft-state-bench"
    );
    assert.ok(stateRows.length >= 36);
    assert.ok(
      stateRows
        .filter(
          (observation) =>
            observation.evaluationConfig?.reasoningLabel === "high"
        )
        .every((observation) => !observation.routingEligible),
      "explicit high-reasoning STATE-Bench variants must not be applied to an unconfigured default route"
    );
    assert.ok(
      stateRows
        .filter(
          (observation) =>
            observation.evaluationConfig?.track === "memory"
        )
        .every(
          (observation) =>
            observation.subjectKind === "system" &&
            !observation.routingEligible
        ),
      "agent-learning and memory tracks must remain system evidence"
    );
    const enterpriseAssessment = service.assessModel(
      openAiModel("kimi-k2-6", "moonshotai"),
      [
        {
          domain: "customer_service",
          weight: 1,
          rationale: "test",
          source: "user"
        },
        {
          domain: "business",
          weight: 1,
          rationale: "test",
          source: "user"
        }
      ]
    );
    assert.ok(enterpriseAssessment);
    assert.ok(
      enterpriseAssessment.sourceIds.includes("microsoft-state-bench")
    );

    const tau2Rows = bundle.observations.filter(
      (observation) =>
        observation.sourceId === "amazon-tau2-bench-verified"
    );
    assert.ok(tau2Rows.length >= 60);
    assert.equal(
      new Set(tau2Rows.map((observation) => observation.benchmarkId))
        .size,
      4
    );
    assert.ok(
      tau2Rows.every(
        (observation) =>
          observation.methodology?.maturity === "state_of_art" &&
          observation.methodology.evaluationMethod === "mixed" &&
          observation.evaluationConfig?.userSimulator ===
            "openai/gpt-5.1" &&
          observation.evaluationConfig?.runCount === 5
      )
    );
    const tau2Opus = tau2Rows.find(
      (observation) =>
        observation.benchmarkId === "tau2-verified:overall" &&
        /claude-opus-4\.5$/i.test(observation.modelId ?? "")
    );
    assert.ok(tau2Opus);
    assert.equal(tau2Opus.benchmarkCostUsd, 146.79);
    assert.equal(tau2Opus.evaluationConfig?.inputTokens, 26_830_000);
    assert.equal(tau2Opus.evaluationConfig?.trajectoryCount, 1_390);
    const tau2ReasoningVariant = tau2Rows.find(
      (observation) =>
        observation.benchmarkId === "tau2-verified:overall" &&
        observation.modelId === "openai/gpt-5.2:reasoning-xhigh"
    );
    assert.ok(tau2ReasoningVariant);
    assert.equal(tau2ReasoningVariant.subjectKind, "model_variant");
    assert.equal(
      matchModelIdentity(
        openAiModel("gpt-5.2", "openai"),
        tau2ReasoningVariant
      ),
      undefined,
      "a published xhigh result must not qualify the default GPT-5.2 route"
    );
    assert.equal(
      matchModelIdentity(
        openAiModel("gpt-5.2:reasoning-xhigh", "openai"),
        tau2ReasoningVariant
      ),
      "exact"
    );
    assert.equal(
      matchModelIdentity(openAiModel("gpt-5.2", "openai"), {
        ...tau2ReasoningVariant,
        modelAliases: [
          ...tau2ReasoningVariant.modelAliases,
          "gpt-5.2"
        ]
      }),
      undefined,
      "even an accidental base alias must not leak variant evidence into a default route"
    );
    const tau2Assessment = service.assessModel(
      openAiModel("claude-opus-4-5-20251101", "anthropic"),
      [
        {
          domain: "customer_service",
          weight: 1,
          rationale: "test",
          source: "user"
        }
      ]
    );
    assert.ok(tau2Assessment);
    assert.ok(
      tau2Assessment.sourceIds.includes(
        "amazon-tau2-bench-verified"
      )
    );
    assert.equal(
      tau2Assessment.scoringMethod,
      "benchmark_relative_v1"
    );
    assert.ok(
      tau2Assessment.evidence.some(
        (observation) =>
          observation.sourceId === "amazon-tau2-bench-verified" &&
          (observation.benchmarkCohortSize ?? 0) >= 15
      ),
      "route details should expose the model's peer standing"
    );

    const spreadsheetSource = bundle.sources.find(
      (source) => source.id === "spreadsheetbench-v2"
    );
    assert.equal(spreadsheetSource?.routeEligible, false);
    assert.equal(spreadsheetSource?.license.commercialRoutingAllowed, false);
    const spreadsheetRows = bundle.observations.filter(
      (observation) => observation.sourceId === "spreadsheetbench-v2"
    );
    assert.ok(spreadsheetRows.length >= 40);
    assert.ok(
      spreadsheetRows.every((observation) => !observation.routingEligible),
      "SpreadsheetBench-v2 lacks a cleared SPDX license and must stay commercially quarantined"
    );
    const spreadsheetAssessment = service.assessModel(
      openAiModel("gpt-5.2", "openai"),
      [
        {
          domain: "spreadsheet_work",
          weight: 1,
          rationale: "test",
          source: "user"
        },
        {
          domain: "finance:financial_modeling",
          weight: 1,
          rationale: "test",
          source: "user"
        }
      ]
    );
    assert.ok(spreadsheetAssessment);
    assert.ok(
      !spreadsheetAssessment.sourceIds.includes("spreadsheetbench-v2")
    );

    const dataAgentSource = bundle.sources.find(
      (source) => source.id === "berkeley-data-agent-bench"
    );
    assert.equal(dataAgentSource?.routeEligible, false);
    assert.equal(dataAgentSource?.license.commercialRoutingAllowed, false);
    const dataAgentRows = bundle.observations.filter(
      (observation) => observation.sourceId === "berkeley-data-agent-bench"
    );
    assert.equal(dataAgentRows.length, 65);
    assert.ok(
      dataAgentRows.every((observation) => !observation.routingEligible),
      "DataAgentBench lacks a cleared SPDX license and must stay commercially quarantined"
    );
    const dataAgentOverallRows = dataAgentRows.filter(
      (observation) =>
        observation.benchmarkId === "data-agent-bench:overall"
    );
    assert.equal(dataAgentOverallRows.length, 5);
    for (const observation of dataAgentOverallRows) {
      assert.ok(observation.modelId);
      const [provider, ...modelParts] = observation.modelId.split("/");
      const assessment = service.assessModel(
        openAiModel(modelParts.join("/"), provider),
        [
          {
            domain: "data_agent",
            weight: 1,
            rationale: "test",
            source: "user"
          }
        ]
      );
      assert.ok(assessment);
      assert.ok(
        !assessment.sourceIds.includes("berkeley-data-agent-bench")
      );
    }

    const scBenchRows = bundle.observations.filter(
      (observation) => observation.sourceId === "latchbio-scbench"
    );
    assert.ok(scBenchRows.length >= 223);
    assert.ok(
      scBenchRows
        .filter((observation) => observation.subjectKind === "system")
        .every(
          (observation) =>
            !observation.routingEligible &&
            !observation.modelId &&
            observation.methodology?.attributionScope === "system_only"
        ),
      "Codex, Claude Code, and Pi results must remain complete-system evidence"
    );
    assert.ok(
      scBenchRows
        .filter((observation) => observation.routingEligible)
        .every(
          (observation) =>
            observation.evaluationConfig?.agentHarness ===
              "mini-swe-agent" &&
            observation.methodology?.taskShape ===
              "environment_interaction" &&
            observation.methodology?.attributionScope ===
              "controlled_harness_transfer" &&
            Number(observation.evaluationConfig?.costPerTaskUsd) > 0
        ),
      "only exact, portable mini-swe-agent routes may qualify model routing"
    );
    const singleCellVariant = service.assessModel(
      openAiModel("gpt-5.5:reasoning-xhigh", "openai"),
      [
        {
          domain: "biology:single_cell_analysis",
          weight: 1,
          rationale: "test",
          source: "user"
        }
      ]
    );
    assert.ok(singleCellVariant);
    assert.ok(singleCellVariant.sourceIds.includes("latchbio-scbench"));
    assert.equal(singleCellVariant.directFunctionalCoverage, 1);
    assert.equal(singleCellVariant.directFunctionalStateOfArtCoverage, 1);
    assert.equal(singleCellVariant.benchmarkCostPerTaskUsd, 1.1136);
    const singleCellBase = service.assessModel(
      openAiModel("gpt-5.5", "openai"),
      [
        {
          domain: "biology:single_cell_analysis",
          weight: 1,
          rationale: "test",
          source: "user"
        }
      ]
    );
    assert.ok(
      !singleCellBase?.sourceIds.includes("latchbio-scbench"),
      "xhigh benchmark evidence must not leak into the provider default"
    );

    const medCtaRows = bundle.observations.filter(
      (observation) => observation.sourceId === "kaust-medcta"
    );
    assert.equal(medCtaRows.length, 18 * 8);
    assert.equal(
      medCtaRows.filter((observation) => observation.routingEligible).length,
      17 * 8
    );
    assert.ok(
      medCtaRows.every(
        (observation) =>
          observation.methodology?.taskShape === "tool_interaction" &&
          observation.methodology.attributionScope ===
            "controlled_harness_transfer" &&
          observation.benchmarkCostUsd === undefined &&
          observation.benchmarkLatencyMs === undefined
      ),
      "MedCTA must remain functional controlled-harness evidence without invented economics"
    );
    const gptClinicalProtocol = service.assessModel(
      openAiModel("gpt-5.4", "openai"),
      [
        {
          domain: "medicine:clinical_tool_protocol",
          weight: 1,
          rationale: "test",
          source: "user"
        }
      ]
    );
    const qwenClinicalProtocol = service.assessModel(
      openAiModel("qwen3.5-9b", "qwen"),
      [
        {
          domain: "medicine:clinical_tool_protocol",
          weight: 1,
          rationale: "test",
          source: "user"
        }
      ]
    );
    const gptClinicalOutcome = service.assessModel(
      openAiModel("gpt-5.4", "openai"),
      [
        {
          domain: "medicine",
          weight: 1,
          rationale: "test",
          source: "user"
        }
      ]
    );
    const qwenClinicalOutcome = service.assessModel(
      openAiModel("qwen3.5-9b", "qwen"),
      [
        {
          domain: "medicine",
          weight: 1,
          rationale: "test",
          source: "user"
        }
      ]
    );
    assert.ok(gptClinicalProtocol);
    assert.ok(qwenClinicalProtocol);
    assert.ok(gptClinicalOutcome);
    assert.ok(qwenClinicalOutcome);
    assert.ok(gptClinicalProtocol.sourceIds.includes("kaust-medcta"));
    assert.ok(qwenClinicalProtocol.sourceIds.includes("kaust-medcta"));
    assert.equal(gptClinicalProtocol.directFunctionalStateOfArtCoverage, 1);
    assert.equal(qwenClinicalProtocol.directFunctionalStateOfArtCoverage, 1);
    assert.ok(
      qwenClinicalProtocol.lowerBound > gptClinicalProtocol.lowerBound,
      "Qwen3.5-9B's higher measured protocol score must affect capability after neutral admission"
    );
    assert.ok(
      gptClinicalOutcome.lowerBound > qwenClinicalOutcome.lowerBound,
      "GPT-5.4's higher measured final clinical-goal score must affect that distinct realm"
    );

    const clinicalModels: ModelDescriptor[] = [
      measuredOpenRouterModel("openai/gpt-5.4", 2.5, 15, []),
      measuredOpenRouterModel("qwen/qwen3.5-9b", 0.05, 0.1, []),
      measuredOpenRouterModel(
        "google/gemini-3-flash-preview",
        0.5,
        3,
        []
      )
    ];
    const clinicalConfig: RouterConfig = {
      host: "127.0.0.1",
      port: 43110,
      mobileToken: "test",
      defaultProvider: "openrouter",
      dataDir: ".test",
      mobileRoot: ".",
      runtimeDir: ".",
      maxTaskBudgetUsd: 2,
      spendLimits: { dailyUsd: 5, monthlyUsd: 100 },
      models: {
        cheap: "qwen/qwen3.5-9b",
        mid: "google/gemini-3-flash-preview",
        frontier: "openai/gpt-5.4",
        judge: "openai/gpt-5.4"
      }
    };
    const clinicalCreatedAt = "2026-08-05T12:00:00.000Z";
    const clinicalTask: TaskSpec = {
      id: "medcta-routing-test",
      originalPrompt: "Follow the clinical tool protocol exactly.",
      normalizedGoal: "Follow the clinical tool protocol exactly.",
      deliverables: ["A protocol-compliant clinical tool result."],
      acceptanceCriteria: [],
      constraints: [],
      excludedScope: [],
      domain: "research",
      taskType: "extraction_classification",
      riskLevel: "low",
      ambiguity: 0,
      confidence: 0.9,
      expectedRepositoryScope: "none",
      requiredCapabilities: ["tools"],
      capabilityRequirements: [
        {
          domain: "medicine:clinical_tool_protocol",
          weight: 1,
          rationale: "The task tests clinical protocol following.",
          source: "user"
        }
      ],
      preferredContext: ["minimal"],
      verification: {
        commands: [],
        requireTests: false,
        requireBuild: false,
        requireLint: false,
        expectedExitCode: 0,
        successCriteria: []
      },
      clarifications: [],
      requiresConfirmation: false,
      createdAt: clinicalCreatedAt
    };
    const clinicalContext: ContextPlan = {
      id: "medcta-context-test",
      taskSpecId: clinicalTask.id,
      strategies: ["minimal"],
      sources: [],
      tokenBudget: 8_000,
      rationale: "Controlled routing test.",
      createdAt: clinicalCreatedAt
    };
    const clinicalPlan = new RouterOptimizer(
      clinicalConfig,
      [],
      clinicalModels,
      service
    ).createRoutePlan(clinicalTask, clinicalContext, [], {
      executableProviderIds: ["openrouter"],
      expectedInputTokens: 2_000,
      expectedOutputTokens: 500
    });
    assert.equal(clinicalPlan.models[0]?.id, "qwen/qwen3.5-9b");
    assert.equal(clinicalPlan.selectionEvidence, "external_benchmark_prior");
    assert.equal(clinicalPlan.routingCostBasis, "request_token_estimate");
    assert.ok(
      (clinicalPlan.capabilityEvidenceUsed ?? []).every((id) =>
        id.startsWith("kaust-medcta:")
      )
    );
    const selectedClinicalCandidate = clinicalPlan.candidates.find(
      (candidate) => candidate.id === "openrouter:qwen/qwen3.5-9b"
    )!;
    const gptClinicalCandidate = clinicalPlan.candidates.find(
      (candidate) => candidate.id === "openrouter:openai/gpt-5.4"
    )!;
    assert.equal(selectedClinicalCandidate.measurement?.status, "externally_supported");
    assert.ok(
      (selectedClinicalCandidate.qualityLowerBound ?? 0) >
        (gptClinicalCandidate.qualityLowerBound ?? 0),
      "the admitted realm score must affect the route's capability prior"
    );
    assert.ok(
      (selectedClinicalCandidate.expectedCostPerSuccessUsd ?? Infinity) <
        (gptClinicalCandidate.expectedCostPerSuccessUsd ?? 0),
      "provider pricing and measured capability must combine only after neutral evidence admission"
    );

    const biologyModels: ModelDescriptor[] = [
      measuredOpenRouterModel("openai/gpt-5.5", 2, 15, ["xhigh"]),
      measuredOpenRouterModel("openai/gpt-5.4", 1.5, 10, ["xhigh"]),
      measuredOpenRouterModel(
        "google/gemini-3.1-pro-preview",
        2,
        12,
        ["high"]
      ),
      measuredOpenRouterModel("x-ai/grok-4.3", 0.2, 0.5, ["high"])
    ];
    const biologyConfig: RouterConfig = {
      host: "127.0.0.1",
      port: 43110,
      mobileToken: "test",
      defaultProvider: "openrouter",
      dataDir: ".test",
      mobileRoot: ".",
      runtimeDir: ".",
      maxTaskBudgetUsd: 3,
      spendLimits: { dailyUsd: 5, monthlyUsd: 100 },
      models: {
        cheap: "x-ai/grok-4.3",
        mid: "openai/gpt-5.4",
        frontier: "openai/gpt-5.5",
        judge: "openai/gpt-5.5"
      }
    };
    const biologyPlan = new RouterOptimizer(
      biologyConfig,
      [],
      biologyModels,
      service
    ).createPlan(
      "Use Scanpy on this scRNA-seq AnnData dataset to annotate the cell types.",
      "research_synthesis",
      "low",
      0.9,
      []
    );
    assert.equal(
      biologyPlan.strategy,
      "human_review",
      "honest calibration must escalate to human review when no frontier scBench model reaches the 0.55 lower bound"
    );
    assert.equal(biologyPlan.requiresApproval, true);
    assert.equal(
      biologyPlan.models[0]?.id,
      "openai/gpt-5.5:reasoning-xhigh",
      "human-review recommendation on hard scBench must prioritize the strongest measured model, never an unmeasured catalog estimate"
    );
    assert.equal(biologyPlan.routingCostBasis, "external_benchmark_task");
    assert.equal(biologyPlan.routingCostBasisUsd, 1.1136);
    assert.equal(biologyPlan.selectionEvidence, "external_benchmark_prior");
    assert.ok(
      (biologyPlan.capabilityEvidenceUsed ?? []).some((id) =>
        id.startsWith("latchbio-scbench:")
      )
    );
    const selectedBiologyCandidate = biologyPlan.candidates.find(
      (candidate) =>
        candidate.id === "openrouter:x-ai/grok-4.3:reasoning-high"
    )!;
    const strongerBiologyCandidate = biologyPlan.candidates.find(
      (candidate) =>
        candidate.id === "openrouter:openai/gpt-5.5:reasoning-xhigh"
    )!;
    assert.ok(
      (selectedBiologyCandidate.qualityLowerBound ?? 0) <
        (strongerBiologyCandidate.qualityLowerBound ?? 0)
    );
    assert.ok(
      (selectedBiologyCandidate.expectedCostPerSuccessUsd ?? Infinity) <
        (strongerBiologyCandidate.expectedCostPerSuccessUsd ?? 0)
    );

    const labBenchSource = bundle.sources.find(
      (source) => source.id === "edison-labbench2"
    );
    assert.equal(labBenchSource?.routeEligible, false);
    assert.equal(labBenchSource?.license.commercialRoutingAllowed, false);
    const labBenchRows = bundle.observations.filter(
      (observation) => observation.sourceId === "edison-labbench2"
    );
    assert.ok(labBenchRows.length >= 44);
    assert.ok(
      labBenchRows.every((observation) => !observation.routingEligible),
      "LABBench2 is CC-BY-SA-4.0 and must remain commercially quarantined from routing"
    );
    const cursorBenchSource = bundle.sources.find(
      (source) => source.id === "cursorbench-current"
    );
    assert.equal(cursorBenchSource?.routeEligible, false);
    assert.equal(cursorBenchSource?.license.commercialRoutingAllowed, false);
    assert.ok(
      bundle.observations
        .filter((observation) => observation.sourceId === "cursorbench-current")
        .every((observation) => !observation.routingEligible)
    );
    const biologyWorkflowAssessment = service.assessModel(
      openAiModel("claude-opus-4-6", "anthropic"),
      [
        {
          domain: "biology:sequence_analysis",
          weight: 1,
          rationale: "test",
          source: "user"
        },
        {
          domain: "biology:clinical_trials",
          weight: 1,
          rationale: "test",
          source: "user"
        }
      ]
    );
    assert.ok(biologyWorkflowAssessment);
    assert.ok(
      !biologyWorkflowAssessment.sourceIds.includes("edison-labbench2")
    );

    const typescriptAssessment = service.assessModel(
      openAiModel("gemini-2.5-flash", "google"),
      [
        {
          domain: "programming_language:typescript",
          weight: 1,
          rationale: "test",
          source: "user"
        }
      ]
    );
    assert.ok(typescriptAssessment);
    assert.ok(typescriptAssessment.coverage > 0);
    assert.ok(
      typescriptAssessment.sourceIds.includes(
        "multi-lcb-language-results"
      )
    );

    const assessment = service.assessModel(
      openAiModel(
        "claude-3-5-sonnet-20241022",
        "anthropic"
      ),
      [
      {
        domain: "physics",
        weight: 1,
        rationale: "test",
        source: "user"
      },
      {
        domain: "medicine",
        weight: 1,
        rationale: "test",
        source: "user"
      }
      ]
    );
    assert.ok(assessment);
    assert.ok(assessment.evidenceCount >= 2);
    assert.ok(assessment.sourceIds.includes("stanford-helm-capabilities"));
    const mmluKnowledgeRows = bundle.observations.filter(
      (observation) =>
        observation.sourceId === "tiger-mmlu-pro-realms" &&
        observation.modelId ===
          "anthropic/claude-3-5-sonnet-20241022" &&
        observation.routingEligible
    );
    assert.ok(mmluKnowledgeRows.length > 0);
    assert.ok(
      mmluKnowledgeRows.every(
        (observation) =>
          observation.methodology?.evaluationMethod === "knowledge_qa"
      ),
      "MMLU-Pro must remain domain-knowledge evidence rather than functional workflow evidence"
    );
    const helmKnowledgeRows = bundle.observations.filter(
      (observation) =>
        observation.sourceId === "stanford-helm-capabilities" &&
        ["helm-gpqa", "helm-omni_math"].includes(
          observation.benchmarkId
        )
    );
    assert.ok(helmKnowledgeRows.length > 0);
    assert.ok(
      helmKnowledgeRows.every(
        (observation) =>
          observation.methodology?.evaluationMethod === "knowledge_qa" &&
          observation.methodology.taskShape === "knowledge_response"
      ),
      "GPQA and Omni-MATH are hard knowledge/reasoning tests, not executed workflows"
    );
    const helmIfevalRows = bundle.observations.filter(
      (observation) =>
        observation.sourceId === "stanford-helm-capabilities" &&
        observation.benchmarkId === "helm-ifeval"
    );
    assert.ok(
      helmIfevalRows.every(
        (observation) =>
          observation.methodology?.taskShape === "static_response"
      ),
      "IFEval must remain direct response-task evidence without becoming workflow evidence"
    );
    assert.ok(
      bundle.observations
        .filter(
          (observation) =>
            observation.sourceId === "stanford-helm-long-context"
        )
        .every(
          (observation) =>
            observation.methodology?.taskShape === "static_response"
        ),
      "long-context response tests must not masquerade as tool-using workflows"
    );
    const medQaRows = bundle.observations.filter(
      (observation) =>
        observation.sourceId === "stanford-medhelm" &&
        /:(?:medqa|medmcqa|headqa|pubmedqa)$/.test(
          observation.benchmarkId
        )
    );
    assert.ok(medQaRows.length > 0);
    assert.ok(
      medQaRows.every(
        (observation) =>
          observation.methodology?.taskShape === "knowledge_response"
      )
    );
    const ehrSqlRows = bundle.observations.filter(
      (observation) =>
        observation.sourceId === "stanford-medhelm" &&
        observation.benchmarkId.endsWith(":ehrsql")
    );
    assert.ok(ehrSqlRows.length > 0);
    assert.ok(
      ehrSqlRows.every(
        (observation) =>
          observation.methodology?.taskShape === "artifact_generation" &&
          observation.methodology.evaluationMethod === "executable_tests"
      )
    );
    const physicsKnowledgeOnly = service.assessModel(
      openAiModel("claude-3-5-sonnet-20241022", "anthropic"),
      [
        {
          domain: "physics",
          weight: 1,
          rationale: "test",
          source: "user"
        }
      ]
    );
    assert.ok(physicsKnowledgeOnly);
    assert.equal(physicsKnowledgeOnly.functionalCoverage, 0);
    assert.equal(physicsKnowledgeOnly.functionalStateOfArtCoverage, 0);
    first.close();

    const second = await TelemetryStore.open(database);
    assert.ok(
      second.listCapabilityBenchmarkObservations().length >= 4_675,
      "capability snapshots must survive restart"
    );
    second.close();
  });
});

function openAiModel(id: string, provider = "openai"): ModelDescriptor {
  return {
    id,
    provider,
    displayName: id,
    capabilities: {
      chat: true,
      tools: true,
      reasoning: true,
      vision: true,
      embeddings: false,
      fim: false,
      structuredOutput: true
    },
    contextWindow: 400_000,
    maxOutputTokens: 128_000,
    privacyClass: "confidential",
    pricing: {
      inputPerMillionUsd: 1,
      outputPerMillionUsd: 8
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

function measuredOpenRouterModel(
  id: string,
  inputPerMillionUsd: number,
  outputPerMillionUsd: number,
  supportedReasoningEfforts: NonNullable<
    ModelDescriptor["supportedReasoningEfforts"]
  >
): ModelDescriptor {
  return {
    ...openAiModel(id, "openrouter"),
    supportedReasoningEfforts,
    pricing: { inputPerMillionUsd, outputPerMillionUsd }
  };
}

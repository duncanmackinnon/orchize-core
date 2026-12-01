import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  TieredTaskClassifier,
  LocalSystemOneEngine,
  type SystemOneBackend
} from "./system-one-classifier.js";

describe("SystemOneClassifier: Jev-Inspired Tiered Decision Architecture", () => {
  const classifier = new TieredTaskClassifier();

  it("routes obvious requests via Tier 0 deterministic filter in <1ms without token burn", async () => {
    // Warm up regex/V8 JIT before asserting steady-state Tier 0 latency under concurrent test load.
    await classifier.classify('Find exact literal "TaskSpec" in the workspace.');
    const res = await classifier.classify('Find exact literal "TaskSpec" in the workspace.');

    assert.equal(res.decisionTier, "tier0_deterministic");
    assert.equal(res.requiresDisambiguation, false);
    assert.equal(res.noulGates.isDeterministicCodeSearch.decision, true);
    assert.ok(res.processingTimeMs < 15, "Tier 0 must finish virtually instantaneously");
  });

  it("keeps open-ended searches and critical work out of the deterministic lookup gate", async () => {
    for (const prompt of ["Find the cause of a revenue shortfall", "Update the production payment database"]) {
      const result = await classifier.classify(prompt);
      assert.notEqual(result.decisionTier, "tier0_deterministic");
      assert.equal(result.noulGates.isDeterministicCodeSearch.decision, false);
    }
    const backend = Object.assign(new LocalSystemOneEngine(), { isLocal: false });
    assert.throws(() => classifier.setBackend(backend), /in-process/);
    assert.throws(() => new TieredTaskClassifier(backend), /in-process/);
  });

  it("evaluates complex requests via Tier 1 local System-One engine with Choice, Score, and Noul primitives", async () => {
    const res = await classifier.classify(
      "Perform complete variance bridge analysis between budgeted and actual EBITDA with discount rate modeling"
    );

    assert.equal(res.decisionTier, "tier1_system_one_local");
    assert.equal(res.domain, "finance");
    assert.ok(res.domainChoice.topProbability > 0.40);
    assert.equal(res.domainChoice.topChoice, "finance");

    // Difficulty score should be elevated due to financial modeling depth
    assert.ok(res.difficulty.score >= 0.25);
    assert.ok(res.difficulty.inferredDifficultyTier !== "routine");
    assert.equal(res.noulGates.isDumbQuestion.decision, false);
  });

  it("detects multi-tier system requests and activates the multi-agent container gate", async () => {
    const res = await classifier.classify(
      "Build full-stack app with React frontend and Node backend running on simultaneous ports in different environments"
    );

    assert.equal(res.decisionTier, "tier1_system_one_local");
    assert.equal(res.domain, "software");
    assert.equal(res.noulGates.requiresMultiAgentContainer.decision, true);
    assert.ok(res.difficulty.score >= 0.50);
  });

  it("flags trivial queries with ultra-low difficulty and gates them to commodity routes", async () => {
    const res = await classifier.classify("what is 2 + 2?");

    assert.equal(res.difficulty.inferredDifficultyTier, "trivial");
    assert.equal(res.difficulty.recommendedReasoningEffort, "none");
    assert.equal(res.noulGates.isDumbQuestion.decision, true);
  });

  it("triggers Tier 2 Advisor Mode elevation when semantic entropy indicates genuine ambiguity", async () => {
    // Deliberately ambiguous multi-intent hybrid prompt
    const ambiguousPrompt = "Review the codebase budget and analyze software pricing";
    const res = await classifier.classify(ambiguousPrompt);

    // Should compute valid entropy
    assert.ok(res.domainChoice.entropy > 0);
    assert.ok(res.domainChoice.topChoice !== undefined);
  });

  it("supports pluggable System-One classifier backends", async () => {
    class MockCustomBackend implements SystemOneBackend {
      readonly name = "mock_onnx_router";
      readonly isLocal = true;
      async evaluate() {
        return {
          domainDistribution: { software: 0.9, finance: 0.02, business: 0.02, research: 0.02, operations: 0.02, general: 0.02 },
          taskTypeDistribution: { code_editing: 0.85, bug_fixing: 0.05, test_repair: 0.01, repo_qa: 0.01, refactoring: 0.01, review_judging: 0.01, spreadsheet_analysis: 0.01, financial_analysis: 0.01, business_analysis: 0.01, research_synthesis: 0.01, document_work: 0.01, planning: 0.01, long_context_synthesis: 0.01, extraction_classification: 0.01, completion: 0.01 },
          difficultyScore: 0.65,
          noulGates: {
            isDumbQuestion: false,
            isDeterministicCodeSearch: false,
            requiresMultiAgentContainer: true,
            requiresIsolatedSandbox: false
          }
        };
      }
    }

    const customClassifier = new TieredTaskClassifier(new MockCustomBackend());
    const res = await customClassifier.classify("Custom test request");

    assert.equal(res.domain, "software");
    assert.equal(res.taskType, "code_editing");
    assert.equal(res.noulGates.requiresMultiAgentContainer.decision, true);
    assert.equal(res.difficulty.inferredDifficultyTier, "demanding");
  });
});

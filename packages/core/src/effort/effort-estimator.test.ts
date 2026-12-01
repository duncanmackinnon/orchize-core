import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { TaskCompiler } from "../agent/task-compiler.js";
import { EffortEstimator } from "./effort-estimator.js";

describe("EffortEstimator", () => {
  it("does not treat a new interactive page as trivial because the workspace inventory is empty or tiny", () => {
    const prompt = "Build me an interactive promotional page for orchize";
    const spec = new TaskCompiler().compile(prompt, { requireConfirmationAboveAmbiguity: 1.1 });
    for (const fileCount of [0, 1, 3]) {
      const estimate = new EffortEstimator().estimate(prompt, spec, {
        fileCount, languageCount: fileCount ? 1 : 0, manifestCount: fileCount ? 1 : 0, scanLimitReached: false
      });
      assert.ok(["medium", "large", "saga"].includes(estimate.effortClass), `${fileCount} files: ${estimate.effortClass}`);
      assert.notEqual(estimate.meaningfulness, "low");
      assert.ok(estimate.expectedOutputTokens > 73);
    }
  });

  it("keeps trivial low-value work away from subscription capacity", () => {
    const compiler = new TaskCompiler();
    const spec = compiler.compile("Say hello", {
      requireConfirmationAboveAmbiguity: 1.1
    });
    const estimate = new EffortEstimator().estimate("Say hello", spec);

    assert.equal(estimate.effortClass, "trivial");
    assert.equal(estimate.meaningfulness, "low");
    assert.equal(estimate.subscriptionCapacityRecommended, false);
    assert.equal(estimate.promptOptimizationRecommended, false);
  });

  it("marks meaningful project work for subscription-first optimization", () => {
    const prompt =
      "Build a small project that creates folders and files, runs tests, fixes failures, and explains the result.";
    const compiler = new TaskCompiler();
    const spec = compiler.compile(prompt, {
      requireConfirmationAboveAmbiguity: 1.1
    });
    const estimate = new EffortEstimator().estimate(prompt, spec);

    assert.notEqual(estimate.meaningfulness, "low");
    assert.equal(estimate.subscriptionCapacityRecommended, true);
    assert.equal(estimate.promptOptimizationRecommended, true);
    assert.ok(estimate.expectedToolCalls > 0);
  });

  it("classifies a clear named-file repair as small without manual spec overrides", () => {
    const prompt =
      "Fix the failing add function test in src/add.js with the smallest source change.";
    const compiler = new TaskCompiler();
    const spec = compiler.compile(prompt, {
      requireConfirmationAboveAmbiguity: 1.1
    });
    const estimate = new EffortEstimator().estimate(prompt, spec);

    assert.equal(spec.expectedRepositoryScope, "file");
    assert.equal(spec.riskLevel, "medium");
    assert.equal(spec.taskType, "test_repair");
    assert.equal(estimate.effortClass, "small");
    assert.equal(estimate.promptOptimizationRecommended, false);
  });

  it("scales refactor difficulty from prompt + workspace environment while keeping named single-file repairs bounded", () => {
    const compiler = new TaskCompiler();
    const refactorPrompt = "Refactor currency formatting across the project without changing behavior.";
    const refactorSpec = compiler.compile(refactorPrompt, {
      requireConfirmationAboveAmbiguity: 1.1
    });
    const estimator = new EffortEstimator();

    const tinyEnv = estimator.estimate(refactorPrompt, refactorSpec, {
      fileCount: 1,
      languageCount: 1,
      manifestCount: 1,
      gitDirty: false
    });
    const largeSystemEnv = estimator.estimate(refactorPrompt, refactorSpec, {
      fileCount: 1_200,
      languageCount: 4,
      manifestCount: 5,
      gitDirty: true
    });

    assert.ok(
      tinyEnv.effortClass === "trivial" || tinyEnv.effortClass === "small",
      `expected tiny workspace refactor to stay trivial/small, got ${tinyEnv.effortClass}`
    );
    assert.equal(tinyEnv.difficultyTier, "routine");
    assert.ok(
      largeSystemEnv.effortClass === "large" ||
        largeSystemEnv.effortClass === "saga",
      `expected 1200-file polyglot refactor to scale to large/saga, got ${largeSystemEnv.effortClass}`
    );
    assert.ok(
      largeSystemEnv.difficultyTier === "demanding" ||
        largeSystemEnv.difficultyTier === "frontier"
    );
    assert.ok(
      (largeSystemEnv.requiredPowerFloor ?? 0) > (tinyEnv.requiredPowerFloor ?? 0)
    );

    const fileFixPrompt =
      "Fix the failing add function test in src/add.js with the smallest source change.";
    const fileFixSpec = compiler.compile(fileFixPrompt, {
      requireConfirmationAboveAmbiguity: 1.1
    });
    const fileFixInMonorepo = estimator.estimate(fileFixPrompt, fileFixSpec, {
      fileCount: 1_200,
      languageCount: 4,
      manifestCount: 5,
      gitDirty: true
    });
    assert.equal(fileFixInMonorepo.effortClass, "small");
    assert.equal(fileFixInMonorepo.difficultyTier, "routine");
  });
});

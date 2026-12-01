import { describe, it, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { FrustrationRecoveryEngine } from "./frustration-recovery.js";

describe("FrustrationRecoveryEngine: Frustration-Driven Adaptive Recovery", () => {
  let engine: FrustrationRecoveryEngine;

  beforeEach(() => {
    engine = new FrustrationRecoveryEngine();
    engine.clear();
  });

  it("downshifts costs and clamps budget when user reports 'too_expensive'", () => {
    const { report, recoveryPlan } = engine.recordFrustration({
      taskId: "task-expensive-run",
      frustrationLevel: 4,
      reason: "too_expensive",
      notes: "Burned $2.50 in 10 minutes without finishing the script"
    });

    assert.equal(report.reason, "too_expensive");
    assert.equal(report.frustrationLevel, 4);
    assert.equal(recoveryPlan.action, "downshift_cost");
    assert.equal(recoveryPlan.routingAdjustment.penalizeCurrentModel, true);
    assert.equal(recoveryPlan.routingAdjustment.recommendedReasoningEffort, "low");
    assert.ok(recoveryPlan.routingAdjustment.maximumBudgetClampUsd! <= 0.10);
  });

  it("switches to specialist fusion and deterministic verification on 'hallucination_loop'", () => {
    const { report, recoveryPlan } = engine.recordFrustration({
      taskId: "task-hallucinating-run",
      frustrationLevel: 5,
      reason: "hallucination_loop",
      activeModel: "unverified-large-model",
      notes: "Invented non-existent API parameters 3 times in a row"
    });

    assert.equal(report.reason, "hallucination_loop");
    assert.equal(recoveryPlan.action, "switch_to_specialist_fusion");
    assert.equal(recoveryPlan.routingAdjustment.penalizeCurrentModel, true);
    assert.ok(recoveryPlan.userFacingGuidance.includes("deterministic ground-truth verification"));
  });

  it("batches permissions when user reports 'too_many_interruptions'", () => {
    const { recoveryPlan } = engine.recordFrustration({
      taskId: "task-chatty-approvals",
      frustrationLevel: 3,
      reason: "too_many_interruptions"
    });

    assert.equal(recoveryPlan.action, "batch_approvals");
    assert.equal(recoveryPlan.routingAdjustment.enforceApprovalBatching, true);
  });

  it("halts runaway loop and checkpoints on 'ignoring_instructions'", () => {
    const { recoveryPlan } = engine.recordFrustration({
      taskId: "task-stuck-run",
      frustrationLevel: 4,
      reason: "ignoring_instructions"
    });

    assert.equal(recoveryPlan.action, "halt_and_replan");
    assert.equal(recoveryPlan.routingAdjustment.penalizeCurrentModel, true);
  });
});

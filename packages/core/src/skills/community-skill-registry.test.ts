import { describe, it, beforeEach } from "node:test";
import assert from "node:assert/strict";
import {
  CommunitySkillRegistry,
  SKILL_3D_BUTTONS_UI,
  type CommunitySkill
} from "./community-skill-registry.js";

describe("CommunitySkillRegistry: Capability Uplift vs. Marginal Cost", () => {
  let registry: CommunitySkillRegistry;

  beforeEach(() => {
    registry = new CommunitySkillRegistry();
  });

  it("loads built-in 3D interactive buttons skill with measured capability uplift", () => {
    const skill = registry.getSkill("3d-buttons-ui");
    assert.ok(skill);
    assert.equal(skill.category, "ui_visualization");
    assert.ok(skill.measuredCapabilityDelta > 0.3);
    assert.ok(skill.promptInstructions.includes("transform: translateY"));
    assert.equal(skill.status, "promoted");
    assert.equal(skill.isEnabled, true);
  });

  it("promotes skills that deliver high capability uplift within cost envelope", () => {
    const newSkill: CommunitySkill = {
      id: "finance-waterfall-viz",
      name: "Financial Waterfall Charts",
      version: "1.0.0",
      category: "finance_analytics",
      description: "Generates SVG variance waterfall charts for revenue and EBITDA bridge",
      promptInstructions: "Render SVG waterfall charts with green/red variance bars",
      measuredCapabilityDelta: 0.0,
      measuredCostDeltaUsd: 0.0,
      promptTokenOverhead: 110,
      status: "experimental",
      isEnabled: false,
      author: "finance.ops",
      tags: ["finance", "waterfall", "charts"]
    };

    registry.registerSkill(newSkill);
    assert.equal(registry.getSkill("finance-waterfall-viz")?.status, "experimental");

    // Run empirical evaluation: +30% score, only $0.002 marginal cost
    const promoted = registry.evaluateSkill("finance-waterfall-viz", {
      testedCases: 20,
      capabilityDelta: 0.32,
      costDeltaUsd: 0.002
    });

    assert.ok(promoted);
    assert.equal(promoted.status, "promoted");
    assert.equal(promoted.isEnabled, true);
  });

  it("retires skills that cause regressions", () => {
    const regressingSkill: CommunitySkill = {
      id: "excessive-verbose-explainer",
      name: "Verbose Explainer",
      version: "0.1.0",
      category: "code_refactoring",
      description: "Appends 500 words of background reasoning to code changes",
      promptInstructions: "Explain the philosophy behind each variable name",
      measuredCapabilityDelta: 0.0,
      measuredCostDeltaUsd: 0.0,
      promptTokenOverhead: 800,
      status: "experimental",
      isEnabled: true,
      author: "overkill.dev",
      tags: ["verbose"]
    };

    registry.registerSkill(regressingSkill);
    const retired = registry.evaluateSkill("excessive-verbose-explainer", {
      testedCases: 15,
      capabilityDelta: -0.15, // Regression!
      costDeltaUsd: 0.04
    });

    assert.ok(retired);
    assert.equal(retired.status, "retired");
    assert.equal(retired.isEnabled, false);
  });
});

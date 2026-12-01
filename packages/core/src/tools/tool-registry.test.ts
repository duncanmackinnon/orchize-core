import { describe, it } from "node:test";
import assert from "node:assert/strict";
import type { TaskSpec } from "@orchize/contracts";
import { ToolRegistry } from "./tool-registry.js";

describe("ToolRegistry model boundary", () => {
  const registry = new ToolRegistry();
  it("explicit prompt-only scope excludes workspace tools even when schema optimization is disabled", () => {
    for (const enabled of [true, false]) {
      const result = registry.selectForModel({ trustPreset: "workspace_write", workspaceAccess: "none", taskSpec: softwareTaskSpec(),
        prompt: "Explain this code", enabled });
      assert.ok(result.tools.every(tool => !tool.sideEffects.some(effect => ["read_workspace", "write_workspace", "execute"].includes(effect))));
    }
    const financeOnly = registry.selectForModel({
      trustPreset: "read_only",
      workspaceAccess: "none",
      taskSpec: {
        ...softwareTaskSpec(),
        domain: "finance",
        taskType: "planning",
        expectedRepositoryScope: "none",
        normalizedGoal: "Summarize Q3 operating profit from revenue and expenses",
        verification: {
          commands: [],
          requireTests: false,
          requireBuild: false,
          requireLint: false,
          expectedExitCode: 0,
          successCriteria: []
        }
      },
      prompt: "Summarize Q3 operating profit from revenue $1,250,000 and expenses $450,000.",
      retrievalTickets: 0
    });
    assert.equal(financeOnly.tools.length, 0);
  });

  it("exposes only tools allowed by the selected trust preset", () => {
    const readOnly = registry.forModel("read_only").map((tool) => tool.name);
    assert.ok(readOnly.includes("read_file"));
    assert.ok(readOnly.includes("retrieve_context"));
    assert.ok(readOnly.includes("external_design_tool"));
    assert.ok(!readOnly.includes("write_file"));
    assert.ok(!readOnly.includes("run_terminal"));

    const supervised = registry
      .forModel("supervised")
      .map((tool) => tool.name);
    assert.ok(supervised.includes("apply_diff"));
    assert.ok(!supervised.includes("run_terminal"));
    assert.ok(!supervised.includes("integrate_environment"));
  });

  it("selects a compact task-aware schema set without hiding required actions", () => {
    const taskSpec = softwareTaskSpec();
    const selection = registry.selectForModel({
      trustPreset: "supervised",
      taskSpec,
      prompt: "Fix the failing test with the smallest verified patch.",
      turn: 1,
      retrievalTickets: 1,
      maxTools: 10
    });
    const names = selection.tools.map((tool) => tool.name);

    assert.ok(names.includes("read_file"));
    assert.ok(names.includes("search_workspace"));
    assert.ok(names.includes("run_tests"));
    assert.ok(names.includes("apply_diff"));
    assert.ok(names.includes("retrieve_context"));
    assert.ok(!names.includes("web_fetch"));
    assert.ok(selection.summary.schemaCharactersSaved > 0);
    assert.ok(
      selection.summary.selectedCount < selection.summary.eligibleCount
    );
  });

  it("keeps research and design tools task-specific", () => {
    const research = registry.selectForModel({
      trustPreset: "supervised",
      taskSpec: {
        ...softwareTaskSpec(),
        domain: "research",
        taskType: "research_synthesis",
        expectedRepositoryScope: "none",
        normalizedGoal: "Research modern UI component systems",
        verification: {
          commands: [],
          requireTests: false,
          requireBuild: false,
          requireLint: false,
          expectedExitCode: 0,
          successCriteria: []
        }
      },
      prompt: "Research shadcn and 21st.dev UI components",
      maxTools: 6
    });
    const names = research.tools.map((tool) => tool.name);

    assert.ok(names.includes("web_fetch"));
    assert.ok(names.includes("external_design_tool"));
    assert.ok(!names.includes("write_file"));
    assert.ok(!names.includes("apply_diff"));
  });

  it("keeps the tool-schema prefix stable across an agentic edit loop", () => {
    const taskSpec = softwareTaskSpec();
    const initial = registry.selectForModel({
      trustPreset: "supervised",
      taskSpec,
      prompt: "Fix the failing test with the smallest verified patch.",
      turn: 1,
      retrievalTickets: 0,
      hasWorkspaceMutation: false,
      maxTools: 10
    });
    const afterEvidenceAndWrite = registry.selectForModel({
      trustPreset: "supervised",
      taskSpec,
      prompt: "Fix the failing test with the smallest verified patch.",
      turn: 5,
      retrievalTickets: 3,
      hasWorkspaceMutation: true,
      maxTools: 10
    });

    assert.deepEqual(
      afterEvidenceAndWrite.tools.map((tool) => tool.name),
      initial.tools.map((tool) => tool.name)
    );
    assert.equal(
      afterEvidenceAndWrite.summary.schemaFingerprint,
      initial.summary.schemaFingerprint
    );
    assert.ok(initial.tools.some((tool) => tool.name === "retrieve_context"));
    assert.ok(initial.tools.some((tool) => tool.name === "git_diff"));
  });

  it("validates model-generated arguments before policy evaluation", () => {
    assert.throws(() => registry.validateModelCall("integrate_environment", {
      environmentPath: "another-task", targetPath: "another-project"
    }), /controller/);
    assert.throws(() => registry.validateModelCall("prepare_environment", { kind: "snapshot", runId: "another-task" }), /controller/);
    assert.throws(() => registry.validateModelCall("discard_environment", { environmentPath: "another-task" }), /controller/);
    assert.throws(() => registry.validateModelCall("run_sealed_program", {}), /controller/);
    assert.equal(
      registry.validateModelCall("read_file", {
        path: "src/index.ts",
        startLine: 1
      }).name,
      "read_file"
    );
    assert.throws(
      () => registry.validateModelCall("read_file", {}),
      /missing required property path/
    );
    assert.throws(
      () =>
        registry.validateModelCall("read_file", {
          path: "src/index.ts",
          invented: true
        }),
      /unexpected property invented/
    );
    assert.throws(
      () => registry.validateModelCall("does_not_exist", {}),
      /unknown tool/
    );
    assert.equal(
      registry.validateModelCall("search_workspace", {
        query: "optimization|savings|metrics",
        path: "packages/router/src"
      }).name,
      "search_workspace"
    );
    assert.equal(
      registry.validateModelCall("external_design_tool", {
        action: "inspect",
        toolId: "shadcn-mcp"
      }).name,
      "external_design_tool"
    );
    assert.throws(
      () =>
        registry.validateModelCall("external_design_tool", {
          action: "execute"
        }),
      /expected one of/
    );
  });
});

function softwareTaskSpec(): TaskSpec {
  return {
    id: "task-spec",
    originalPrompt: "Fix the failing test.",
    normalizedGoal: "Repair the failing test",
    deliverables: ["Verified patch"],
    acceptanceCriteria: ["Tests pass"],
    constraints: [],
    excludedScope: [],
    domain: "software",
    taskType: "test_repair",
    riskLevel: "medium",
    ambiguity: 0,
    confidence: 1,
    expectedRepositoryScope: "repository",
    requiredCapabilities: ["tools"],
    preferredContext: ["direct_exploration"],
    verification: {
      commands: [],
      requireTests: true,
      requireBuild: false,
      requireLint: false,
      expectedExitCode: 0,
      successCriteria: ["Tests pass"]
    },
    clarifications: [],
    requiresConfirmation: false,
    createdAt: new Date(0).toISOString()
  };
}

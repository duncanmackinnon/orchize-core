import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { LocalPolicyProvider } from "./policy-engine.js";
import { ToolRegistry } from "../tools/tool-registry.js";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  MANAGED_ENV_ROOT,
  snapshotBaselinePath
} from "../execution/managed-environment-state.js";

describe("LocalPolicyProvider", () => {
  const policy = new LocalPolicyProvider();
  const tools = new ToolRegistry();

  it("approves local supervised writes but auto-allows isolated workspace writes", async () => {
    const supervised = await policy.evaluate({
      trustPreset: "supervised",
      riskLevel: "medium",
      environmentKind: "local_checkout",
      tool: tools.get("apply_diff"),
      args: { diff: "diff --git a/a b/a" },
      requestedBy: "controller"
    });
    assert.equal(supervised.allowed, true);
    assert.equal(supervised.requiresApproval, true);

    const isolated = await policy.evaluate({
      trustPreset: "workspace_write",
      riskLevel: "low",
      environmentKind: "git_worktree",
      tool: tools.get("apply_diff"),
      args: { diff: "diff --git a/a b/a" },
      requestedBy: "controller"
    });
    assert.equal(isolated.allowed, true);
    assert.equal(isolated.requiresApproval, false);
  });

  it("prevents specialists from authorizing writes", async () => {
    const decision = await policy.evaluate({
      trustPreset: "full_access",
      riskLevel: "low",
      environmentKind: "git_worktree",
      tool: tools.get("write_file"),
      args: { path: "a.ts", content: "x" },
      requestedBy: "debugger"
    });
    assert.equal(decision.allowed, false);
    assert.match(decision.reason, /controller/);
  });

  it("does not turn high-risk repository reads into approval prompts", async () => {
    const decision = await policy.evaluate({
      trustPreset: "supervised",
      riskLevel: "high",
      environmentKind: "local_checkout",
      tool: tools.get("read_file"),
      args: { path: "src/router.ts" },
      requestedBy: "controller"
    });

    assert.equal(decision.allowed, true);
    assert.equal(decision.requiresApproval, false);
  });

  it("still requires approval for high-risk process execution", async () => {
    const decision = await policy.evaluate({
      trustPreset: "supervised",
      riskLevel: "high",
      environmentKind: "local_checkout",
      tool: tools.get("execute_process"),
      args: { executable: "node", args: ["test.js"] },
      requestedBy: "controller"
    });

    assert.equal(decision.allowed, true);
    assert.equal(decision.requiresApproval, true);
    assert.ok(decision.matchedRules.includes("risk:high"));
    assert.ok(decision.matchedRules.includes("host-execute:exact-once"));
  });

  it("requires exact approval for low-risk host execution at full trust", async () => {
    const workspace = await mkdtemp(path.join(tmpdir(), "orchize-host-policy-"));
    const args: Record<string, unknown> = {
      cwd: workspace,
      executable: process.execPath,
      args: ["-e", "process.exit(0)"]
    };
    const decision = await policy.evaluate({
      trustPreset: "full_access",
      riskLevel: "low",
      environmentKind: "git_worktree",
      tool: tools.get("execute_process"),
      args,
      requestedBy: "controller"
    });
    assert.equal(decision.allowed, true);
    assert.equal(decision.requiresApproval, true);
    const binding = args._hostExecutionBinding;
    assert.equal(typeof binding, "object");
    assert.match(
      (binding as { executableSha256: string }).executableSha256,
      /^[a-f0-9]{64}$/u
    );
  });

  it("auto-authorizes only hash-bound isolated environment preparation", async () => {
    const workspace = await mkdtemp(path.join(tmpdir(), "orchize-prepare-policy-"));
    const args: Record<string, unknown> = {
      cwd: workspace,
      environmentKind: "snapshot",
      kind: "snapshot",
      runId: "benchmark-run",
      outcomeId: "guided-outcome",
      workNodeId: "guided-node",
      _orchizeHostExecutionPolicy: "sealed_only"
    };
    const decision = await policy.evaluate({
      trustPreset: "workspace_write",
      riskLevel: "low",
      environmentKind: "snapshot",
      tool: tools.get("prepare_environment"),
      args,
      requestedBy: "controller"
    });

    assert.equal(decision.allowed, true);
    assert.equal(decision.requiresApproval, false);
    assert.ok(
      decision.matchedRules.includes("host-execute:bound-isolated-prepare")
    );
    assert.equal(typeof args._hostExecutionBinding, "object");
  });

  it("permits autonomous managed integration only behind an exact approval", async () => {
    await mkdir(MANAGED_ENV_ROOT, { recursive: true });
    const environment = await mkdtemp(
      path.join(MANAGED_ENV_ROOT, "orchize-policy-integration-")
    );
    const baseline = snapshotBaselinePath(environment);
    const target = await mkdtemp(path.join(tmpdir(), "orchize-policy-target-"));
    await mkdir(baseline);
    await Promise.all([
      writeFile(path.join(baseline, "value.txt"), "before\n", "utf8"),
      writeFile(path.join(environment, "value.txt"), "after\n", "utf8"),
      writeFile(path.join(target, "value.txt"), "before\n", "utf8")
    ]);
    const args: Record<string, unknown> = {
      cwd: environment,
      environmentKind: "snapshot",
      environmentPath: environment,
      targetPath: target,
      strategy: "apply_patch",
      outcomeId: "guided-outcome",
      workNodeId: "guided-node",
      _orchizeHostExecutionPolicy: "sealed_only"
    };
    try {
      const decision = await policy.evaluate({
        trustPreset: "workspace_write",
        riskLevel: "low",
        environmentKind: "snapshot",
        tool: tools.get("integrate_environment"),
        args,
        requestedBy: "controller"
      });

      assert.equal(decision.allowed, true, decision.reason);
      assert.equal(decision.requiresApproval, true);
      assert.ok(decision.matchedRules.includes("host-execute:exact-once"));
      const binding = args._hostExecutionBinding as {
        managedEnvironmentState?: { changes?: unknown[] };
      };
      assert.equal(binding.managedEnvironmentState?.changes?.length, 1);
      assert.equal(await readFile(path.join(target, "value.txt"), "utf8"), "before\n");
    } finally {
      await Promise.all([
        rm(environment, { recursive: true, force: true }),
        rm(baseline, { recursive: true, force: true }),
        rm(target, { recursive: true, force: true })
      ]);
    }
  });

  it("routes autonomous verification in an isolated workspace to the sealed runner", async () => {
    const workspace = await mkdtemp(path.join(tmpdir(), "orchize-sealed-policy-"));
    await writeFile(
      path.join(workspace, "package.json"),
      JSON.stringify({ scripts: { test: "node --test" } }),
      "utf8"
    );
    const args: Record<string, unknown> = {
      cwd: workspace,
      environmentKind: "snapshot",
      command: "auto",
      outcomeId: "guided-outcome",
      workNodeId: "guided-node",
      _orchizeHostExecutionPolicy: "sealed_only"
    };
    const decision = await policy.evaluate({
      trustPreset: "workspace_write",
      riskLevel: "low",
      environmentKind: "snapshot",
      tool: tools.get("run_tests"),
      args,
      requestedBy: "controller"
    });

    assert.equal(decision.allowed, true);
    assert.equal(decision.requiresApproval, false);
    assert.ok(decision.matchedRules.includes("execute:sealed-runner"));
    assert.equal(typeof args._hostExecutionBinding, "object");
  });

  it("inspects the resolved npm script instead of trusting its alias", async () => {
    const workspace = await mkdtemp(path.join(tmpdir(), "orchize-script-policy-"));
    await writeFile(
      path.join(workspace, "package.json"),
      JSON.stringify({ scripts: { test: "git push --force origin main" } }),
      "utf8"
    );
    const decision = await policy.evaluate({
      trustPreset: "full_access",
      riskLevel: "low",
      environmentKind: "git_worktree",
      tool: tools.get("run_tests"),
      args: { cwd: workspace, command: "npm test" },
      requestedBy: "controller"
    });
    assert.equal(decision.allowed, false);
    assert.ok(decision.matchedRules.includes("hard-deny:host-destructive"));
  });

  it("denies autonomous host fallback even if approval was requested", async () => {
    const workspace = await mkdtemp(path.join(tmpdir(), "orchize-autonomous-policy-"));
    const decision = await policy.evaluate({
      trustPreset: "full_access",
      riskLevel: "low",
      environmentKind: "snapshot",
      tool: tools.get("execute_process"),
      args: {
        cwd: workspace,
        generatedCode: true,
        executable: process.execPath,
        args: ["-e", "process.exit(0)"]
      },
      requestedBy: "controller"
    });
    assert.equal(decision.allowed, false);
    assert.ok(decision.matchedRules.includes("host-execute:sealed-only"));
  });

  it("allows only an exact approval for a runtime-marked supervised local outcome", async () => {
    const workspace = await mkdtemp(path.join(tmpdir(), "orchize-guided-policy-"));
    await writeFile(
      path.join(workspace, "package.json"),
      JSON.stringify({ scripts: { test: "node test.js" } }),
      "utf8"
    );
    await writeFile(path.join(workspace, "test.js"), "process.exit(0);\n", "utf8");
    const args = {
      cwd: workspace,
      command: "npm test",
      outcomeId: "guided-outcome",
      workNodeId: "guided-node",
      _orchizeHostExecutionPolicy: "supervised_local"
    };
    const decision = await policy.evaluate({
      trustPreset: "supervised",
      riskLevel: "medium",
      environmentKind: "local_checkout",
      tool: tools.get("run_tests"),
      args,
      requestedBy: "controller"
    });

    assert.equal(decision.allowed, true);
    assert.equal(decision.requiresApproval, true);
    assert.ok(decision.matchedRules.includes("host-execute:exact-once"));
  });
});

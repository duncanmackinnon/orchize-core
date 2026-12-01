import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rm,
  symlink,
  writeFile
} from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import type { ToolRequest } from "@orchize/contracts";
import {
  LocalToolExecutor,
  resolveProjectCommand
} from "./local-tool-executor.js";
import { LocalPolicyProvider } from "../policy/policy-engine.js";
import { ToolRegistry } from "./tool-registry.js";
import { captureManagedIntegrationPlan, managedIntegrationPreview, snapshotBaselinePath } from "../execution/managed-environment-state.js";

describe("LocalToolExecutor search_workspace", () => {
  it("supports a safe directory scope and pipe-separated alternatives", async () => {
    const workspace = await mkdtemp(path.join(tmpdir(), "orchize-search-"));
    const routerSource = path.join(workspace, "packages", "router", "src");
    await mkdir(routerSource, { recursive: true });
    await mkdir(path.join(workspace, "unrelated"), { recursive: true });
    await writeFile(
      path.join(routerSource, "metrics.ts"),
      "export const optimizationSavings = 'capability per dollar';\n",
      "utf8"
    );
    await writeFile(
      path.join(workspace, "unrelated", "private.ts"),
      "export const metrics = 'outside the requested scope';\n",
      "utf8"
    );
    const executor = new LocalToolExecutor();

    const result = await executor.execute(
      request(workspace, {
        query: "optimization|savings|metrics",
        path: "packages/router/src"
      })
    );

    assert.match(result.output, /packages[\\/]router[\\/]src[\\/]metrics\.ts:1/);
    assert.doesNotMatch(result.output, /unrelated/);
  });

  it("blocks scoped searches that escape the workspace", async () => {
    const workspace = await mkdtemp(path.join(tmpdir(), "orchize-search-boundary-"));
    const executor = new LocalToolExecutor();

    await assert.rejects(
      executor.execute(
        request(workspace, {
          query: "secret",
          path: ".."
        })
      ),
      /escapes the active execution environment/
    );
  });

  it("rejects junction escapes for reads and writes", async (context) => {
    const parent = await mkdtemp(path.join(tmpdir(), "orchize-junction-boundary-"));
    const workspace = path.join(parent, "workspace");
    const outside = path.join(parent, "outside");
    await Promise.all([mkdir(workspace), mkdir(outside)]);
    await writeFile(path.join(outside, "secret.txt"), "outside", "utf8");
    try {
      await symlink(outside, path.join(workspace, "escape"), "junction");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "EPERM") {
        context.skip("This host does not permit creating a test junction.");
        return;
      }
      throw error;
    }
    const executor = new LocalToolExecutor();
    await assert.rejects(
      executor.execute({
        ...request(workspace, {}),
        tool: "read_file",
        args: {
          cwd: workspace,
          environmentKind: "local_checkout",
          path: "escape/secret.txt"
        }
      }),
      /real path escapes|symbolic link|junction/i
    );
    await assert.rejects(
      executor.execute({
        ...request(workspace, {}),
        tool: "write_file",
        trustPreset: "supervised",
        requiresApproval: true,
        args: {
          cwd: workspace,
          environmentKind: "local_checkout",
          path: "escape/created.txt",
          content: "must not escape"
        }
      }),
      /symbolic link|junction|real path escapes/i
    );
    await assert.rejects(
      executor.execute({
        ...request(workspace, {}),
        tool: "apply_diff",
        trustPreset: "supervised",
        requiresApproval: true,
        args: {
          cwd: workspace,
          environmentKind: "local_checkout",
          diff:
            "--- a/escape/secret.txt\n+++ b/escape/secret.txt\n@@ -1 +1 @@\n-outside\n+changed\n"
        }
      }),
      /real path escapes|symbolic link|junction/i
    );
  });
});

describe("LocalToolExecutor process control", () => {
  it("recounts incorrect generated hunk lengths while still rejecting mismatched source context", async () => {
    const workspace = await mkdtemp(path.join(tmpdir(), "orchize-recount-"));
    try {
      await writeFile(path.join(workspace, "index.html"), "<main>\nold page\n</main>\n", "utf8");
      const executor = new LocalToolExecutor();
      const patch = (oldText: string) => ({
        ...request(workspace, {}), tool: "apply_diff" as const, trustPreset: "supervised" as const, requiresApproval: true,
        args: { cwd: workspace, environmentKind: "local_checkout", diff:
          `--- a/index.html\n+++ b/index.html\n@@ -1,17 +1,34 @@\n <main>\n-${oldText}\n+new page\n+interactive content\n </main>\n` }
      });
      await assert.rejects(executor.execute(patch("unrelated source")), /git apply failed/);
      assert.equal(await readFile(path.join(workspace, "index.html"), "utf8"), "<main>\nold page\n</main>\n");
      await executor.execute(patch("old page"));
      assert.equal((await readFile(path.join(workspace, "index.html"), "utf8")).replace(/\r\n/g, "\n"), "<main>\nnew page\ninteractive content\n</main>\n");
    } finally {
      await rm(workspace, { recursive: true, force: true });
    }
  });

  it("prepares a hash-bound isolated snapshot without a human approval", async () => {
    const workspace = await mkdtemp(path.join(tmpdir(), "orchize-snapshot-source-"));
    await writeFile(path.join(workspace, "source.txt"), "immutable source\n", "utf8");
    const args: Record<string, unknown> = {
      cwd: workspace,
      environmentKind: "snapshot",
      kind: "snapshot",
      runId: "automatic-benchmark-snapshot"
    };
    const policy = new LocalPolicyProvider();
    const decision = await policy.evaluate({
      trustPreset: "workspace_write",
      riskLevel: "low",
      environmentKind: "snapshot",
      tool: new ToolRegistry().get("prepare_environment"),
      args,
      requestedBy: "controller"
    });
    assert.equal(decision.allowed, true);
    assert.equal(decision.requiresApproval, false);

    const result = await new LocalToolExecutor().execute({
      ...request(workspace, {}),
      id: "automatic-snapshot-request",
      tool: "prepare_environment",
      args,
      summary: "Prepare isolated benchmark snapshot",
      riskLevel: "low",
      trustPreset: "workspace_write",
      requiresApproval: false
    });
    const workingPath = String(result.metadata?.workingPath ?? "");
    assert.ok(workingPath);
    try {
      assert.notEqual(path.resolve(workingPath), path.resolve(workspace));
    } finally {
      await Promise.all([
        rm(workingPath, { recursive: true, force: true }),
        rm(snapshotBaselinePath(workingPath), { recursive: true, force: true })
      ]);
    }
  });

  it("integrates an exact approved snapshot change into the source workspace", async () => {
    const workspace = await mkdtemp(path.join(tmpdir(), "orchize-snapshot-integrate-"));
    await writeFile(path.join(workspace, "value.txt"), "before\n", "utf8");
    const executor = new LocalToolExecutor();
    const prepareArgs: Record<string, unknown> = {
      cwd: workspace,
      environmentKind: "snapshot",
      kind: "snapshot",
      runId: `snapshot-integration-${Date.now()}`,
      outcomeId: "integration-outcome",
      workNodeId: "integration-node",
      _orchizeHostExecutionPolicy: "sealed_only"
    };
    const prepareDecision = await new LocalPolicyProvider().evaluate({
      trustPreset: "workspace_write",
      riskLevel: "low",
      environmentKind: "snapshot",
      tool: new ToolRegistry().get("prepare_environment"),
      args: prepareArgs,
      requestedBy: "controller"
    });
    assert.equal(prepareDecision.allowed, true, prepareDecision.reason);
    const prepared = await executor.execute({
      ...request(workspace, {}),
      id: "snapshot-prepare-integration",
      tool: "prepare_environment",
      args: prepareArgs,
      summary: "Prepare an isolated snapshot",
      trustPreset: "workspace_write",
      requiresApproval: false
    });
    const environmentPath = String(prepared.metadata?.workingPath ?? "");
    try {
      await writeFile(path.join(environmentPath, "value.txt"), "after\n", "utf8");
      const proposed = await captureManagedIntegrationPlan(environmentPath, workspace, "snapshot");
      assert.equal(await managedIntegrationPreview(proposed.state), "diff --git a/value.txt b/value.txt\n--- a/value.txt\n+++ b/value.txt\n@@ -1,1 +1,1 @@\n-before\n+after\n");
      await writeFile(path.join(environmentPath, "value.txt"), "changed after review\n");
      await assert.rejects(() => managedIntegrationPreview(proposed.state), /changed before review/);
      await writeFile(path.join(environmentPath, "value.txt"), "after\n");
      const integrationArgs: Record<string, unknown> = {
        cwd: environmentPath,
        environmentKind: "snapshot",
        environmentPath,
        targetPath: workspace,
        strategy: "apply_patch",
        outcomeId: "integration-outcome",
        workNodeId: "integration-node",
        _orchizeHostExecutionPolicy: "sealed_only"
      };
      const decision = await new LocalPolicyProvider().evaluate({
        trustPreset: "workspace_write",
        riskLevel: "low",
        environmentKind: "snapshot",
        tool: new ToolRegistry().get("integrate_environment"),
        args: integrationArgs,
        requestedBy: "controller"
      });
      assert.equal(decision.allowed, true, decision.reason);
      assert.equal(decision.requiresApproval, true);

      const result = await executor.execute({
        ...request(environmentPath, {}),
        id: "snapshot-integrate-request",
        tool: "integrate_environment",
        args: integrationArgs,
        summary: "Integrate the exact verified snapshot",
        trustPreset: "workspace_write",
        requiresApproval: true
      });

      assert.equal(await readFile(path.join(workspace, "value.txt"), "utf8"), "after\n");
      assert.deepEqual(result.metadata?.changedFiles, ["value.txt"]);
      assert.equal(result.metadata?.approvalBound, true);
      assert.equal(result.metadata?.rollbackProtected, true);
    } finally {
      await Promise.all([
        rm(environmentPath, { recursive: true, force: true }),
        rm(snapshotBaselinePath(environmentPath), { recursive: true, force: true }),
        rm(workspace, { recursive: true, force: true })
      ]);
    }
  });

  it("invalidates snapshot integration approval when the destination changes", async () => {
    const workspace = await mkdtemp(path.join(tmpdir(), "orchize-snapshot-conflict-"));
    await writeFile(path.join(workspace, "value.txt"), "before\n", "utf8");
    const executor = new LocalToolExecutor();
    const prepareArgs: Record<string, unknown> = {
      cwd: workspace,
      environmentKind: "snapshot",
      kind: "snapshot",
      runId: `snapshot-conflict-${Date.now()}`,
      outcomeId: "conflict-outcome",
      _orchizeHostExecutionPolicy: "sealed_only"
    };
    await new LocalPolicyProvider().evaluate({
      trustPreset: "workspace_write",
      riskLevel: "low",
      environmentKind: "snapshot",
      tool: new ToolRegistry().get("prepare_environment"),
      args: prepareArgs,
      requestedBy: "controller"
    });
    const prepared = await executor.execute({
      ...request(workspace, {}),
      tool: "prepare_environment",
      args: prepareArgs,
      trustPreset: "workspace_write",
      requiresApproval: false
    });
    const environmentPath = String(prepared.metadata?.workingPath ?? "");
    try {
      await writeFile(path.join(environmentPath, "value.txt"), "agent edit\n", "utf8");
      const integrationArgs: Record<string, unknown> = {
        cwd: environmentPath,
        environmentKind: "snapshot",
        environmentPath,
        targetPath: workspace,
        strategy: "apply_patch",
        outcomeId: "conflict-outcome",
        _orchizeHostExecutionPolicy: "sealed_only"
      };
      const decision = await new LocalPolicyProvider().evaluate({
        trustPreset: "workspace_write",
        riskLevel: "low",
        environmentKind: "snapshot",
        tool: new ToolRegistry().get("integrate_environment"),
        args: integrationArgs,
        requestedBy: "controller"
      });
      assert.equal(decision.allowed, true, decision.reason);
      await writeFile(path.join(workspace, "value.txt"), "user edit\n", "utf8");

      await assert.rejects(
        executor.execute({
          ...request(environmentPath, {}),
          tool: "integrate_environment",
          args: integrationArgs,
          trustPreset: "workspace_write",
          requiresApproval: true
        }),
        /changed after|project changed|without overwriting/i
      );
      assert.equal(await readFile(path.join(workspace, "value.txt"), "utf8"), "user edit\n");
    } finally {
      await Promise.all([
        rm(environmentPath, { recursive: true, force: true }),
        rm(snapshotBaselinePath(environmentPath), { recursive: true, force: true }),
        rm(workspace, { recursive: true, force: true })
      ]);
    }
  });

  it("terminates an active process when the run is cancelled", async () => {
    const workspace = await mkdtemp(path.join(tmpdir(), "orchize-cancel-process-"));
    const executor = new LocalToolExecutor();
    const controller = new AbortController();
    const pending = executor.execute(
      await approvedHostRequest({
        ...request(workspace, {}),
        id: "process-request",
        tool: "execute_process",
        args: {
          cwd: workspace,
          environmentKind: "local_checkout",
          executable: process.execPath,
          args: ["-e", "setTimeout(() => {}, 10000)"],
          timeoutMs: 10_000
        },
        summary: "Run a cancellable process",
        riskLevel: "high",
        trustPreset: "supervised",
        requiresApproval: true
      }),
      controller.signal
    );

    setTimeout(() => controller.abort(), 50);
    await assert.rejects(pending, /process cancelled/i);
  });

  it("turns a development server command into a bounded startup probe", async () => {
    const workspace = await mkdtemp(path.join(tmpdir(), "orchize-server-probe-"));
    const executor = new LocalToolExecutor();
    const startedAt = Date.now();

    const result = await executor.execute(await approvedHostRequest({
      ...request(workspace, {}),
      id: "server-probe-request",
      tool: "run_build",
      args: {
        cwd: workspace,
        environmentKind: "local_checkout",
        executable: process.execPath,
        args: [
          "-e",
          "console.error(' * Running on http://127.0.0.1:5000'); setInterval(() => {}, 10000)"
        ]
      },
      summary: "Probe a development server",
      riskLevel: "high",
      trustPreset: "supervised",
      requiresApproval: false
    }));

    assert.equal(result.ok, true);
    assert.equal(result.metadata?.startupConfirmed, true);
    assert.match(result.output, /confirmed the development server became ready/i);
    // This can share a constrained Windows laptop with a local inference
    // server. Keep the assertion well below the 45s startup timeout without
    // assuming the child process is scheduled within five seconds.
    assert.ok(Date.now() - startedAt < 30_000);
  });

  it("still waits for an ordinary finite build command to exit", async () => {
    const workspace = await mkdtemp(path.join(tmpdir(), "orchize-finite-build-"));
    const executor = new LocalToolExecutor();

    const result = await executor.execute(await approvedHostRequest({
      ...request(workspace, {}),
      id: "finite-build-request",
      tool: "run_build",
      args: {
        cwd: workspace,
        environmentKind: "local_checkout",
        executable: process.execPath,
        args: ["-e", "console.log('build complete')"]
      },
      summary: "Run a finite build",
      riskLevel: "high",
      trustPreset: "supervised",
      requiresApproval: false
    }));

    assert.equal(result.ok, true);
    assert.equal(result.metadata?.startupConfirmed, false);
    assert.match(result.output, /build complete/);
  });

  it("preserves explicit test arguments supplied alongside command", async () => {
    const workspace = await mkdtemp(path.join(tmpdir(), "orchize-test-args-"));
    const executor = new LocalToolExecutor();

    const result = await executor.execute(await approvedHostRequest({
      ...request(workspace, {}),
      id: "test-args-request",
      tool: "run_tests",
      args: {
        cwd: workspace,
        environmentKind: "local_checkout",
        command: process.execPath,
        args: ["-e", "console.log('explicit test arguments preserved')"]
      },
      summary: "Run tests with explicit arguments",
      riskLevel: "high",
      trustPreset: "supervised",
      requiresApproval: false
    }));

    assert.equal(result.ok, true);
    assert.match(result.output, /explicit test arguments preserved/);
  });

  it("normalizes conflicting pytest fields without opening interactive Python", async () => {
    const workspace = await mkdtemp(path.join(tmpdir(), "orchize-pytest-normalize-"));
    const resolved = await resolveProjectCommand(
      {
        ...request(workspace, {}),
        tool: "run_tests",
        args: {
          cwd: workspace,
          environmentKind: "local_checkout",
          command: "pytest",
          executable: "python",
          args: ["-v"]
        }
      },
      workspace
    );

    assert.deepEqual(resolved, {
      executable: "python",
      args: ["-m", "pytest", "-v"]
    });
  });

  it("detects Python tests without requiring pyproject.toml", async () => {
    const workspace = await mkdtemp(path.join(tmpdir(), "orchize-python-tests-"));
    await mkdir(path.join(workspace, "tests"), { recursive: true });
    await writeFile(path.join(workspace, "tests", "test_app.py"), "def test_app(): pass\n");

    const resolved = await resolveProjectCommand(
      {
        ...request(workspace, {}),
        tool: "run_tests",
        args: {
          cwd: workspace,
          environmentKind: "local_checkout",
          command: "auto"
        }
      },
      workspace
    );

    assert.deepEqual(resolved, {
      executable: "python",
      args: ["-m", "pytest"]
    });
  });

  it("returns missing test configuration as nonfatal evidence", async () => {
    const workspace = await mkdtemp(path.join(tmpdir(), "orchize-no-tests-"));
    const executor = new LocalToolExecutor();
    const result = await executor.execute({
      ...request(workspace, {}),
      id: "missing-tests-request",
      tool: "run_tests",
      args: {
        cwd: workspace,
        environmentKind: "local_checkout",
        command: "auto"
      },
      summary: "Detect tests",
      riskLevel: "low",
      trustPreset: "supervised",
      requiresApproval: false
    });

    assert.equal(result.ok, true);
    assert.equal(result.metadata?.verificationAvailable, false);
    assert.match(result.output, /not a failed test or a model limitation/i);
  });

  it("executes autonomous isolated tests through the sealed runner without host fallback", async () => {
    const workspace = await mkdtemp(path.join(tmpdir(), "orchize-sealed-tests-"));
    await writeFile(
      path.join(workspace, "package.json"),
      JSON.stringify({ scripts: { test: "node --test" } }),
      "utf8"
    );
    const executor = new LocalToolExecutor();
    let received:
      | { workspace: string; command: { executable: string; args: string[] } }
      | undefined;
    executor.setSealedCommandExecutor(async (input) => {
      received = input;
      return { output: "sealed tests passed", exitCode: 0 };
    });
    const args: Record<string, unknown> = {
      cwd: workspace,
      environmentKind: "snapshot",
      command: "auto",
      outcomeId: "guided-outcome",
      workNodeId: "guided-node",
      _orchizeHostExecutionPolicy: "sealed_only"
    };
    const decision = await new LocalPolicyProvider().evaluate({
      trustPreset: "workspace_write",
      riskLevel: "low",
      environmentKind: "snapshot",
      tool: new ToolRegistry().get("run_tests"),
      args,
      requestedBy: "controller"
    });
    assert.equal(decision.allowed, true, decision.reason);
    assert.equal(decision.requiresApproval, false);

    const result = await executor.execute({
      ...request(workspace, {}),
      id: "sealed-test-request",
      tool: "run_tests",
      args,
      summary: "Run tests in the sealed environment",
      riskLevel: "low",
      trustPreset: "workspace_write",
      requiresApproval: false
    });

    assert.equal(path.resolve(received?.workspace ?? ""), await realpath(workspace));
    assert.match(received?.command.executable ?? "", /npm(?:\.cmd)?$/i);
    assert.deepEqual(received?.command.args, ["test"]);
    assert.equal(result.metadata?.executionBoundary, "sealed_runner");
    assert.equal(result.metadata?.network, "disabled");
    assert.match(result.output, /sealed tests passed/);
  });

  it("refuses host execution without its exact approval binding", async () => {
    const workspace = await mkdtemp(path.join(tmpdir(), "orchize-unbound-process-"));
    const executor = new LocalToolExecutor();
    await assert.rejects(
      executor.execute({
        ...request(workspace, {}),
        tool: "execute_process",
        requiresApproval: true,
        args: {
          cwd: workspace,
          environmentKind: "local_checkout",
          executable: process.execPath,
          args: ["-e", "process.exit(0)"]
        }
      }),
      /missing its executable and script binding/i
    );
  });

  it("invalidates approval when a bound package manifest changes", async () => {
    const workspace = await mkdtemp(path.join(tmpdir(), "orchize-stale-process-"));
    const packagePath = path.join(workspace, "package.json");
    await writeFile(
      packagePath,
      JSON.stringify({ scripts: { test: "node --test" } }),
      "utf8"
    );
    const approved = await approvedHostRequest({
      ...request(workspace, {}),
      tool: "run_tests",
      trustPreset: "supervised",
      args: {
        cwd: workspace,
        environmentKind: "local_checkout",
        command: "auto"
      }
    });
    await writeFile(
      packagePath,
      JSON.stringify({ scripts: { test: "node --test changed.test.js" } }),
      "utf8"
    );
    await assert.rejects(
      new LocalToolExecutor().execute(approved),
      /changed after approval/i
    );
  });

  it("never host-runs generated or autonomous code", async () => {
    const workspace = await mkdtemp(path.join(tmpdir(), "orchize-generated-process-"));
    const candidate: ToolRequest = {
      ...request(workspace, {}),
      tool: "execute_process",
      requiresApproval: true,
      args: {
        cwd: workspace,
        environmentKind: "snapshot",
        generatedCode: true,
        executable: process.execPath,
        args: ["-e", "process.exit(0)"]
      }
    };
    await assert.rejects(
      new LocalToolExecutor().execute(candidate),
      /sealed runner|no fallback/i
    );
  });
});

async function approvedHostRequest(input: ToolRequest): Promise<ToolRequest> {
  const policy = new LocalPolicyProvider();
  const decision = await policy.evaluate({
    trustPreset: input.trustPreset ?? "supervised",
    riskLevel: input.riskLevel,
    environmentKind:
      input.args.environmentKind === "git_worktree"
        ? "git_worktree"
        : input.args.environmentKind === "snapshot"
          ? "snapshot"
          : "local_checkout",
    tool: new ToolRegistry().get(input.tool),
    args: input.args,
    requestedBy: input.requestedBy ?? "controller"
  });
  assert.equal(decision.allowed, true, decision.reason);
  assert.equal(decision.requiresApproval, true);
  return { ...input, requiresApproval: true };
}

function request(
  workspace: string,
  args: Record<string, unknown>
): ToolRequest {
  return {
    id: "search-request",
    taskId: "search-task",
    runId: "search-task",
    requestedBy: "controller",
    tool: "search_workspace",
    args: {
      ...args,
      cwd: workspace,
      environmentKind: "local_checkout"
    },
    summary: "Search the workspace",
    riskLevel: "low",
    trustPreset: "read_only",
    requiresApproval: false,
    createdAt: new Date().toISOString()
  };
}

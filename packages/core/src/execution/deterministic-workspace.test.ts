import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import type { ToolRequest } from "@orchize/contracts";
import type { RouterConfig } from "../config.js";
import type { ModelProvider } from "../providers/model-provider.js";
import { RouterRuntime } from "../runtime/router-runtime.js";
import { TelemetryStore } from "../telemetry/telemetry-store.js";
import {
  DETERMINISTIC_WORKSPACE_LIMITS,
  executeDeterministicWorkspaceRequest,
  prepareDeterministicOneLineEdit,
  recognizeDeterministicWorkspaceRequest
} from "./deterministic-workspace.js";

function request(workspace: string): ToolRequest {
  return { id: "read", runId: "run", taskId: "run", tool: "search_workspace", args: { cwd: workspace }, summary: "Test read", riskLevel: "low", trustPreset: "read_only", requiresApproval: false, requestedBy: "controller", createdAt: new Date().toISOString() };
}

describe("deterministic workspace fast path", () => {
  it("recognizes only whole requests and preserves JSON-quoted literals and supported constraints", () => {
    const literal = '  left|Right.* "quoted"  ';
    assert.deepEqual(recognizeDeterministicWorkspaceRequest(`Find exact literal ${JSON.stringify(literal)} in workspace directory "src". Do not modify files. Do not use a model.`), { kind: "exact_literal", literal, directory: "src" });
    assert.deepEqual(recognizeDeterministicWorkspaceRequest('Locate the file "src/example.ts" in the workspace.'), { kind: "locate_file", filename: "src/example.ts", directory: undefined });
    for (const prompt of [
      'Find file "a.ts" in workspace and summarize it.',
      'Find exact literal "hello" in workspace. Return only JSON.',
      'Find exact literal "" in workspace.',
      'Find exact literal "a\\nb" in workspace.',
      'Find file "../a.ts" in workspace.',
      'Find file "C:\\a.ts" in workspace.',
      'Find file ".env" in workspace.',
      'Find exact literal "x" in workspace directory "../outside".',
      'Find exact literal "x" in workspace. Delete matching files.',
      'Run rg "x" in workspace.',
      'Find all interesting source files.'
    ]) assert.equal(recognizeDeterministicWorkspaceRequest(prompt), undefined, prompt);
  });

  it("searches exact case-sensitive text, including spaces and pipes, with source attribution", async () => {
    const workspace = await mkdtemp(path.join(tmpdir(), "orchize-exact-search-"));
    await mkdir(path.join(workspace, "src"));
    const literal = "  left|Right.*  ";
    await writeFile(path.join(workspace, "src", "sample.ts"), `first\nconst s = '${literal}';\nleft\nRight.*\n  left|right.*  \n`);
    await writeFile(path.join(workspace, "outside.ts"), literal);
    const result = await executeDeterministicWorkspaceRequest({ kind: "exact_literal", literal, directory: "src" }, request(workspace));
    const matches = result.metadata!.matches as Array<Record<string, unknown>>;
    assert.equal(matches.length, 1);
    assert.equal(matches[0]!.file, "src/sample.ts");
    assert.equal(matches[0]!.line, 2);
    assert.ok(String(matches[0]!.snippet).includes(literal));
    assert.match(String(matches[0]!.sourceSha256), /^[a-f0-9]{64}$/);
    assert.deepEqual(result.metadata!.query, { kind: "exact_literal", literal, directory: "src" });
    assert.equal(result.metadata!.modelCalls, 0);
    assert.doesNotMatch(result.output, /outside\.ts/);
  });

  it("locates exact filenames or scoped relative paths without reading file contents", async () => {
    const workspace = await mkdtemp(path.join(tmpdir(), "orchize-file-lookup-"));
    await mkdir(path.join(workspace, "src"));
    await writeFile(path.join(workspace, "src", "a.ts"), "content never needed");
    await writeFile(path.join(workspace, "src", "a.ts.bak"), "not an exact filename");
    const result = await executeDeterministicWorkspaceRequest({ kind: "locate_file", filename: "src/a.ts" }, request(workspace));
    assert.deepEqual(result.metadata!.matches, [{ file: "src/a.ts" }]);
    assert.equal(result.metadata!.bytesRead, 0);
    assert.doesNotMatch(result.output, /content never needed/);
  });

  it("bounds results and discloses exclusions instead of claiming exhaustive absence", async () => {
    const workspace = await mkdtemp(path.join(tmpdir(), "orchize-search-bounds-"));
    await mkdir(path.join(workspace, "node_modules"));
    await writeFile(path.join(workspace, "node_modules", "hidden.ts"), "ONLY_EXCLUDED");
    await writeFile(path.join(workspace, ".env"), "ONLY_EXCLUDED");
    await writeFile(path.join(workspace, "many.ts"), Array.from({ length: 140 }, () => "MATCH").join("\n"));
    const bounded = await executeDeterministicWorkspaceRequest({ kind: "exact_literal", literal: "MATCH" }, request(workspace));
    assert.equal((bounded.metadata!.matches as unknown[]).length, DETERMINISTIC_WORKSPACE_LIMITS.matches);
    assert.deepEqual(bounded.metadata!.stoppedAt, ["match_limit"]);
    assert.ok(bounded.output.length < 30_000);
    assert.match(bounded.output, /additional matches may exist/);
    const none = await executeDeterministicWorkspaceRequest({ kind: "exact_literal", literal: "ONLY_EXCLUDED" }, request(workspace));
    assert.deepEqual(none.metadata!.matches, []);
    assert.equal(none.metadata!.exhaustive, false);
    assert.match(none.output, /No matches were found in the inspected eligible files/);
    assert.match(none.output, /not an exhaustive search/);
  });

  it("does not traverse links outside the workspace and honors cancellation", async (context) => {
    const parent = await mkdtemp(path.join(tmpdir(), "orchize-search-link-"));
    const workspace = path.join(parent, "workspace"), outside = path.join(parent, "outside");
    await mkdir(workspace); await mkdir(outside);
    await writeFile(path.join(outside, "outside.ts"), "OUTSIDE_ONLY");
    try { await symlink(outside, path.join(workspace, "escape"), "junction"); }
    catch (error) { if ((error as NodeJS.ErrnoException).code === "EPERM") { context.skip("Host cannot create test links."); return; } throw error; }
    const result = await executeDeterministicWorkspaceRequest({ kind: "exact_literal", literal: "OUTSIDE_ONLY" }, request(workspace));
    assert.deepEqual(result.metadata!.matches, []);
    assert.equal((result.metadata!.excluded as Record<string, number>).links, 1);
    await assert.rejects(executeDeterministicWorkspaceRequest({ kind: "exact_literal", literal: "OUTSIDE_ONLY", directory: "escape" }, request(workspace)), /without links/);
    const controller = new AbortController(); controller.abort();
    await assert.rejects(executeDeterministicWorkspaceRequest({ kind: "locate_file", filename: "a.ts" }, request(workspace), controller.signal), /paused or cancelled/);
  });

  it("recognizes and prepares unambiguous single-line exact replacements and falls back on 0 or >1 matches", async () => {
    assert.deepEqual(
      recognizeDeterministicWorkspaceRequest(
        'Replace exact text "const TAX_RATE = 0.07;" with "const TAX_RATE = 0.08;" in workspace file "src/tax.ts". Do not use a model.'
      ),
      {
        kind: "replace_exact_one_liner",
        file: "src/tax.ts",
        target: "const TAX_RATE = 0.07;",
        replacement: "const TAX_RATE = 0.08;"
      }
    );
    for (const invalid of [
      'Replace exact text "same" with "same" in file "src/tax.ts".',
      'Replace exact text "line1\\nline2" with "line1" in file "src/tax.ts".',
      'Replace exact text "secret" with "new" in file ".env".',
      'Replace exact text "a" with "b" in file "../outside.ts".',
      'Replace exact text "a" with "b" in file "src/tax.ts" and refactor callers.'
    ]) {
      assert.equal(recognizeDeterministicWorkspaceRequest(invalid), undefined, invalid);
    }

    const workspace = await mkdtemp(path.join(tmpdir(), "orchize-one-liner-"));
    await mkdir(path.join(workspace, "src"));
    const targetFile = path.join(workspace, "src", "tax.ts");
    const original = "export const HEADER = 'Tax';\nexport const TAX_RATE = 0.07;\n";
    await writeFile(targetFile, original, "utf8");

    const singleMatch = await prepareDeterministicOneLineEdit(
      {
        kind: "replace_exact_one_liner",
        file: "src/tax.ts",
        target: "export const TAX_RATE = 0.07;",
        replacement: "export const TAX_RATE = 0.08;"
      },
      workspace
    );
    assert.equal(singleMatch.unambiguous, true);
    if (singleMatch.unambiguous) {
      assert.equal(singleMatch.lineNumber, 2);
      assert.match(singleMatch.previewDiff, /-export const TAX_RATE = 0\.07;/);
      assert.match(singleMatch.previewDiff, /\+export const TAX_RATE = 0\.08;/);
      assert.notEqual(singleMatch.beforeSha256, singleMatch.afterSha256);
    }
    assert.equal(await readFile(targetFile, "utf8"), original, "preparation must not mutate disk");

    const zeroMatch = await prepareDeterministicOneLineEdit(
      {
        kind: "replace_exact_one_liner",
        file: "src/tax.ts",
        target: "MISSING_TOKEN",
        replacement: "NEW_TOKEN"
      },
      workspace
    );
    assert.equal(zeroMatch.unambiguous, false);
    assert.equal(zeroMatch.occurrences, 0);

    await writeFile(targetFile, "const v = 1;\nconst v = 1;\n", "utf8");
    const multiMatch = await prepareDeterministicOneLineEdit(
      {
        kind: "replace_exact_one_liner",
        file: "src/tax.ts",
        target: "const v = 1;",
        replacement: "const v = 2;"
      },
      workspace
    );
    assert.equal(multiMatch.unambiguous, false);
    assert.equal(multiMatch.occurrences, 2);
  });

  it("executes a single-occurrence one-line replacement in RouterRuntime with 0 model calls", async (t) => {
    const root = await mkdtemp(path.join(tmpdir(), "orchize-runtime-oneliner-"));
    const workspace = path.join(root, "ws");
    await mkdir(path.join(workspace, "src"), { recursive: true });
    const filePath = path.join(workspace, "src", "copy.ts");
    await writeFile(filePath, 'export const CTA = "Start free trial";\n', "utf8");

    const telemetry = await TelemetryStore.open(path.join(root, "telemetry.sqlite"));
    t.after(async () => {
      telemetry.close();
      await rm(root, { recursive: true, force: true });
    });

    let modelCalls = 0;
    const neverCalledProvider: ModelProvider = {
      id: "mock",
      isAvailable: () => true,
      listModels: async () => [],
      complete: async () => {
        modelCalls += 1;
        throw new Error("Deterministic one-liner should not invoke a model.");
      }
    };
    const cfg: RouterConfig = {
      host: "127.0.0.1",
      port: 0,
      mobileToken: "test",
      defaultProvider: "mock",
      dataDir: root,
      runtimeDir: root,
      mobileRoot: root,
      maxTaskBudgetUsd: 1,
      spendLimits: { dailyUsd: 5, monthlyUsd: 50 },
      models: { cheap: "m", mid: "m", frontier: "m", judge: "m" }
    };
    const runtime = new RouterRuntime(cfg, neverCalledProvider, [], telemetry);
    const created = await runtime.submitTask(
      'Replace exact text "Start free trial" with "Open in browser" in workspace file "src/copy.ts". Do not use a model.',
      {
        workspacePath: workspace,
        trustPreset: "workspace_write",
        environmentKind: "local_checkout"
      }
    );

    for (let i = 0; i < 40; i += 1) {
      const status = runtime.getRunDetails(created.id).run.status;
      if (
        status === "waiting_for_approval" ||
        status === "completed" ||
        status === "failed"
      ) {
        break;
      }
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    const pausedDetails = runtime.getRunDetails(created.id);
    assert.equal(pausedDetails.run.status, "waiting_for_approval");
    assert.equal(modelCalls, 0);
    assert.equal(
      await readFile(filePath, "utf8"),
      'export const CTA = "Start free trial";\n',
      "file must remain untouched before write approval"
    );
    const pendingApproval = runtime
      .getSnapshot()
      .approvals.find(
        (item) => item.taskId === created.id && item.status === "pending"
      );
    assert.ok(pendingApproval, "expected pending write_file approval");
    await runtime.decideApproval(pendingApproval.id, "approved", "once");

    for (let i = 0; i < 40; i += 1) {
      const status = runtime.getRunDetails(created.id).run.status;
      if (status === "completed" || status === "failed") break;
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    const details = runtime.getRunDetails(created.id);
    assert.equal(details.run.status, "completed");
    assert.equal(modelCalls, 0);
    assert.equal(details.run.inputTokens, 0);
    assert.equal(details.run.costUsd, 0);
    assert.equal(
      await readFile(filePath, "utf8"),
      'export const CTA = "Open in browser";\n'
    );
    assert.ok(
      telemetry
        .listRunEvents(created.id)
        .some((event) => event.type === "execution.deterministic_completed")
    );
  });
});

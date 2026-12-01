import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import type { RunEvent, ToolInvocation } from "@orchize/contracts";
import { TaskCompiler } from "../agent/task-compiler.js";
import { observeComplexityExpansion } from "../execution/step-routing-policy.js";
import { TieredTaskClassifier } from "../routing/system-one-classifier.js";
import { EffortEstimator } from "./effort-estimator.js";
import { probeWorkspaceTarget } from "./workspace-probe.js";

function writeFixtureFile(root: string, rel: string, content: string): void {
  const full = path.join(root, rel);
  mkdirSync(path.dirname(full), { recursive: true });
  writeFileSync(full, content, "utf8");
}

describe("workspace-probe: blast-radius grounding vs prompt-only routing", () => {
  it("routes identical prompt 'delete the ExportButton' as one_liner in a leaf workspace vs cross_module_refactor in a coupled codebase", async () => {
    const wsLeaf = mkdtempSync(path.join(tmpdir(), "orchize-probe-leaf-"));
    const wsCoupled = mkdtempSync(path.join(tmpdir(), "orchize-probe-coupled-"));
    try {
      // Workspace A: 1 dead leaf button, 0 imports, 0 tests, 0 API/state coupling
      writeFixtureFile(
        wsLeaf,
        "src/Toolbar.tsx",
        `export function Toolbar() {\n  return <div className="bar"><ExportButton label="CSV" /></div>;\n}\nfunction ExportButton({ label }: { label: string }) {\n  return <button type="button">{label}</button>;\n}\n`
      );

      // Workspace B: shared component imported across pages, stores, API routes, and tests
      writeFixtureFile(
        wsCoupled,
        "src/components/ExportButton.tsx",
        `import { dispatch } from "../state/exportStore";\nexport function ExportButton({ id }: { id: string }) {\n  return <button onClick={() => dispatch(id)}>Export</button>;\n}\n`
      );
      writeFixtureFile(
        wsCoupled,
        "src/pages/Dashboard.tsx",
        `import { ExportButton } from "../components/ExportButton";\nexport const Dashboard = () => <ExportButton id="dash" />;\n`
      );
      writeFixtureFile(
        wsCoupled,
        "src/pages/Reports.tsx",
        `import { ExportButton } from "../components/ExportButton";\nexport const Reports = () => <ExportButton id="rep" />;\n`
      );
      writeFixtureFile(
        wsCoupled,
        "src/state/exportStore.ts",
        `// Used by ExportButton and audit queue\nexport async function dispatch(id: string) {\n  return fetch("/api/export", { method: "POST", body: id });\n}\n`
      );
      writeFixtureFile(
        wsCoupled,
        "src/api/exportHandler.ts",
        `// Handles ExportButton API export triggers\nexport const EXPORT_ENDPOINT = "/api/export";\n`
      );
      writeFixtureFile(
        wsCoupled,
        "tests/export.test.tsx",
        `import { ExportButton } from "../src/components/ExportButton";\nexport const testEl = () => ExportButton;\n`
      );

      const prompt = "delete the ExportButton";
      const compiler = new TaskCompiler();
      const estimator = new EffortEstimator();
      const sys1 = new TieredTaskClassifier();

      const probeA = probeWorkspaceTarget(prompt, wsLeaf)!;
      const probeB = probeWorkspaceTarget(prompt, wsCoupled)!;

      assert.equal(probeA.estimatedBlastRadius, "one_liner");
      assert.equal(probeA.targetAmbiguity, "exact");
      assert.equal(probeA.resolvedFiles.length, 1);
      assert.equal(probeA.hasStateOrApiCoupling, false);

      assert.equal(probeB.estimatedBlastRadius, "cross_module_refactor");
      assert.ok(probeB.resolvedFiles.length >= 4);
      assert.ok(probeB.crossModuleCount >= 3);
      assert.equal(probeB.hasStateOrApiCoupling, true);
      assert.deepEqual(probeB.affectedTestFiles, ["tests/export.test.tsx"]);

      const specA = compiler.compile(prompt, {
        workspacePath: wsLeaf,
        targetProbe: probeA,
        requireConfirmationAboveAmbiguity: 1.1
      });
      const specB = compiler.compile(prompt, {
        workspacePath: wsCoupled,
        targetProbe: probeB,
        requireConfirmationAboveAmbiguity: 1.1
      });
      assert.equal(specA.expectedRepositoryScope, "file");
      assert.equal(specB.expectedRepositoryScope, "repository");

      const estA = estimator.estimate(prompt, specA, {
        fileCount: 1,
        languageCount: 1,
        manifestCount: 1,
        targetProbe: probeA
      });
      const estB = estimator.estimate(prompt, specB, {
        fileCount: 6,
        languageCount: 1,
        manifestCount: 1,
        targetProbe: probeB
      });

      assert.ok(
        estA.effortClass === "trivial" || estA.effortClass === "small",
        `expected leaf one-liner to be trivial/small, got ${estA.effortClass}`
      );
      assert.ok(
        estB.effortClass === "large" || estB.effortClass === "saga",
        `expected cross-module refactor to be large/saga, got ${estB.effortClass}`
      );
      assert.ok((estB.requiredPowerFloor ?? 0) > (estA.requiredPowerFloor ?? 0));
      assert.ok(estB.expectedToolCalls > estA.expectedToolCalls);
      assert.ok(estB.expectedTurns > estA.expectedTurns);

      const s1A = await sys1.classify(prompt, { targetProbe: probeA });
      const s1B = await sys1.classify(prompt, { targetProbe: probeB });
      assert.equal(s1A.difficulty.inferredDifficultyTier, "trivial");
      assert.equal(s1B.difficulty.inferredDifficultyTier, "frontier");
    } finally {
      rmSync(wsLeaf, { recursive: true, force: true });
      rmSync(wsCoupled, { recursive: true, force: true });
    }
  });

  it("flags bare deictic 'delete this button' with concrete candidate locations when multiple buttons exist", async () => {
    const ws = mkdtempSync(path.join(tmpdir(), "orchize-probe-deictic-"));
    try {
      writeFixtureFile(ws, "src/Header.tsx", `export const Header = () => <button>Save</button>;\n`);
      writeFixtureFile(ws, "src/Footer.tsx", `export const Footer = () => <button>Cancel</button>;\n`);

      const prompt = "delete this button";
      const probe = probeWorkspaceTarget(prompt, ws)!;
      assert.equal(probe.targetAmbiguity, "deictic_unresolved");
      assert.equal(probe.estimatedBlastRadius, "unresolved");
      assert.equal(probe.candidateSummary.length, 2);

      const spec = new TaskCompiler().compile(prompt, {
        workspacePath: ws,
        targetProbe: probe
      });
      assert.equal(spec.requiresConfirmation, true);
      assert.ok(spec.clarifications[0]?.options?.some((o) => o.includes("Header.tsx")));

      const sys1 = await new TieredTaskClassifier().classify(prompt, {
        targetProbe: probe
      });
      assert.equal(sys1.decisionTier, "tier2_advisor_disambiguation");
      assert.equal(sys1.requiresDisambiguation, true);
      assert.ok(sys1.candidateChoices?.some((c) => c.includes("Footer.tsx")));
    } finally {
      rmSync(ws, { recursive: true, force: true });
    }
  });

  it("escalates mid-run when a bounded one-liner expands across >=4 files and >=2 modules or fails cross-module checks", () => {
    const makeInv = (id: string, tool: ToolInvocation["tool"], p: string): ToolInvocation => ({
      id,
      runId: "run-1",
      stepId: id,
      tool,
      requestedBy: "controller",
      idempotencyKey: id,
      definitionVersion: 1,
      args: { path: p },
      createdAt: "2026-11-26T12:00:00Z",
      status: "completed",
      result: { taskId: "run-1", requestId: id, ok: true, output: "ok" }
    });

    const small = observeComplexityExpansion(
      [],
      [makeInv("1", "read_file", "src/components/Btn.tsx")],
      "one_liner"
    );
    assert.equal(small.action, "retain");
    assert.equal(small.routingModelCalls, 0);

    const expanded = observeComplexityExpansion(
      [],
      [
        makeInv("1", "read_file", "src/components/Btn.tsx"),
        makeInv("2", "read_file", "src/pages/Home.tsx"),
        makeInv("3", "read_file", "src/state/store.ts"),
        makeInv("4", "apply_diff", "tests/btn.test.tsx")
      ],
      "one_liner"
    );
    assert.equal(expanded.action, "escalate");
    assert.equal(expanded.trigger, "blast_radius_expanded");
    assert.equal(expanded.routingModelCalls, 0);

    const failEvt: RunEvent = {
      id: "ev-fail",
      runId: "run-1",
      sequence: 5,
      type: "verification.completed",
      payload: { passed: false },
      timestamp: "2026-11-26T12:01:00Z"
    };
    const failedVerify = observeComplexityExpansion(
      [failEvt],
      [
        makeInv("1", "apply_diff", "src/components/Btn.tsx"),
        makeInv("2", "read_file", "src/pages/Home.tsx")
      ],
      "single_file"
    );
    assert.equal(failedVerify.action, "escalate");
    assert.equal(failedVerify.trigger, "cross_module_verification_failure");
  });
});

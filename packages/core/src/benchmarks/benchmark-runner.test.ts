import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import type { BenchmarkSuite, FusionPanel, ProviderRequest, ProviderResponse } from "@orchize/contracts";
import { MockProvider } from "../providers/mock-provider.js";
import { TelemetryStore } from "../telemetry/telemetry-store.js";
import { BenchmarkRunner } from "./benchmark-runner.js";
import { FusionExecutionError } from "../providers/fusion-strategy.js";

describe("BenchmarkRunner", () => {
  it("records failed panel charges and excludes unknown costs from benchmark profiles", async (t) => {
    for (const usageKnown of [true, false]) {
      const directory = await mkdtemp(path.join(tmpdir(), "orchize-benchmark-fusion-"));
      const telemetry = await TelemetryStore.open(path.join(directory, "telemetry.sqlite"));
      t.after(() => telemetry.close());
      const fixture = new MockProvider();
      const calls: ProviderRequest[] = [];
      const provider = {
        id: "mock", isAvailable: () => true, listModels: () => fixture.listModels(),
        complete: async (call: ProviderRequest): Promise<ProviderResponse> => {
          calls.push(call);
          const usage = { inputTokens: 10, outputTokens: 4, totalCostUsd: 0.01, costSource: "provider_reported" as const };
          if (call.model === (usageKnown ? "frontier" : "mid")) {
            throw Object.assign(new Error("simulated failure"), usageKnown ? { usage: { ...usage, totalCostUsd: 0.03 } } : {});
          }
          return { model: call.model, content: "evidence", usage, latencyMs: 3 };
        }
      };
      const panel: FusionPanel = { id: "panel", name: "Failure fixture", models: ["cheap", "mid"], judgeModel: "frontier", synthesisModel: "cheap", maxBudgetUsd: 1, allowedTaskTypes: ["repo_qa"], enabled: true };
      const runner = new BenchmarkRunner(provider, [panel], telemetry);
      const suite: BenchmarkSuite = { name: "failure fixture", description: "failure accounting", tasks: [
        { id: "first", name: "First", taskType: "repo_qa", prompt: "Inspect the fixture", expectedIncludes: ["evidence"] },
        { id: "second", name: "Never started", taskType: "repo_qa", prompt: "Do not start after an uncertain failure" }
      ] };
      await assert.rejects(runner.run(suite, [{ kind: "panel", id: "panel" }]), FusionExecutionError);
      assert.equal(calls.length, usageKnown ? 3 : 2);
      const [run] = telemetry.listRuns();
      assert.equal(run?.status, "failed");
      assert.equal(run?.runPurpose, "benchmark");
      const charges = telemetry.listRunModelCharges(run!.id);
      assert.equal(charges.length, usageKnown ? 3 : 1);
      assert.ok(Math.abs(charges.reduce((sum, charge) => sum + charge.totalCostUsd, 0) - (usageKnown ? 0.05 : 0.01)) < 1e-10);
      const event = telemetry.listRunEvents(run!.id).find((item) => item.type === "benchmark.fusion_failed")!;
      assert.equal(event.payload.usageKnown, usageKnown);
      assert.equal(event.payload.costIsLowerBound, !usageKnown);
      assert.equal(telemetry.listBenchmarkResults().length, usageKnown ? 1 : 0);
      if (usageKnown) {
        assert.equal(telemetry.listBenchmarkResults()[0]?.passFail, false);
      } else {
        assert.match(run!.error!, /lower bound.*No automatic retry/);
        assert.equal(telemetry.listBenchmarkProfiles().length, 0);
      }
    }
  });

  it("records deterministic model results and builds a router profile", async () => {
    const directory = await mkdtemp(path.join(tmpdir(), "altcanvas-test-"));
    const telemetry = await TelemetryStore.open(
      path.join(directory, "telemetry.sqlite")
    );
    const runner = new BenchmarkRunner(new MockProvider(), [], telemetry);
    const suite: BenchmarkSuite = {
      name: "smoke",
      description: "smoke",
      tasks: [
        {
          id: "exact",
          name: "exact",
          taskType: "extraction_classification",
          prompt: "Return exactly: ALTCANVAS_OK",
          expectedExact: "ALTCANVAS_OK"
        }
      ]
    };

    const results = await runner.run(suite, [
      { kind: "model", id: "mock-model" }
    ]);
    assert.equal(results[0]?.passFail, true);
    const profile = telemetry.listBenchmarkProfiles()[0];
    assert.equal(profile?.modelOrPanel, "mock-model");
    assert.equal(profile?.successRate, 1);
    assert.equal(profile?.sampleSize, 1);
  });
});

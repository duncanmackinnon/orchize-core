import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { CapacityResetWatcher } from "./capacity-reset-watcher.js";
import type { CapacityProviderMeasurement, AgentTask } from "@orchize/contracts";
import type { RouterRuntime } from "../runtime/router-runtime.js";
import type { TelemetryStore } from "../telemetry/telemetry-store.js";
import type { CapacityService } from "./capacity-service.js";

describe("CapacityResetWatcher: Autonomous Continuation across 5-Hour Resets", () => {
  it("automatically probes and resumes tasks when reset time arrives", async () => {
    let nowTime = 1_000_000;
    const now = () => nowTime;

    const mockTask: Partial<AgentTask> = {
      id: "task-paused-on-1-percent",
      status: "paused",
      subscriptionReserveHold: {
        provider: "codex",
        observedAt: new Date(nowTime - 60_000).toISOString(),
        blockingWindowIds: ["five-hour"],
        recheckAfter: new Date(nowTime + 5_000).toISOString(),
        reason: "reserve"
      }
    };

    let resumedCount = 0;
    const mockRuntime = {
      resumeSubscriptionCapacity: async (_m: CapacityProviderMeasurement) => {
        resumedCount = 1;
        mockTask.status = "queued";
        mockTask.subscriptionReserveHold = undefined;
        return 1;
      }
    } as unknown as RouterRuntime;

    const mockTelemetry = {
      listTasks: () => [mockTask as AgentTask]
    } as unknown as TelemetryStore;

    const mockFreshMeasurement: CapacityProviderMeasurement = {
      id: "meas-fresh",
      provider: "codex",
      sourceId: "capacity:codex-pro",
      integrationId: "codex_cli_rate_limit",
      status: "connected",
      observedAt: new Date(nowTime + 6_000).toISOString(),
      windows: [
        {
          id: "five-hour",
          kind: "rolling",
          usedPercent: 0.15,
          remainingPercent: 0.85, // Recovered to 85%
          windowDurationMinutes: 300,
          observedAt: new Date(nowTime + 6_000).toISOString()
        }
      ]
    };

    const mockCapacity = {
      refreshCodexUsage: async () => mockFreshMeasurement
    } as unknown as CapacityService;

    const watcher = new CapacityResetWatcher(
      mockRuntime,
      mockTelemetry,
      mockCapacity,
      { now }
    );

    // 1. Probe before reset time has passed -> does not resume
    const resumedBefore = await watcher.probeNow();
    assert.equal(resumedBefore, 0);
    assert.equal(mockTask.status, "paused");

    // 2. Advance time past the 5-second reset
    nowTime += 6_000;

    // 3. Probe after reset time has passed -> fetches fresh measurement and resumes task
    const resumedAfter = await watcher.probeNow();
    assert.equal(resumedAfter, 1);
    assert.equal(resumedCount, 1);
    assert.equal(mockTask.status, "queued");
    assert.equal(mockTask.subscriptionReserveHold, undefined);
  });

  it("syncs fresh provider measurements via onBeforeResume BEFORE resuming held tasks", async () => {
    const nowTime = 2_000_000;
    const callOrder: string[] = [];
    const heldTask: Partial<AgentTask> = {
      id: "task-ordering",
      status: "paused",
      subscriptionReserveHold: {
        provider: "codex",
        observedAt: new Date(nowTime - 60_000).toISOString(),
        blockingWindowIds: ["codex:primary"],
        recheckAfter: new Date(nowTime - 1_000).toISOString(),
        reason: "reserve"
      }
    };
    const mockRuntime = {
      resumeSubscriptionCapacity: async () => {
        callOrder.push("resumeSubscriptionCapacity");
        heldTask.status = "queued";
        heldTask.subscriptionReserveHold = undefined;
        return 1;
      }
    } as unknown as RouterRuntime;
    const freshMeasurement: CapacityProviderMeasurement = {
      id: "meas-order",
      provider: "openai",
      sourceId: "capacity:chatgpt-plus",
      integrationId: "codex_app_server_status",
      status: "connected",
      observedAt: new Date(nowTime).toISOString(),
      windows: [
        {
          id: "codex:primary",
          kind: "rolling",
          usedPercent: 0.05,
          remainingPercent: 0.95,
          windowDurationMinutes: 300,
          observedAt: new Date(nowTime).toISOString()
        }
      ]
    };
    const watcher = new CapacityResetWatcher(
      mockRuntime,
      { listTasks: () => [heldTask as AgentTask] } as unknown as TelemetryStore,
      { refreshCodexUsage: async () => freshMeasurement } as unknown as CapacityService,
      {
        now: () => nowTime,
        onBeforeResume: async () => {
          callOrder.push("onBeforeResume");
        },
        onMeasurement: async () => {
          callOrder.push("onMeasurement");
        }
      }
    );
    const resumed = await watcher.probeNow();
    assert.equal(resumed, 1);
    assert.deepEqual(callOrder, [
      "onBeforeResume",
      "resumeSubscriptionCapacity",
      "onMeasurement"
    ]);
  });
});

import type {
  CapacityProviderMeasurement,
  AgentTask
} from "@orchize/contracts";
import type { RouterRuntime } from "../runtime/router-runtime.js";
import type { TelemetryStore } from "../telemetry/telemetry-store.js";
import type { CapacityService } from "./capacity-service.js";

export interface CapacityWatcherOptions {
  checkIntervalMs?: number;
  jitterMs?: number;
  now?: () => number;
  onBeforeResume?: (
    provider: "codex" | "antigravity",
    measurement: CapacityProviderMeasurement
  ) => Promise<void> | void;
  onMeasurement?: (
    provider: "codex" | "antigravity",
    measurement: CapacityProviderMeasurement,
    resumedTasks: number
  ) => Promise<void> | void;
}

/**
 * Deterministic background loop that monitors subscription quota resets (such as
 * Codex and Google AI 5-hour rolling windows). Automatically wakes up when the
 * window resets and resumes paused tasks with zero human supervision.
 */
export class CapacityResetWatcher {
  private timer?: NodeJS.Timeout;
  private isRunning = false;
  private readonly checkIntervalMs: number;
  private readonly jitterMs: number;
  private readonly now: () => number;
  private readonly onBeforeResume?: CapacityWatcherOptions["onBeforeResume"];
  private readonly onMeasurement?: CapacityWatcherOptions["onMeasurement"];

  constructor(
    private readonly runtime: RouterRuntime,
    private readonly telemetry: TelemetryStore,
    private readonly capacity: CapacityService,
    options: CapacityWatcherOptions = {}
  ) {
    this.checkIntervalMs = options.checkIntervalMs ?? 30_000;
    this.jitterMs = options.jitterMs ?? 2_000;
    this.now = options.now ?? (() => Date.now());
    this.onBeforeResume = options.onBeforeResume;
    this.onMeasurement = options.onMeasurement;
  }

  start(): void {
    if (this.isRunning) return;
    this.isRunning = true;
    this.scheduleNextProbe();
  }

  stop(): void {
    this.isRunning = false;
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = undefined;
    }
  }

  /**
   * Evaluates held tasks across the runtime and checks whether any hold's reset time has passed.
   */
  async probeNow(): Promise<number> {
    const tasks = this.telemetry.listTasks();
    const heldTasks = tasks.filter(
      (task: AgentTask) =>
        task.status === "paused" &&
        task.subscriptionReserveHold !== undefined
    );

    if (!heldTasks.length) return 0;

    const currentTime = this.now();
    let totalResumed = 0;

    // Check each provider with held tasks
    const providers: Array<"codex" | "antigravity"> = [
      ...new Set(
        heldTasks.map((t: AgentTask) => t.subscriptionReserveHold!.provider)
      )
    ];

    for (const provider of providers) {
      // Find earliest recheck time for this provider
      const providerHolds = heldTasks
        .filter((t: AgentTask) => t.subscriptionReserveHold!.provider === provider)
        .map((t: AgentTask) => t.subscriptionReserveHold!);

      const shouldCheck = providerHolds.some((hold) => {
        if (!hold.recheckAfter) return true;
        const resetTime = Date.parse(hold.recheckAfter);
        return !Number.isFinite(resetTime) || currentTime >= resetTime;
      });

      if (shouldCheck) {
        // Query fresh capacity measurement and sync model catalog BEFORE resuming tasks
        // so resumed tasks do not replan against stale exhausted provider availability.
        const measurement = await this.fetchFreshMeasurement(provider);
        if (measurement) {
          await this.onBeforeResume?.(provider, measurement);
          const resumed = await this.runtime.resumeSubscriptionCapacity(measurement);
          totalResumed += resumed;
          await this.onMeasurement?.(provider, measurement, resumed);
        }
      }
      const altProvider: "codex" | "antigravity" =
        provider === "codex" ? "antigravity" : "codex";
      const allowsAlternate = heldTasks.some(
        (task) =>
          task.status === "paused" &&
          task.subscriptionReserveHold?.provider === provider &&
          !task.forcedRoute &&
          !task.contextTrial &&
          !task.adaptiveRouting &&
          (!task.routingPreferences?.allowedProviders ||
            task.routingPreferences.allowedProviders.includes(altProvider))
      );
      if (allowsAlternate) {
        const altMeasurement = await this.fetchFreshMeasurement(altProvider);
        if (altMeasurement) {
          await this.onBeforeResume?.(altProvider, altMeasurement);
          const altResumed =
            await this.runtime.resumeSubscriptionCapacity(altMeasurement);
          totalResumed += altResumed;
          await this.onMeasurement?.(altProvider, altMeasurement, altResumed);
        }
      }
    }

    return totalResumed;
  }

  private scheduleNextProbe(): void {
    if (!this.isRunning) return;

    const tasks = this.telemetry.listTasks();
    const resets = tasks
      .filter(
        (t: AgentTask) =>
          t.status === "paused" && t.subscriptionReserveHold?.recheckAfter
      )
      .map((t: AgentTask) => Date.parse(t.subscriptionReserveHold!.recheckAfter!))
      .filter((time: number) => Number.isFinite(time));

    let delayMs = this.checkIntervalMs;
    if (resets.length > 0) {
      const nearestReset = Math.min(...resets);
      const diff = nearestReset - this.now();
      if (diff > 0 && diff < this.checkIntervalMs) {
        delayMs = diff + this.jitterMs;
      }
    }

    this.timer = setTimeout(async () => {
      try {
        await this.probeNow();
      } catch {
        // Suppress background probe errors
      } finally {
        if (this.isRunning) {
          this.scheduleNextProbe();
        }
      }
    }, delayMs);
    this.timer.unref?.();
  }

  private async fetchFreshMeasurement(
    provider: "codex" | "antigravity"
  ): Promise<CapacityProviderMeasurement | undefined> {
    try {
      if (provider === "codex") {
        return await this.capacity.refreshCodexUsage();
      }
      return await this.capacity.refreshGoogleAiUsage();
    } catch {
      return undefined;
    }
  }
}

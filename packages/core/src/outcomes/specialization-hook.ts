import type { TelemetryStore } from "../telemetry/telemetry-store.js";

/**
 * Optional plugin interface for recurring-task model specialization
 * (weight-space editing / specialization opportunity detection).
 *
 * Open-source core stays zero-dependency on specialization engines; private
 * modules register an implementation via `registerDefaultSpecializationFactory`
 * or `OutcomeServiceOptions.specializations`.
 */
export interface SpecializationCoordinator {
  observe(outcomeId: string): Promise<unknown>;
  scan(): unknown;
  previewExperiment(input: unknown): unknown;
}

export type SpecializationCoordinatorFactory = (
  telemetry: TelemetryStore,
  now: () => Date
) => SpecializationCoordinator;

let defaultFactory: SpecializationCoordinatorFactory | undefined;

export function registerDefaultSpecializationFactory(
  factory: SpecializationCoordinatorFactory | undefined
): void {
  defaultFactory = factory;
}

export function createDefaultSpecializationCoordinator(
  telemetry: TelemetryStore,
  now: () => Date
): SpecializationCoordinator | undefined {
  return defaultFactory ? defaultFactory(telemetry, now) : undefined;
}

import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import path from "node:path";
import type {
  CapabilityBenchmarkObservation,
  CapabilityEvidenceBundle,
  CapabilityEvidenceSource
} from "@orchize/contracts";

const BUNDLE_FILENAME = "third-party-capabilities.json";

export const COMMERCIAL_SPDX_ALLOWLIST = [
  "Apache-2.0",
  "MIT",
  "BSD-3-Clause",
  "CC-BY-4.0"
] as const;

export type CapabilityLicensePolicy =
  | "spdx_commercial"
  | "attributed_facts"
  | "quarantined";

const QUARANTINED_LICENSE_PATTERN =
  /\b(?:CC[-_ ]?BY[-_ ]?(?:NC|SA)(?:[-_ ]?(?:NC|SA|[0-9.]+))*|[AL]?GPL(?:-[0-9.]+(?:-[a-z-]+)?)?|MPL(?:-[0-9.]+)?|SSPL|BSL)\b|non[-_ ]?commercial|share[-_ ]?alike|proprietary|not stated|restriction/i;

const COMMERCIAL_SPDX_PATTERN =
  /\b(?:Apache[-_ ]?2\.0|MIT|BSD[-_ ]?3[-_ ]?Clause|CC[-_ ]?BY[-_ ]?4\.0)\b/i;

export function isCommercialSpdxLicense(
  licenseId: string | undefined | null
): boolean {
  if (typeof licenseId !== "string") return false;
  const trimmed = licenseId.trim();
  if (!trimmed || QUARANTINED_LICENSE_PATTERN.test(trimmed)) {
    return false;
  }
  return COMMERCIAL_SPDX_PATTERN.test(trimmed);
}

export function classifySourceLicensePolicy(
  license: Partial<CapabilityEvidenceSource["license"]> | undefined | null
): CapabilityLicensePolicy {
  if (!license || typeof license !== "object") {
    return "quarantined";
  }
  const attribution =
    typeof license.attribution === "string" ? license.attribution.trim() : "";
  const id = typeof license.id === "string" ? license.id : "";
  if (
    license.commercialRoutingAllowed === false ||
    !attribution ||
    license.redistribution !== "facts_with_attribution" ||
    QUARANTINED_LICENSE_PATTERN.test(id)
  ) {
    return "quarantined";
  }
  if (isCommercialSpdxLicense(id)) {
    return "spdx_commercial";
  }
  return "attributed_facts";
}

export interface CapabilityRoutingAdmissionOptions {
  requireSpdxCommercial?: boolean;
}
const METHODOLOGY_VALUES = {
  maturity: new Set(["state_of_art", "established", "emerging"]),
  realmSpecificity: new Set(["direct", "composite", "proxy"]),
  evaluationMethod: new Set([
    "executable_tests",
    "objective_ground_truth",
    "knowledge_qa",
    "human_preference",
    "model_judge",
    "mixed"
  ]),
  taskShape: new Set([
    "knowledge_response",
    "static_response",
    "artifact_generation",
    "tool_interaction",
    "environment_interaction",
    "mixed_workflow"
  ]),
  contaminationControl: new Set(["live", "held_out", "static", "unknown"]),
  attributionScope: new Set([
    "model_direct",
    "controlled_harness_transfer",
    "system_only"
  ])
} as const;

/**
 * A deliberately score-independent routing-admission decision. Benchmark
 * results are allowed to rank routes only after this provenance, attribution,
 * and comparability gate has run. Keeping scores out of the function signature
 * makes admission invariant to both the winning model and its provider.
 */
export interface CapabilityRoutingAdmissionDecision {
  admitted: boolean;
  resultBlind: true;
  reasons: string[];
}

export function evaluateCapabilityRoutingAdmission(
  source: CapabilityEvidenceSource,
  observation: Pick<
    CapabilityBenchmarkObservation,
    | "sourceId"
    | "snapshotId"
    | "routingEligible"
    | "subjectKind"
    | "modelId"
    | "methodology"
  >,
  options?: CapabilityRoutingAdmissionOptions
): CapabilityRoutingAdmissionDecision {
  const reasons: string[] = [];
  if (!source.routeEligible) reasons.push("source_reference_only");
  if (!observation.routingEligible) reasons.push("observation_reference_only");
  if (
    observation.sourceId !== source.id ||
    observation.snapshotId !== source.snapshotId
  ) {
    reasons.push("snapshot_provenance_mismatch");
  }
  if (!observation.methodology) reasons.push("methodology_missing");
  if (observation.subjectKind === "system" || !observation.modelId) {
    reasons.push("model_attribution_missing");
  }
  if (observation.methodology?.attributionScope === "system_only") {
    reasons.push("system_only_attribution");
  }
  const attribution =
    typeof source.license?.attribution === "string"
      ? source.license.attribution.trim()
      : "";
  if (!attribution) reasons.push("attribution_missing");
  if (!source.license || source.license.redistribution === "unknown") {
    reasons.push("redistribution_rights_unknown");
  }
  const licensePolicy = classifySourceLicensePolicy(source.license);
  if (
    licensePolicy === "quarantined" &&
    !reasons.includes("attribution_missing") &&
    !reasons.includes("redistribution_rights_unknown")
  ) {
    reasons.push("license_commercial_quarantined");
  }
  if (
    options?.requireSpdxCommercial &&
    licensePolicy !== "spdx_commercial"
  ) {
    reasons.push("spdx_commercial_license_required");
  }
  return {
    admitted: reasons.length === 0,
    resultBlind: true,
    reasons
  };
}

export async function loadBundledCapabilityEvidence(
  runtimeDir: string
): Promise<CapabilityEvidenceBundle | undefined> {
  const candidates = uniquePaths([
    path.join(runtimeDir, "capability-data", BUNDLE_FILENAME),
    path.join(import.meta.dirname, "..", "..", "capability-data", BUNDLE_FILENAME),
    path.resolve(
      process.cwd(),
      "packages",
      "router",
      "capability-data",
      BUNDLE_FILENAME
    )
  ]);
  const bundlePath = candidates.find((candidate) =>
    existsSync(candidate)
  );
  if (!bundlePath) return undefined;
  const parsed = JSON.parse(
    await readFile(bundlePath, "utf8")
  ) as CapabilityEvidenceBundle;
  validateCapabilityBundle(parsed, bundlePath);
  return parsed;
}

export function validateCapabilityBundle(
  bundle: CapabilityEvidenceBundle,
  label = "capability evidence bundle"
): void {
  if (bundle.schemaVersion !== 1) {
    throw new Error(
      `${label} has unsupported schema version ${String(
        (bundle as { schemaVersion?: unknown }).schemaVersion
      )}.`
    );
  }
  if (!Array.isArray(bundle.sources) || !Array.isArray(bundle.observations)) {
    throw new Error(`${label} is missing sources or observations.`);
  }
  const sourcesBySnapshot = new Map(
    bundle.sources.map((source) => [
      `${source.id}:${source.snapshotId}`,
      source
    ])
  );
  if (sourcesBySnapshot.size !== bundle.sources.length) {
    throw new Error(`${label} contains duplicate source snapshots.`);
  }
  for (const source of bundle.sources) {
    if (!/^[a-f0-9]{64}$/i.test(source.contentSha256)) {
      throw new Error(`${label} source ${source.id} has an invalid content hash.`);
    }
    if (!validDate(source.retrievedAt)) {
      throw new Error(`${label} source ${source.id} has an invalid retrieval date.`);
    }
    if (source.publishedAt && !validDate(source.publishedAt)) {
      throw new Error(`${label} source ${source.id} has an invalid publication date.`);
    }
  }
  const observationIds = new Set<string>();
  for (const observation of bundle.observations) {
    const source = sourcesBySnapshot.get(
      `${observation.sourceId}:${observation.snapshotId}`
    );
    if (!source) {
      throw new Error(
        `${label} observation ${observation.id} references an unknown snapshot.`
      );
    }
    if (observationIds.has(observation.id)) {
      throw new Error(
        `${label} contains duplicate observation ${observation.id}.`
      );
    }
    observationIds.add(observation.id);
    if (!validDate(observation.retrievedAt)) {
      throw new Error(
        `${label} observation ${observation.id} has an invalid retrieval date.`
      );
    }
    if (observation.evaluationDate && !validDate(observation.evaluationDate)) {
      throw new Error(
        `${label} observation ${observation.id} has an invalid evaluation date.`
      );
    }
    if (
      !Number.isFinite(observation.normalizedScore) ||
      observation.normalizedScore < 0 ||
      observation.normalizedScore > 1
    ) {
      throw new Error(
        `${label} observation ${observation.id} has an invalid normalized score.`
      );
    }
    const methodology = observation.methodology;
    if (
      methodology &&
      (!METHODOLOGY_VALUES.maturity.has(methodology.maturity) ||
        !METHODOLOGY_VALUES.realmSpecificity.has(
          methodology.realmSpecificity
        ) ||
        !METHODOLOGY_VALUES.evaluationMethod.has(
          methodology.evaluationMethod
        ) ||
        (methodology.taskShape !== undefined &&
          !METHODOLOGY_VALUES.taskShape.has(methodology.taskShape)) ||
        !METHODOLOGY_VALUES.contaminationControl.has(
          methodology.contaminationControl
        ) ||
        (methodology.attributionScope !== undefined &&
          !METHODOLOGY_VALUES.attributionScope.has(
            methodology.attributionScope
          )))
    ) {
      throw new Error(
        `${label} observation ${observation.id} has invalid methodology metadata.`
      );
    }
    if (observation.routingEligible) {
      if (!source.routeEligible) {
        throw new Error(
          `${label} observation ${observation.id} routes through a reference-only source.`
        );
      }
      if (!methodology) {
        throw new Error(
          `${label} routing observation ${observation.id} does not declare its methodology.`
        );
      }
      if (observation.subjectKind === "system" || !observation.modelId) {
        throw new Error(
          `${label} routing observation ${observation.id} is not attributable to a model or exact model variant.`
        );
      }
      if (methodology.attributionScope === "system_only") {
        throw new Error(
          `${label} system-only observation ${observation.id} cannot qualify a model route.`
        );
      }
      const admission = evaluateCapabilityRoutingAdmission(source, observation);
      if (!admission.admitted) {
        throw new Error(
          `${label} observation ${observation.id} failed result-blind routing admission: ${admission.reasons.join(
            ", "
          )}.`
        );
      }
    }
  }
}

function validDate(value: string): boolean {
  return value.trim().length > 0 && Number.isFinite(Date.parse(value));
}

function uniquePaths(paths: string[]): string[] {
  return [...new Set(paths.map((candidate) => path.resolve(candidate)))];
}

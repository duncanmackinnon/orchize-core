import { describe, it } from "node:test";
import assert from "node:assert/strict";
import type { CapabilityEvidenceBundle } from "@orchize/contracts";
import {
  COMMERCIAL_SPDX_ALLOWLIST,
  classifySourceLicensePolicy,
  evaluateCapabilityRoutingAdmission,
  isCommercialSpdxLicense,
  validateCapabilityBundle
} from "./capability-bundle.js";

describe("capability evidence bundle validation", () => {
  it("accepts attributable model evidence with complete provenance", () => {
    assert.doesNotThrow(() => validateCapabilityBundle(validBundle()));
  });

  it("rejects a system result that attempts to qualify a model route", () => {
    const bundle = validBundle();
    bundle.observations[0]!.subjectKind = "system";
    assert.throws(
      () => validateCapabilityBundle(bundle),
      /not attributable to a model or exact model variant/
    );
  });

  it("rejects route eligibility that contradicts source or attribution policy", () => {
    const referenceSource = validBundle();
    referenceSource.sources[0]!.routeEligible = false;
    assert.throws(
      () => validateCapabilityBundle(referenceSource),
      /reference-only source/
    );

    const systemOnly = validBundle();
    systemOnly.observations[0]!.methodology!.attributionScope = "system_only";
    assert.throws(
      () => validateCapabilityBundle(systemOnly),
      /system-only observation/
    );

    const unknownRights = validBundle();
    unknownRights.sources[0]!.license.redistribution = "unknown";
    assert.throws(
      () => validateCapabilityBundle(unknownRights),
      /result-blind routing admission: redistribution_rights_unknown/
    );
  });

  it("rejects malformed hashes, dates, and duplicate observation IDs", () => {
    const badHash = validBundle();
    badHash.sources[0]!.contentSha256 = "not-a-hash";
    assert.throws(() => validateCapabilityBundle(badHash), /content hash/);

    const badDate = validBundle();
    badDate.observations[0]!.evaluationDate = "not-a-date";
    assert.throws(() => validateCapabilityBundle(badDate), /evaluation date/);

    const duplicate = validBundle();
    duplicate.observations.push({ ...duplicate.observations[0]! });
    assert.throws(
      () => validateCapabilityBundle(duplicate),
      /duplicate observation/
    );
  });

  it("admits benchmark evidence without inspecting vendor identity or score ordering", () => {
    const bundle = validBundle();
    const source = bundle.sources[0]!;
    const first = bundle.observations[0]!;
    const firstDecision = evaluateCapabilityRoutingAdmission(source, first);
    const measuredCohort = [
      ["google/gemini-3-pro", 0.94],
      ["openai/model-a", 0.72],
      ["openai/model-b", 0.61]
    ] as const;
    const reversedAndRenamed = [
      ["openai/model-a", 0.61],
      ["neutral-vendor/model-c", 0.72],
      ["google/gemini-3-pro", 0.94]
    ] as const;

    for (const cohort of [measuredCohort, reversedAndRenamed]) {
      for (const [modelId, score] of cohort) {
        const observation: CapabilityEvidenceBundle["observations"][number] = {
          ...first,
          subjectId: modelId,
          modelId,
          modelAliases: [modelId],
          score,
          normalizedScore: score
        };
        const decision = evaluateCapabilityRoutingAdmission(
          source,
          observation
        );
        assert.deepEqual(decision, firstDecision);
      }
    }

    assert.deepEqual(firstDecision, {
      admitted: true,
      resultBlind: true,
      reasons: []
    });
  });

  it("quarantines non-commercial, share-alike, proprietary, and unstated licenses from commercial routing", () => {
    assert.deepEqual([...COMMERCIAL_SPDX_ALLOWLIST], [
      "Apache-2.0",
      "MIT",
      "BSD-3-Clause",
      "CC-BY-4.0"
    ]);
    assert.equal(isCommercialSpdxLicense("Apache-2.0"), true);
    assert.equal(isCommercialSpdxLicense("MIT benchmark code"), true);
    assert.equal(isCommercialSpdxLicense("CC-BY-SA-4.0"), false);
    assert.equal(
      isCommercialSpdxLicense("BSD-3-Clause with machine-learning training restriction"),
      false
    );
    assert.equal(
      classifySourceLicensePolicy({
        id: "Apache-2.0",
        attribution: "Test",
        redistribution: "facts_with_attribution"
      }),
      "spdx_commercial"
    );
    assert.equal(
      classifySourceLicensePolicy({
        id: "HELM public benchmark output",
        attribution: "Stanford CRFM",
        redistribution: "facts_with_attribution"
      }),
      "attributed_facts"
    );

    for (const licenseId of [
      "CC-BY-SA-4.0",
      "CC-BY-NC-4.0",
      "Published leaderboard aggregate facts; underlying tasks proprietary",
      "Aggregate leaderboard facts; repository license not stated"
    ]) {
      const quarantined = validBundle();
      quarantined.sources[0]!.license.id = licenseId;
      assert.equal(
        classifySourceLicensePolicy(quarantined.sources[0]!.license),
        "quarantined",
        licenseId
      );
      assert.throws(
        () => validateCapabilityBundle(quarantined),
        /license_commercial_quarantined/
      );
    }

    const strictBundle = validBundle();
    strictBundle.sources[0]!.license.id = "Published benchmark facts";
    const strictDecision = evaluateCapabilityRoutingAdmission(
      strictBundle.sources[0]!,
      strictBundle.observations[0]!,
      { requireSpdxCommercial: true }
    );
    assert.equal(strictDecision.admitted, false);
    assert.ok(strictDecision.reasons.includes("spdx_commercial_license_required"));
  });
});

function validBundle(): CapabilityEvidenceBundle {
  const retrievedAt = "2026-08-03T00:00:00.000Z";
  return {
    schemaVersion: 1,
    generatedAt: retrievedAt,
    sources: [
      {
        id: "source",
        name: "Source",
        publisher: "Publisher",
        description: "Executable benchmark",
        homepageUrl: "https://example.test",
        dataUrl: "https://example.test/results.json",
        adapter: "static_json",
        evidenceTier: "independent_reproducible",
        independentlyEvaluated: true,
        reproducible: true,
        routeEligible: true,
        license: {
          id: "test",
          attribution: "test",
          redistribution: "facts_with_attribution"
        },
        domains: ["tool_use"],
        snapshotId: "source:snapshot",
        benchmarkVersion: "1",
        publishedAt: "2026-08-01",
        retrievedAt,
        contentSha256: "a".repeat(64)
      }
    ],
    observations: [
      {
        id: "observation",
        sourceId: "source",
        snapshotId: "source:snapshot",
        benchmarkId: "benchmark",
        benchmarkName: "Benchmark",
        benchmarkVersion: "1",
        subjectId: "provider/model",
        subjectDisplayName: "Model",
        subjectKind: "model",
        modelId: "provider/model",
        modelAliases: ["provider/model"],
        domains: ["tool_use"],
        metric: "task_success",
        score: 80,
        normalizedScore: 0.8,
        higherIsBetter: true,
        sampleSize: 100,
        evaluationDate: "2026-08-01",
        retrievedAt,
        resultUrl: "https://example.test/results",
        evidenceTier: "independent_reproducible",
        independentlyVerified: true,
        routingEligible: true,
        methodology: {
          maturity: "state_of_art",
          realmSpecificity: "direct",
          evaluationMethod: "executable_tests",
          contaminationControl: "held_out",
          attributionScope: "model_direct"
        }
      }
    ]
  };
}

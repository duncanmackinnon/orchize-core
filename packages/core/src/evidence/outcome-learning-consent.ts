import type { OutcomeEvent, OutcomeLearningConsent } from "@orchize/contracts";

export class LearningConsentError extends Error {
  constructor(message: string, readonly status: 400 | 404 | 409 = 400) { super(message); }
}

/** Missing historical authority is not an opt-in. This projection never reads content. */
export function projectLearningConsent(outcomeId: string, events: OutcomeEvent[]): OutcomeLearningConsent {
  const latest = events.filter(event => event.outcomeId === outcomeId && event.type === "learning.consent_changed")
    .sort((a, b) => b.sequence - a.sequence)[0];
  if (!latest) return { version: 1, outcomeId, revision: 0, enabled: false, scope: "local_routing_metrics", changedAt: null };
  const consent = latest.payload.consent as OutcomeLearningConsent | undefined;
  if (!consent || consent.version !== 1 || consent.outcomeId !== outcomeId || consent.scope !== "local_routing_metrics" ||
      !Number.isSafeInteger(consent.revision) || consent.revision < 1 || typeof consent.enabled !== "boolean" ||
      typeof consent.changedAt !== "string" || !Number.isFinite(Date.parse(consent.changedAt))) {
    throw new LearningConsentError("Learning consent history is invalid; automatic use is blocked.", 409);
  }
  return structuredClone(consent);
}

export function requireLearningConsentRequest(value: unknown): {
  enabled: boolean; expectedGraphRevision: number; expectedConsentRevision: number; idempotencyKey: string;
} {
  if (!value || typeof value !== "object" || Array.isArray(value) ||
      Object.keys(value).sort().join(",") !== "enabled,expectedConsentRevision,expectedGraphRevision,idempotencyKey") {
    throw new LearningConsentError("Learning consent requires the inspected task and consent revisions, an explicit choice and a request identity.");
  }
  const body = value as Record<string, unknown>;
  if (typeof body.enabled !== "boolean" || !Number.isSafeInteger(body.expectedGraphRevision) || Number(body.expectedGraphRevision) < 1 ||
      !Number.isSafeInteger(body.expectedConsentRevision) || Number(body.expectedConsentRevision) < 0 ||
      typeof body.idempotencyKey !== "string" || !/^[A-Za-z0-9._:-]{8,128}$/.test(body.idempotencyKey)) {
    throw new LearningConsentError("Learning consent fields are invalid.");
  }
  return body as ReturnType<typeof requireLearningConsentRequest>;
}

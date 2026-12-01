import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import type { TelemetryStore } from "../telemetry/telemetry-store.js";
import type { ContextTreasury } from "../outcomes/context-treasury.js";
import { RoutingPolicyEvaluationError, type RoutingPolicyEvaluations } from "./routing-policy-evaluations.js";
import type { PolicyArmExecutionEvidence, PolicyExecutionEvidence } from "./policy-execution-evidence.js";

const digest = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
const isRecord = (value: unknown): value is Record<string, unknown> => Boolean(value && typeof value === "object" && !Array.isArray(value));
const exactKeys = (value: object, names: string[]) => {
  if (Object.keys(value).sort().join(",") !== names.sort().join(",")) throw new RoutingPolicyEvaluationError("Review fields are incomplete or unsupported.");
};
interface ReviewRecord {
  version: 1; id: string; sourceOutcomeId: string; evaluationId: string; caseId: string;
  requestId: string; reviewerPseudonym: string; caseSha256: string; nonce: string;
  createdAt: string; expiresAt: string; labels: { A: "candidate" | "baseline"; B: "candidate" | "baseline" };
}
export interface PairReviewScore { verdict: "accepted" | "rejected" | "unassessable"; qualityScore: number | null; activeReviewMinutes: number }
export interface PairReviewDecision {
  expectedCaseSha256: string; A: PairReviewScore; B: PairReviewScore;
  metadataConsulted: boolean; originIdentified: boolean;
}
export interface PolicyPairReviewSummary {
  reviewId: string; caseId: string; reviewerPseudonym: string; createdAt: string; expiresAt: string;
  sourceCurrent: boolean; access: "available" | "expired" | "revoked" | "stale";
  lockedAt: string | null; decisionSha256: string | null; assignmentRevealed: boolean;
  result: { candidate: PairReviewScore; baseline: PairReviewScore; metadataConsulted: boolean; originIdentified: boolean } | null;
  reviewerIdentityVerified: false; promotionEligible: false;
}
interface LockedReview {
  version: 1; reviewId: string; decisionSha256: string; decision: PairReviewDecision;
  lockedAt: string; presentationBlinded: true; reviewerIdentityVerified: false; promotionEligible: false;
}

/** Narrow local review sessions. Presentation blinding is not verified reviewer independence. */
export class PolicyPairReviewService {
  constructor(private readonly telemetry: TelemetryStore, private readonly evaluations: RoutingPolicyEvaluations,
    private readonly treasury: ContextTreasury, private readonly signingSecret: string, private readonly now = () => new Date()) {}

  private record(sourceOutcomeId: string, reviewId: string): ReviewRecord {
    const event = this.telemetry.listOutcomeEvents(sourceOutcomeId).find(item => item.type === "learning.paired_review_prepared" && item.id === reviewId);
    if (!event) throw new RoutingPolicyEvaluationError("Paired review not found.", 404);
    return event.payload.review as ReviewRecord;
  }

  /** Owner-only projection. Never emits bearer tokens, nonces or a still-blinded assignment. */
  list(sourceOutcomeId: string, evaluationId: string): PolicyPairReviewSummary[] {
    this.evaluations.getRegistration(sourceOutcomeId, evaluationId);
    const events = this.telemetry.listOutcomeEvents(sourceOutcomeId);
    const execution = this.evaluations.executionEvidence(sourceOutcomeId, evaluationId);
    return events.filter(event => event.type === "learning.paired_review_prepared")
      .map(event => event.payload.review as ReviewRecord).filter(review => review.evaluationId === evaluationId)
      .map(review => {
        let sourceCurrent = true;
        try { this.current(review, execution); } catch (error) {
          if (!(error instanceof RoutingPolicyEvaluationError) || error.status !== 409) throw error;
          sourceCurrent = false;
        }
        const revoked = events.some(event => event.type === "learning.paired_review_revoked" && event.payload.reviewId === review.id);
        const assignmentRevealed = events.some(event => event.type === "learning.paired_review_unblinded" && event.payload.reviewId === review.id);
        const locked = this.locked(review, events);
        const access = revoked ? "revoked" : !sourceCurrent ? "stale" : this.now().getTime() >= Date.parse(review.expiresAt) ? "expired" : "available";
        const score = (side: "candidate" | "baseline") => structuredClone(locked!.decision[review.labels.A === side ? "A" : "B"]);
        return { reviewId: review.id, caseId: review.caseId, reviewerPseudonym: review.reviewerPseudonym,
          createdAt: review.createdAt, expiresAt: review.expiresAt, sourceCurrent, access,
          lockedAt: locked?.lockedAt ?? null, decisionSha256: locked?.decisionSha256 ?? null, assignmentRevealed,
          result: locked && assignmentRevealed ? { candidate: score("candidate"), baseline: score("baseline"),
            metadataConsulted: locked.decision.metadataConsulted, originIdentified: locked.decision.originIdentified } : null,
          reviewerIdentityVerified: false, promotionEligible: false };
      });
  }

  /** Explicit owner action reopens the same scope and expiry; it does not renew or un-revoke it. */
  async reopen(sourceOutcomeId: string, reviewId: string) {
    const review = this.record(sourceOutcomeId, reviewId), token = this.token(review);
    await this.view(reviewId, token);
    return { reviewId, expiresAt: review.expiresAt, token };
  }

  private frame(sourceOutcomeId: string, evaluationId: string, caseId: string,
    report = this.evaluations.executionEvidence(sourceOutcomeId, evaluationId)) {
    const pair = report.cases.find(item => item.caseId === caseId);
    const ready = new Set(["completed", "failed", "cancelled", "not_dispatched", "unresolved_usage"]);
    if (!report.sourceCurrent || !pair || !pair.candidate.bindingCurrent || !pair.baseline.bindingCurrent ||
        !ready.has(pair.candidate.state) || !ready.has(pair.baseline.state)) {
      throw new RoutingPolicyEvaluationError("Both bound tasks must finish with current reviewable records.", 409);
    }
    return { pair, sha256: digest({ manifest: report.manifestSha256, pair }) };
  }

  private current(review: ReviewRecord, report?: PolicyExecutionEvidence) {
    const frame = this.frame(review.sourceOutcomeId, review.evaluationId, review.caseId, report);
    if (frame.sha256 !== review.caseSha256) throw new RoutingPolicyEvaluationError("Review inputs changed. Prepare a fresh review; prior judgments remain in history.", 409);
    return frame;
  }

  private token(review: ReviewRecord): string {
    const payload = Buffer.from(JSON.stringify({ reviewId: review.id,
      nonce: review.nonce, expiresAt: review.expiresAt })).toString("base64url");
    const signature = createHmac("sha256", this.signingSecret).update(`policy-pair-review-v1\0${payload}`).digest("base64url");
    return `orchize-review.v1.${payload}.${signature}`;
  }

  private authorize(reviewId: string, token: string): ReviewRecord {
    if (token.length > 2000) throw new RoutingPolicyEvaluationError("Invalid review session.", 401);
    const parts = token.split(".");
    if (parts.length !== 4 || parts[0] !== "orchize-review" || parts[1] !== "v1") throw new RoutingPolicyEvaluationError("Invalid review session.", 401);
    const expected = createHmac("sha256", this.signingSecret).update(`policy-pair-review-v1\0${parts[2]}`).digest("base64url");
    const signature = Buffer.from(parts[3]!);
    if (signature.length !== expected.length || !timingSafeEqual(signature, Buffer.from(expected))) throw new RoutingPolicyEvaluationError("Invalid review session.", 401);
    let payload: unknown;
    try { payload = JSON.parse(Buffer.from(parts[2]!, "base64url").toString("utf8")); }
    catch { throw new RoutingPolicyEvaluationError("Invalid review session.", 401); }
    if (!isRecord(payload) || payload.reviewId !== reviewId) throw new RoutingPolicyEvaluationError("Invalid review session.", 401);
    const sourceOutcomeId = this.telemetry.pairedReviewSource(reviewId);
    if (!sourceOutcomeId) throw new RoutingPolicyEvaluationError("Invalid review session.", 401);
    const review = this.record(sourceOutcomeId, reviewId);
    if (this.telemetry.listOutcomeEvents(review.sourceOutcomeId).some(event => event.type === "learning.paired_review_revoked" && event.payload.reviewId === reviewId)) {
      throw new RoutingPolicyEvaluationError("Review session was revoked.", 401);
    }
    if (this.token(review) !== token || this.now().getTime() >= Date.parse(review.expiresAt)) throw new RoutingPolicyEvaluationError("Review session expired or invalid.", 401);
    return review;
  }

  async prepare(sourceOutcomeId: string, evaluationId: string, value: unknown): Promise<{ reviewId: string; expiresAt: string; token: string }> {
    if (!isRecord(value)) throw new RoutingPolicyEvaluationError("A paired review request is required.");
    exactKeys(value, ["caseId", "requestId", "reviewerPseudonym", "ttlMinutes"]);
    if (typeof value.caseId !== "string" || typeof value.requestId !== "string" || !/^[A-Za-z0-9_.:-]{8,120}$/.test(value.requestId) ||
        typeof value.reviewerPseudonym !== "string" || !/^[A-Za-z0-9_-]{1,64}$/.test(value.reviewerPseudonym) ||
        typeof value.ttlMinutes !== "number" || !Number.isInteger(value.ttlMinutes) || value.ttlMinutes < 1 || value.ttlMinutes > 30) {
      throw new RoutingPolicyEvaluationError("Use an opaque request/reviewer code and a 1–30 minute review session.");
    }
    const id = digest({ sourceOutcomeId, requestId: value.requestId });
    const prior = this.telemetry.listOutcomeEvents(sourceOutcomeId).find(event => event.type === "learning.paired_review_prepared" && event.id === id);
    if (prior) {
      const review = prior.payload.review as ReviewRecord;
      if (review.evaluationId !== evaluationId || review.caseId !== value.caseId || review.reviewerPseudonym !== value.reviewerPseudonym) {
        throw new RoutingPolicyEvaluationError("Review request identity conflicts with its original scope.", 409);
      }
      this.current(review);
      return { reviewId: id, expiresAt: review.expiresAt, token: this.token(review) };
    }
    const frame = this.frame(sourceOutcomeId, evaluationId, value.caseId);
    // Confirm encrypted material is accessible before issuing a review session.
    await this.material(frame.pair.candidate); await this.material(frame.pair.baseline);
    if (this.frame(sourceOutcomeId, evaluationId, value.caseId).sha256 !== frame.sha256) throw new RoutingPolicyEvaluationError("Review inputs changed while preparing material.", 409);
    if (this.telemetry.listOutcomeEvents(sourceOutcomeId).some(event => event.id === id)) return this.prepare(sourceOutcomeId, evaluationId, value);
    const reverse = randomBytes(1)[0]! % 2 === 1;
    const review: ReviewRecord = { version: 1, id, sourceOutcomeId, evaluationId, caseId: value.caseId,
      requestId: value.requestId, reviewerPseudonym: value.reviewerPseudonym, caseSha256: frame.sha256,
      nonce: randomBytes(24).toString("base64url"), createdAt: this.now().toISOString(),
      expiresAt: new Date(this.now().getTime() + value.ttlMinutes * 60000).toISOString(),
      labels: reverse ? { A: "baseline", B: "candidate" } : { A: "candidate", B: "baseline" } };
    await this.event(review, "learning.paired_review_prepared", id, { review });
    return { reviewId: id, expiresAt: review.expiresAt, token: this.token(review) };
  }

  private async material(arm: PolicyArmExecutionEvidence) {
    const outcome = arm.targetOutcomeId && this.telemetry.getOutcome(arm.targetOutcomeId);
    if (!outcome) throw new RoutingPolicyEvaluationError("Review task is unavailable.", 409);
    const outputs: Array<{ mimeType: string; text: string }> = [];
    let bytes = Buffer.byteLength(JSON.stringify({ request: outcome.contract.requestedOutcome, criteria: outcome.contract.acceptanceCriteria }), "utf8");
    if (bytes > 400000) throw new RoutingPolicyEvaluationError("Review task material exceeds the bounded package.", 409);
    for (const reference of arm.artifacts) {
      const artifact = this.telemetry.listOutcomeArtifacts(outcome.id).find(item => item.id === reference.id);
      if (!artifact?.localTreasuryId || !/^(text\/|application\/json$|image\/svg\+xml$)/.test(artifact.mimeType)) {
        throw new RoutingPolicyEvaluationError("This review requires supported encrypted text artifacts; no partial package was issued.", 409);
      }
      const stored = await this.treasury.get(artifact.localTreasuryId);
      try {
        bytes += stored.content.length;
        if (stored.metadata.outcomeId !== outcome.id || stored.metadata.contentHash !== reference.sha256 || bytes > 400000) {
          throw new RoutingPolicyEvaluationError("Review material is changed, out of scope or exceeds the bounded package.", 409);
        }
        let text: string;
        try { text = new TextDecoder("utf-8", { fatal: true }).decode(stored.content); }
        catch { throw new RoutingPolicyEvaluationError("Review text is not valid UTF-8.", 409); }
        outputs.push({ mimeType: artifact.mimeType, text });
      } finally { stored.content.fill(0); }
    }
    return { request: outcome.contract.requestedOutcome, criteria: outcome.contract.acceptanceCriteria,
      outputs, canAccept: arm.state === "completed" && outputs.length > 0 && arm.verificationCounts.failed === 0 &&
        arm.verificationCounts.unavailable === 0 && arm.verificationCounts.requires_human === 0 };
  }

  async view(reviewId: string, token: string) {
    const review = this.authorize(reviewId, token), frame = this.current(review);
    const A = await this.material(frame.pair[review.labels.A]), B = await this.material(frame.pair[review.labels.B]);
    this.authorize(reviewId, token); this.current(review);
    const locked = this.locked(review);
    const registration = this.evaluations.getRegistration(review.sourceOutcomeId, review.evaluationId).registration;
    const minimumAcceptedQuality = registration.preregistration.families.find(family => family.id === registration.targetFamilyId)!
      .cases.find(item => item.id === review.caseId)!.minimumAcceptedQuality;
    return { version: 1, reviewId, caseSha256: review.caseSha256, expiresAt: review.expiresAt,
      A, B, minimumAcceptedQuality, decision: locked?.decision ?? null, locked: Boolean(locked), presentationBlinded: true, reviewerIdentityVerified: false,
      referenceCoverage: "task_request_and_declared_outputs_only",
      limitation: "Route metadata is hidden; output content can still reveal its origin. This session does not verify reviewer independence." };
  }

  private locked(review: ReviewRecord, events = this.telemetry.listOutcomeEvents(review.sourceOutcomeId)): LockedReview | undefined {
    return events.find(event => event.type === "learning.paired_review_locked" &&
      event.payload.reviewId === review.id)?.payload.receipt as LockedReview | undefined;
  }

  async lock(reviewId: string, token: string, value: unknown): Promise<LockedReview> {
    const review = this.authorize(reviewId, token), frame = this.current(review);
    if (!isRecord(value)) throw new RoutingPolicyEvaluationError("A paired review decision is required.");
    exactKeys(value, ["expectedCaseSha256", "A", "B", "metadataConsulted", "originIdentified"]);
    if (value.expectedCaseSha256 !== review.caseSha256 || typeof value.metadataConsulted !== "boolean" || typeof value.originIdentified !== "boolean") {
      throw new RoutingPolicyEvaluationError("The review requires its exact inspected fingerprint and disclosure flags.", 409);
    }
    for (const label of ["A", "B"] as const) {
      const score = value[label];
      if (!isRecord(score)) throw new RoutingPolicyEvaluationError("Both labeled outputs require a decision.");
      exactKeys(score, ["verdict", "qualityScore", "activeReviewMinutes"]);
      const verdict = score.verdict;
      const qualityValid = verdict === "unassessable" ? score.qualityScore === null :
        typeof score.qualityScore === "number" && Number.isFinite(score.qualityScore) && score.qualityScore >= 0 && score.qualityScore <= 1;
      if (typeof verdict !== "string" || !["accepted", "rejected", "unassessable"].includes(verdict) || !qualityValid || typeof score.activeReviewMinutes !== "number" ||
          !Number.isFinite(score.activeReviewMinutes) || score.activeReviewMinutes < 0 || score.activeReviewMinutes > 480) {
        throw new RoutingPolicyEvaluationError("Review decisions require an explicit verdict, quality score 0–1 where assessable and nonnegative active minutes.");
      }
      const arm = frame.pair[review.labels[label]];
      const registration = this.evaluations.getRegistration(review.sourceOutcomeId, review.evaluationId).registration;
      const minimum = registration.preregistration.families.find(family => family.id === registration.targetFamilyId)!
        .cases.find(item => item.id === review.caseId)!.minimumAcceptedQuality;
      if (verdict === "accepted" && (arm.state !== "completed" || !arm.artifacts.length || arm.verificationCounts.failed > 0 ||
          arm.verificationCounts.unavailable > 0 || arm.verificationCounts.requires_human > 0 || Number(score.qualityScore) < minimum)) {
        throw new RoutingPolicyEvaluationError("An accepted output must satisfy the frozen case floor and required verification.");
      }
    }
    await this.material(frame.pair.candidate); await this.material(frame.pair.baseline); this.authorize(reviewId, token); this.current(review);
    const raw = value as unknown as PairReviewDecision;
    const normalized = (score: PairReviewScore): PairReviewScore => ({ verdict: score.verdict, qualityScore: score.qualityScore, activeReviewMinutes: score.activeReviewMinutes });
    const decision: PairReviewDecision = { expectedCaseSha256: raw.expectedCaseSha256, A: normalized(raw.A), B: normalized(raw.B),
      metadataConsulted: raw.metadataConsulted, originIdentified: raw.originIdentified };
    const decisionSha256 = digest(decision), prior = this.locked(review);
    if (prior) {
      if (prior.decisionSha256 !== decisionSha256) throw new RoutingPolicyEvaluationError("This paired review is already locked; it cannot be overwritten.", 409);
      return structuredClone(prior);
    }
    const receipt: LockedReview = { version: 1, reviewId, decisionSha256, decision: structuredClone(decision),
      lockedAt: this.now().toISOString(), presentationBlinded: true, reviewerIdentityVerified: false, promotionEligible: false };
    await this.event(review, "learning.paired_review_locked", digest({ locked: review.id }), { reviewId, receipt });
    return receipt;
  }

  async unblind(sourceOutcomeId: string, reviewId: string) {
    const review = this.record(sourceOutcomeId, reviewId); this.current(review);
    const receipt = this.locked(review);
    if (!receipt) throw new RoutingPolicyEvaluationError("Lock both judgments before revealing the route assignment.", 409);
    const id = digest({ unblinded: review.id });
    if (!this.telemetry.listOutcomeEvents(sourceOutcomeId).some(event => event.id === id)) {
      await this.event(review, "learning.paired_review_unblinded", id, { reviewId });
    }
    return { reviewId, labels: review.labels, receipt, reviewerPseudonym: review.reviewerPseudonym, reviewerIdentityVerified: false, promotionEligible: false };
  }

  async revoke(sourceOutcomeId: string, reviewId: string): Promise<void> {
    const review = this.record(sourceOutcomeId, reviewId), id = digest({ revoked: review.id });
    if (!this.telemetry.listOutcomeEvents(sourceOutcomeId).some(event => event.id === id)) {
      await this.event(review, "learning.paired_review_revoked", id, { reviewId });
    }
  }

  private async event(review: ReviewRecord, type: string, id: string, payload: Record<string, unknown>) {
    const source = this.telemetry.getOutcome(review.sourceOutcomeId)!;
    await this.telemetry.appendOutcomeEvent({ id, outcomeId: review.sourceOutcomeId,
      sequence: this.telemetry.nextOutcomeEventSequence(review.sourceOutcomeId), graphRevision: source.graph.revision,
      type, payload, timestamp: this.now().toISOString() });
  }
}

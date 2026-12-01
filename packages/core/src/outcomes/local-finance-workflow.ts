import { createHash } from "node:crypto";
import type { ArtifactRef, OutcomeRecord } from "@orchize/contracts";
import type { TelemetryStore } from "../telemetry/telemetry-store.js";
import { TreasuryUnavailableError, type ContextTreasury } from "./context-treasury.js";
import { parseLocalFinancePrompt } from "./local-finance.js";
import type { OutcomeService } from "./outcome-service.js";

const WORKFLOW = "local_finance_request_v1";
const REQUEST_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{7,127}$/;
const ARTIFACT_MIME: Readonly<Record<string, string>> = {
  "finance-source": "application/json", "finance-report": "application/json",
  "finance-summary": "text/markdown", "finance-sheet": "text/csv"
};
export const FINANCE_PAGE_LIMIT = 16_000;
const MAX_ARTIFACT_BYTES = 2_000_000;

export class LocalFinanceWorkflowError extends Error {
  constructor(readonly code: string, readonly status: number, message: string) { super(message); }
}
export interface FinanceRequestIdentity { workflow: typeof WORKFLOW; requestId: string; inputHash: string }
export interface FinanceRequestStatus {
  requestId: string; inputHash: string; outcomeId: string; status: OutcomeRecord["status"];
  nodeStatus: string; cashUsd: number; humanReviewRequired: true; recovered: boolean;
  artifacts: Array<Pick<ArtifactRef, "id" | "kind" | "mimeType" | "sizeBytes" | "contentHash" | "verificationState">>;
}

export function financeOutcomeId(requestId: string): string {
  if (typeof requestId !== "string" || !REQUEST_ID.test(requestId)) throw invalid("A stable finance requestId of 8–128 permitted characters is required.");
  return `finance-${sha256(`${WORKFLOW}\0${requestId}`)}`;
}

export function financeRequestIdentity(requestId: string, prompt: string): FinanceRequestIdentity {
  financeOutcomeId(requestId);
  if (typeof prompt !== "string") throw invalid("A sole typed finance prompt is required.");
  try {
    if (!parseLocalFinancePrompt(prompt)) throw new Error();
  } catch {
    throw invalid("Finance input must be one valid bounded orchize-finance-v1 JSON block with no additional instructions or ambiguous fields.");
  }
  return { workflow: WORKFLOW, requestId, inputHash: sha256(prompt) };
}

export function hasFinanceRequestMarker(outcome: OutcomeRecord): boolean {
  return outcome.graph.nodes.some((node) => (node.executorConfig?.localFinanceRequest as Partial<FinanceRequestIdentity> | undefined)?.workflow === WORKFLOW);
}

export function assertFinanceRequest(outcome: OutcomeRecord | undefined, requestId: string, inputHash?: string): OutcomeRecord {
  const node = outcome?.graph.nodes[0];
  const marker = node?.executorConfig?.localFinanceRequest as Partial<FinanceRequestIdentity> | undefined;
  if (!outcome || outcome.id !== financeOutcomeId(requestId) || outcome.contract.taskFamily !== "local_finance_reconciliation" ||
      outcome.graph.nodes.length !== 1 || node?.id !== "local-finance" || marker?.workflow !== WORKFLOW || marker.requestId !== requestId ||
      typeof marker.inputHash !== "string" || marker.inputHash !== sha256(node.taskSpec.originalPrompt)) {
    throw new LocalFinanceWorkflowError("not_found", 404, "Finance request not found.");
  }
  if (inputHash !== undefined && marker.inputHash !== inputHash) {
    throw new LocalFinanceWorkflowError("request_conflict", 409, "This finance requestId is already bound to different input. Recover the original request instead of resubmitting changed input.");
  }
  return outcome;
}

export function financeTreasuryLocked(): LocalFinanceWorkflowError {
  return new LocalFinanceWorkflowError("treasury_locked", 503, "Local finance storage is locked. Restore the runtime's Treasury key, then retry with the same requestId.");
}

/** Narrow facade: no caller-provided graph, executor, model, path, or approval. */
export class LocalFinanceWorkflow {
  constructor(private readonly outcomes: OutcomeService, private readonly telemetry: TelemetryStore, private readonly treasury: ContextTreasury) {}

  async start(value: unknown): Promise<FinanceRequestStatus> {
    if (!value || typeof value !== "object" || Array.isArray(value) || Object.keys(value).length !== 2 ||
        Object.keys(value).some((key) => key !== "requestId" && key !== "prompt")) throw invalid("Finance start accepts only requestId and prompt.");
    const { requestId, prompt } = value as { requestId: string; prompt: string };
    const { recovered } = await this.outcomes.submitLocalFinance(requestId, prompt);
    return this.status(requestId, recovered);
  }

  status(requestId: string, recovered = true): FinanceRequestStatus {
    const outcome = assertFinanceRequest(this.telemetry.getOutcome(financeOutcomeId(requestId)), requestId);
    const marker = outcome.graph.nodes[0]!.executorConfig!.localFinanceRequest as FinanceRequestIdentity;
    const artifacts = this.telemetry.listOutcomeArtifacts(outcome.id);
    return {
      requestId, inputHash: marker.inputHash, outcomeId: outcome.id, status: outcome.status,
      nodeStatus: outcome.graph.nodes[0]!.status, cashUsd: this.telemetry.listExecutionAttempts(outcome.id).reduce((total, attempt) => total + attempt.cashUsd, 0),
      humanReviewRequired: true, recovered,
      artifacts: artifacts.filter((artifact) => allowedArtifact(artifact, outcome.id)).map(({ id, kind, mimeType, sizeBytes, contentHash, verificationState }) =>
        ({ id, kind, mimeType, sizeBytes, contentHash, verificationState }))
    };
  }

  async artifact(requestId: string, artifactId: string, options: { offset?: number; limit?: number } = {}) {
    const outcome = assertFinanceRequest(this.telemetry.getOutcome(financeOutcomeId(requestId)), requestId);
    if (typeof artifactId !== "string" || !/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/.test(artifactId)) throw invalid("A valid finance artifact ID is required.");
    const artifact = this.telemetry.listOutcomeArtifacts(outcome.id).find((item) => item.id === artifactId);
    if (!artifact || !allowedArtifact(artifact, outcome.id) || !artifact.localTreasuryId) {
      throw new LocalFinanceWorkflowError("not_found", 404, "Finance artifact not found.");
    }
    if (!Number.isSafeInteger(artifact.sizeBytes) || artifact.sizeBytes < 0 || artifact.sizeBytes > MAX_ARTIFACT_BYTES) throw integrity();
    const offset = options.offset ?? 0, limit = options.limit ?? 8_000;
    if (!Number.isSafeInteger(offset) || offset < 0 || !Number.isSafeInteger(limit) || limit < 2 || limit > FINANCE_PAGE_LIMIT) throw invalid("Artifact offset must be a nonnegative integer and limit must be 2–16000 UTF-16 units.");
    let stored;
    try { this.treasury.assertReady(); stored = await this.treasury.get(artifact.localTreasuryId); }
    catch (error) { if (error instanceof TreasuryUnavailableError) throw financeTreasuryLocked(); throw integrity(); }
    try {
      if (artifact.localTreasuryId !== artifact.id || stored.metadata.artifactId !== artifact.id || stored.metadata.outcomeId !== outcome.id ||
          stored.metadata.mimeType !== artifact.mimeType || stored.metadata.contentHash !== artifact.contentHash ||
          stored.metadata.dataPolicyFingerprint !== artifact.dataPolicyFingerprint ||
          stored.metadata.sizeBytes !== artifact.sizeBytes || stored.content.length !== artifact.sizeBytes ||
          sha256(stored.content) !== artifact.contentHash) throw integrity();
      let content: string;
      try { content = new TextDecoder("utf-8", { fatal: true }).decode(stored.content); } catch { throw integrity(); }
      if (offset > content.length || splitsSurrogate(content, offset)) throw invalid("Artifact offset must be within the text and on a Unicode character boundary.");
      let end = Math.min(content.length, offset + limit);
      if (splitsSurrogate(content, end)) end--;
      return {
        requestId, outcomeId: outcome.id, artifactId: artifact.id, kind: artifact.kind, mimeType: artifact.mimeType,
        contentHash: artifact.contentHash, sizeBytes: artifact.sizeBytes, verificationState: artifact.verificationState,
        offset, limit, totalCharacters: content.length, nextOffset: end < content.length ? end : null,
        content: content.slice(offset, end), encoding: "utf-8", offsetUnit: "utf16", integrityVerified: true
      };
    } finally { stored.content.fill(0); }
  }
}

function allowedArtifact(artifact: ArtifactRef, outcomeId: string): boolean {
  return artifact.outcomeId === outcomeId && artifact.producingNodeId === "local-finance" && ARTIFACT_MIME[artifact.kind] === artifact.mimeType;
}
function splitsSurrogate(text: string, offset: number): boolean {
  return offset > 0 && offset < text.length && /[\uD800-\uDBFF]/.test(text[offset - 1]!) && /[\uDC00-\uDFFF]/.test(text[offset]!);
}
function sha256(value: string | Uint8Array): string { return createHash("sha256").update(value).digest("hex"); }
function invalid(message: string): LocalFinanceWorkflowError { return new LocalFinanceWorkflowError("invalid_request", 400, message); }
function integrity(): LocalFinanceWorkflowError { return new LocalFinanceWorkflowError("artifact_integrity_failed", 409, "Finance artifact integrity could not be verified."); }

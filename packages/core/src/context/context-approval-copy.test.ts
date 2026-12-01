import assert from "node:assert/strict";
import { test } from "node:test";
import { contextApprovalCopy, readOnlyRouteApprovalCopy } from "./context-approval-copy.js";

test("approval copy explains the action, recipient, allowance and limits without internal identifiers", () => {
  const copy = contextApprovalCopy({ sourceCount: 6, recursive: false, experiment: true });
  assert.match(copy.reason, /same 6 documents/);
  assert.match(copy.reason, /OpenAI through your Codex account/);
  assert.match(copy.reason, /No extra API charges/);
  assert.match(copy.reason, /Approve once for both parts/);
  assert.match(copy.reason, /ten-minute limit/);
  assert.doesNotMatch(copy.reason, /sha256|preregister|corpus|scope hash|model\/effort|idempotency|route basis/i);
  const trial = contextApprovalCopy({ sourceCount: 1, recursive: false, arm: "deterministic-retrieval" });
  assert.match(trial.reason, /selected sections/);
  assert.match(trial.reason, /the document supplied/);
});

test("subscription copy and paid-provider copy do not confuse existing allowance with API charges", () => {
  const codex = readOnlyRouteApprovalCopy({ providers: ["codex"], budgetUsd: 0.5, adaptive: true });
  assert.match(codex.reason, /No extra API charges/);
  assert.doesNotMatch(codex.reason, /\$0.50/);
  const agy = readOnlyRouteApprovalCopy({ providers: ["antigravity"], budgetUsd: 0, adaptive: false });
  assert.match(agy.reason, /Google AI \(Antigravity\)/);
  assert.match(agy.reason, /No extra API charges/);
  const paid = readOnlyRouteApprovalCopy({ providers: ["anthropic"], budgetUsd: 0.5, adaptive: false });
  assert.match(paid.reason, /Anthropic/);
  assert.match(paid.reason, /\$0.50/);
  assert.doesNotMatch(paid.reason, /No extra API charges/);
});

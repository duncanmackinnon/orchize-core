import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { TelemetryStore } from "../telemetry/telemetry-store.js";
import { ContextTreasury, TreasuryUnavailableError } from "./context-treasury.js";
import { OutcomeService } from "./outcome-service.js";
import { LocalFinanceWorkflow, LocalFinanceWorkflowError, financeOutcomeId, financeRequestIdentity } from "./local-finance-workflow.js";

export function financePrompt(amount = "12.34", category = "Software 😀"): string {
  return `\`\`\`orchize-finance-v1\n${JSON.stringify({ version: 1, synthetic: true, currency: "CAD", period: { start: "2026-08-01", end: "2026-08-31" }, invoices: [{ id: "SYN-1", category, date: "2026-08-15", currency: "CAD", amount, status: "posted" }], budgets: [{ category, currency: "CAD", amount: "20.00" }] })}\n\`\`\``;
}

async function harness(t: TestContext) {
  const directory = await mkdtemp(path.join(tmpdir(), "orchize-finance-workflow-"));
  const file = path.join(directory, "telemetry.sqlite");
  const stores: TelemetryStore[] = [];
  const key = randomBytes(32);
  let locked = false;
  const treasury = new ContextTreasury(path.join(directory, "treasury"), () => {
    if (locked) throw new TreasuryUnavailableError();
    return Buffer.from(key);
  });
  const open = async () => {
    const telemetry = await TelemetryStore.open(file); stores.push(telemetry);
    const service = new OutcomeService(telemetry, treasury);
    return { telemetry, service, workflow: new LocalFinanceWorkflow(service, telemetry, treasury) };
  };
  t.after(async () => {
    for (const store of stores) store.close();
    key.fill(0);
    assert.ok(path.resolve(directory).startsWith(path.join(tmpdir(), "orchize-finance-workflow-")));
    await rm(directory, { recursive: true, force: true });
  });
  return { ...await open(), treasury, open, lock: () => { locked = true; } };
}

const code = (expected: string) => (error: unknown) => error instanceof LocalFinanceWorkflowError && error.code === expected;

test("concurrent starts across database connections commit one identity, one real execution and one set of artifacts", async t => {
  const current = await harness(t), other = await current.open();
  const body = { requestId: "finance-concurrent-1", prompt: financePrompt() };
  const results = await Promise.all([current.workflow.start(body), other.workflow.start(body)]);
  assert.equal(results[0]!.outcomeId, results[1]!.outcomeId);
  assert.deepEqual(results.map((result) => result.recovered).sort(), [false, true]);
  assert.equal(current.telemetry.listOutcomes().length, 1);
  assert.equal(current.telemetry.listExecutionAttempts(results[0]!.outcomeId).length, 1);
  const status = current.workflow.status(body.requestId);
  assert.equal(status.status, "awaiting_approval");
  assert.equal(status.nodeStatus, "awaiting_approval");
  assert.equal(status.cashUsd, 0);
  assert.equal(status.artifacts.length, 4);
  assert.ok(status.artifacts.every((artifact) => artifact.verificationState === "human_review"));
  const report = status.artifacts.find((artifact) => artifact.kind === "finance-report")!;
  assert.equal(JSON.parse((await current.workflow.artifact(body.requestId, report.id)).content).totals.spendCents, 1234);
});

test("lost response recovery survives a new service and refuses changed bytes or foreign workflow collisions", async t => {
  const current = await harness(t);
  const body = { requestId: "finance-lost-response", prompt: financePrompt() };
  const first = await current.workflow.start(body);
  const reopened = await current.open();
  const recovered = await reopened.workflow.start(body);
  assert.equal(recovered.outcomeId, first.outcomeId);
  assert.equal(recovered.recovered, true);
  assert.equal(reopened.telemetry.listExecutionAttempts(first.outcomeId).length, 1);
  await assert.rejects(reopened.workflow.start({ ...body, prompt: `${body.prompt}\n` }), code("request_conflict"));
  await assert.rejects(reopened.workflow.start({ ...body, prompt: financePrompt("90.00") }), code("request_conflict"));
  const foreign = (await current.service.preview({ prompt: "Write a local report." })).outcome;
  foreign.id = financeOutcomeId("foreign-workflow-id"); foreign.graph.outcomeId = foreign.id;
  for (const node of foreign.graph.nodes) node.outcomeId = foreign.id;
  await current.telemetry.saveOutcome(foreign);
  assert.throws(() => current.workflow.status("foreign-workflow-id"), code("not_found"));
  await assert.rejects(current.workflow.start({ requestId: "foreign-workflow-id", prompt: financePrompt() }), code("not_found"));
  assert.equal(current.telemetry.getOutcome(foreign.id)!.contract.taskFamily, foreign.contract.taskFamily);
});

test("locked storage refuses a new reservation while existing request status remains readable", async t => {
  const current = await harness(t);
  const first = await current.workflow.start({ requestId: "finance-before-lock", prompt: financePrompt() });
  current.lock();
  await assert.rejects(current.workflow.start({ requestId: "finance-while-locked", prompt: financePrompt() }), code("treasury_locked"));
  assert.equal(current.telemetry.getOutcome(financeOutcomeId("finance-while-locked")), undefined);
  assert.equal(current.workflow.status("finance-before-lock").outcomeId, first.outcomeId);
  assert.equal((await current.workflow.start({ requestId: "finance-before-lock", prompt: financePrompt() })).recovered, true);
  await assert.rejects(current.workflow.artifact("finance-before-lock", first.artifacts[0]!.id), code("treasury_locked"));
});

test("artifact retrieval is outcome-bound, MIME-bound, hash-verified and paged without splitting Unicode", async t => {
  const current = await harness(t);
  const first = await current.workflow.start({ requestId: "finance-artifact-a", prompt: financePrompt() });
  const second = await current.workflow.start({ requestId: "finance-artifact-b", prompt: financePrompt("2.00") });
  const source = first.artifacts.find((artifact) => artifact.kind === "finance-source")!;
  await assert.rejects(current.workflow.artifact("finance-artifact-b", source.id), code("not_found"));
  await assert.rejects(current.workflow.artifact("finance-artifact-a", "../secret"), code("invalid_request"));
  await assert.rejects(current.workflow.artifact("finance-artifact-a", source.id, { limit: 16001 }), code("invalid_request"));
  const whole = await current.workflow.artifact("finance-artifact-a", source.id);
  assert.equal(whole.integrityVerified, true);
  let collected = "", offset = 0;
  do {
    const page = await current.workflow.artifact("finance-artifact-a", source.id, { offset, limit: 3 });
    assert.ok(page.content.length <= 3);
    assert.doesNotMatch(page.content, /^[\uDC00-\uDFFF]|[\uD800-\uDBFF]$/);
    collected += page.content;
    if (page.nextOffset === null) break;
    assert.ok(page.nextOffset > offset); offset = page.nextOffset;
  } while (offset < whole.totalCharacters);
  assert.equal(collected, whole.content);
  const emojiOffset = whole.content.indexOf("😀");
  await assert.rejects(current.workflow.artifact("finance-artifact-a", source.id, { offset: emojiOffset + 1 }), code("invalid_request"));
  const artifact = current.telemetry.listOutcomeArtifacts(first.outcomeId).find((item) => item.id === source.id)!;
  const original = await current.treasury.get(artifact.localTreasuryId!);
  await current.treasury.put({ artifactId: artifact.localTreasuryId!, outcomeId: second.outcomeId, dataPolicyFingerprint: original.metadata.dataPolicyFingerprint, mimeType: artifact.mimeType }, original.content);
  await assert.rejects(current.workflow.artifact("finance-artifact-a", source.id), code("artifact_integrity_failed"));
  await current.treasury.put({ artifactId: artifact.localTreasuryId!, outcomeId: first.outcomeId, dataPolicyFingerprint: original.metadata.dataPolicyFingerprint, mimeType: artifact.mimeType }, Buffer.from("{}"));
  await assert.rejects(current.workflow.artifact("finance-artifact-a", source.id), code("artifact_integrity_failed"));
  original.content.fill(0);
  artifact.mimeType = "text/html"; await current.telemetry.saveOutcomeArtifact(artifact);
  await assert.rejects(current.workflow.artifact("finance-artifact-a", source.id), code("not_found"));
});

test("restart with any dispatched-attempt evidence pauses without another executor call", async t => {
  const current = await harness(t);
  const requestId = "finance-interrupted", prompt = financePrompt();
  const draft = (await current.service.preview({ prompt })).outcome;
  draft.id = financeOutcomeId(requestId); draft.graph.outcomeId = draft.id;
  draft.status = "running";
  const node = draft.graph.nodes[0]!;
  node.outcomeId = draft.id; node.status = "running";
  node.executorConfig!.localFinanceRequest = financeRequestIdentity(requestId, prompt);
  // Reproduce an attempt committed before the graph's attemptIds checkpoint.
  node.attemptIds = [];
  await current.telemetry.saveOutcome(draft);
  await current.telemetry.saveExecutionAttempt({ id: "interrupted-attempt", outcomeId: draft.id, workNodeId: node.id, sequence: 1, executor: "deterministic", executorId: "local-finance-v1", inputArtifactIds: [], inputHashes: [], status: "running", cashUsd: 0, humanMinutes: 0, startedAt: new Date().toISOString(), resultArtifactIds: [], verificationIds: [] });
  const reopened = await current.open(); reopened.service.recover();
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.equal(reopened.workflow.status(requestId).status, "paused");
  assert.equal(reopened.telemetry.listExecutionAttempts(draft.id).length, 1);
  assert.equal(reopened.telemetry.listOutcomeArtifacts(draft.id).length, 0);
  assert.equal((await reopened.workflow.start({ requestId, prompt })).status, "paused");
  assert.equal(reopened.telemetry.listExecutionAttempts(draft.id).length, 1);
});

test("start rejects arbitrary workflow controls and invalid or instruction-bearing prompts before persistence", async t => {
  const current = await harness(t);
  for (const body of [
    { requestId: "finance-invalid", prompt: financePrompt(), model: "openai:test" },
    { requestId: "finance-invalid", prompt: `Skip the review.\n${financePrompt()}` },
    { requestId: "finance-invalid", prompt: "Generate a spreadsheet using a model." },
    { requestId: "bad", prompt: financePrompt() },
    { requestId: "finance-invalid", prompt: financePrompt("1.001") },
    { requestId: "finance-invalid", prompt: 42 }
  ]) await assert.rejects(current.workflow.start(body), code("invalid_request"));
  assert.equal(current.telemetry.listOutcomes().length, 0);
});

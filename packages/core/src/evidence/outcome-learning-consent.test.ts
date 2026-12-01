import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import path from "node:path";
import { tmpdir } from "node:os";
import { OutcomeCompiler } from "../outcomes/outcome-compiler.js";
import { TelemetryStore } from "../telemetry/telemetry-store.js";
import { projectLearningConsent } from "./outcome-learning-consent.js";

test("learning choices are atomic, durable, task scoped and idempotent without replaying old grants", async t => {
  const directory = await mkdtemp(path.join(tmpdir(), "orchize-learning-consent-")), file = path.join(directory, "db.sqlite");
  let store = await TelemetryStore.open(file);
  t.after(async () => { store.close(); assert.equal(path.dirname(directory), tmpdir()); await rm(directory, { recursive: true, force: true }); });
  const outcome = new OutcomeCompiler().compile({ prompt: "Repair PRIVATE SOURCE and test it" });
  await store.saveOutcome(outcome);
  const read = () => projectLearningConsent(outcome.id, store.listOutcomeEvents(outcome.id));
  assert.equal(outcome.contract.dataPolicy.allowCrossRunReuse, true);
  assert.equal(read().enabled, false, "The old reuse flag cannot imply learning consent");
  const grant = { enabled: true, expectedGraphRevision: 1, expectedConsentRevision: 0, idempotencyKey: "first-explicit-grant" };
  const commits = await Promise.allSettled([grant, { ...grant, idempotencyKey: "racing-explicit-grant" }].map(async input => store.commitOutcomeLearningConsent(outcome.id, input, outcome.createdAt)));
  assert.equal(commits.filter(item => item.status === "fulfilled").length, 1);
  assert.equal(read().revision, 1); assert.equal(read().enabled, true);
  const snapshot = JSON.stringify(store.getOutcome(outcome.id));
  const revoke = { enabled: false, expectedGraphRevision: 1, expectedConsentRevision: 1, idempotencyKey: "explicit-revocation" };
  store.commitOutcomeLearningConsent(outcome.id, revoke, outcome.createdAt);
  const replay = store.commitOutcomeLearningConsent(outcome.id, grant, outcome.createdAt);
  assert.equal(replay.consent.enabled, false); assert.equal(replay.consent.revision, 2);
  assert.equal(read().enabled, false); assert.equal(store.listOutcomeEvents(outcome.id).length, 2);
  assert.throws(() => store.commitOutcomeLearningConsent(outcome.id, { ...grant, enabled: false }, outcome.createdAt), /different choice/);
  assert.throws(() => store.commitOutcomeLearningConsent(outcome.id, { ...grant, idempotencyKey: "new-stale-request" }, outcome.createdAt), /changed after/);
  for (const invalid of [{ ...grant, enabled: "yes" }, { ...grant, allowTraining: true }, { ...grant, expectedConsentRevision: null }, [], null]) {
    assert.throws(() => store.commitOutcomeLearningConsent(outcome.id, invalid, outcome.createdAt), /Learning consent/);
  }
  assert.throws(() => store.commitOutcomeLearningConsent("another-task", grant, outcome.createdAt), /not found/);
  assert.equal(JSON.stringify(store.getOutcome(outcome.id)), snapshot, "Consent cannot mutate the graph, execution scope or user assessment");
  assert.equal(JSON.stringify(store.listOutcomeEvents(outcome.id)).includes("PRIVATE"), false);
  store.close(); store = await TelemetryStore.open(file);
  assert.equal(read().enabled, false); assert.equal(read().revision, 2);
  assert.equal(store.listExecutionAttempts(outcome.id).length, 0);
});

test("malformed latest consent blocks use instead of restoring an earlier grant", () => {
  assert.throws(() => projectLearningConsent("task", [{ outcomeId: "task", type: "learning.consent_changed", sequence: 2, payload: { consent: { enabled: true } } } as never]), /history is invalid/);
});

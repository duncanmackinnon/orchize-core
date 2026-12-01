import test from "node:test";
import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { TelemetryStore } from "../telemetry/telemetry-store.js";
import { OutcomeService } from "../outcomes/outcome-service.js";
import { ContextTreasury } from "../outcomes/context-treasury.js";
import { collectRequestLineage } from "./outcome-request-lineage.js";

test("request revisions remain inspectable after replan and SQLite reopen without putting private text into learning metadata", async t => {
  const folder = await mkdtemp(path.join(tmpdir(), "orchize-request-history-")), file = path.join(folder, "db.sqlite");
  let store = await TelemetryStore.open(file);
  const secret = randomBytes(32), treasury = new ContextTreasury(path.join(folder, "treasury"), () => Buffer.from(secret));
  let service = new OutcomeService(store, treasury);
  t.after(async () => { store.close(); secret.fill(0); await rm(folder, { recursive: true, force: true }); });
  const original = "Summarize this supplied text.\r\n" + "PRIVATE <script>source</script> α ".repeat(200) + "\uD800";
  const preview = await service.preview({ prompt: original, autonomyMode: "preview", limits: { cashUsd: 0 } });
  const outcome = await service.create({ preview: preview.outcome, confirmed: false });
  const revised = "Summarize the supplied facts in three points. PRIVATE REVISED REQUEST";
  await service.control(outcome.id, { action: "replan", expectedGraphRevision: 1, revisedPrompt: revised });
  const details = await service.getDetails(outcome.id), lineage = details.requestLineage!;
  assert.equal(lineage.complete, true); assert.equal(lineage.revisions.length, 2);
  assert.equal(lineage.currentInputSha256, createHash("sha256").update(revised).digest("hex"));
  assert.equal(lineage.observedInputSha256s.length, 2);
  assert.equal(details.learningEvidence!.originalInputSha256, outcome.originalInputSha256);
  assert.deepEqual(details.learningEvidence!.requestLineage, lineage);
  assert.equal(JSON.stringify(lineage).includes("PRIVATE"), false);
  assert.equal(JSON.stringify(details.learningEvidence).includes("PRIVATE"), false);
  let joined = "", offset: number | null = 0;
  while (offset !== null) {
    const page = service.readRequest(outcome.id, 1, offset);
    assert.ok(page.text.length <= 4000); assert.equal(page.outcomeId, outcome.id);
    joined += page.text; offset = page.nextOffset;
  }
  assert.equal(joined, original);
  assert.equal(service.readRequest(outcome.id, 2, 0).text, revised);
  assert.throws(() => service.readRequest(outcome.id, 1, -1), /valid/);
  assert.throws(() => service.readRequest(outcome.id, 100, 0), /unavailable/);
  assert.throws(() => service.readRequest(outcome.id, 1, original.length + 1), /exceeds/);
  store.close(); store = await TelemetryStore.open(file); service = new OutcomeService(store, treasury);
  assert.deepEqual((await service.getDetails(outcome.id)).requestLineage, lineage);
  assert.equal(service.readRequest(outcome.id, 1, 0).text, original.slice(0, 4000));
  assert.equal(store.listExecutionAttempts(outcome.id).length, 0);
});

test("unknown or conflicting graph input cannot be called complete lineage or an unambiguous request", async t => {
  const folder = await mkdtemp(path.join(tmpdir(), "orchize-request-unknown-")), store = await TelemetryStore.open(path.join(folder, "db.sqlite"));
  const service = new OutcomeService(store, new ContextTreasury(path.join(folder, "treasury"), () => Buffer.alloc(32, 7)));
  t.after(async () => { store.close(); await rm(folder, { recursive: true, force: true }); });
  const preview = await service.preview({ prompt: "Summarize the first private draft.", autonomyMode: "preview" });
  const outcome = await service.create({ preview: preview.outcome, confirmed: false });
  const altered = store.getOutcome(outcome.id)!;
  altered.graph.nodes.push({ ...structuredClone(altered.graph.nodes[0]!), id: "other", taskSpec: {
    ...altered.graph.nodes[0]!.taskSpec, originalPrompt: "Summarize a conflicting private draft." } });
  await store.saveOutcome(altered);
  const lineage = collectRequestLineage(store, altered);
  assert.equal(lineage.complete, false); assert.equal(lineage.currentInputSha256, null);
  assert.equal(lineage.revisions[0]!.status, "ambiguous");
  assert.throws(() => service.readRequest(outcome.id, 1, 0), /unambiguous/);
  altered.graph.nodes = [altered.graph.nodes[0]!]; Reflect.deleteProperty(altered.graph.nodes[0]!.taskSpec, "originalPrompt");
  await store.saveOutcome(altered);
  assert.equal(collectRequestLineage(store, altered).complete, false);
  assert.equal(collectRequestLineage(store, altered).revisions[0]!.status, "unavailable");
});

import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { randomBytes } from "node:crypto";
import { ContextTreasury, InMemoryTreasuryKeyBroker } from "./context-treasury.js";

test("Context Treasury encrypts content and authenticates metadata", async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), "orchize-treasury-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const broker = new InMemoryTreasuryKeyBroker();
  broker.setBase64(randomBytes(32).toString("base64"));
  const treasury = new ContextTreasury(root, () => broker.key());
  const plaintext = Buffer.from("confidential selected source", "utf8");
  const metadata = await treasury.put(
    {
      artifactId: "artifact-1",
      outcomeId: "outcome-1",
      workspaceId: "workspace-1",
      resourceId: "doc-1",
      dataPolicyFingerprint: "policy-1",
      mimeType: "text/plain"
    },
    plaintext
  );
  const raw = await readFile(path.join(root, "artifact-1.treasury"), "utf8");
  assert.equal(raw.includes("confidential selected source"), false);
  const restored = await treasury.get("artifact-1");
  assert.equal(restored.content.toString("utf8"), plaintext.toString("utf8"));
  assert.equal(restored.metadata.contentHash, metadata.contentHash);
  restored.content.fill(0);
});

test("Treasury rejects an invalid key, path escape and tampering", async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), "orchize-treasury-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const broker = new InMemoryTreasuryKeyBroker();
  assert.throws(() => broker.setBase64("short"), /32 bytes/);
  broker.setBase64(randomBytes(32).toString("base64"));
  const treasury = new ContextTreasury(root, () => broker.key());
  await assert.rejects(
    treasury.put(
      {
        artifactId: "../escape",
        outcomeId: "outcome-1",
        dataPolicyFingerprint: "policy-1",
        mimeType: "text/plain"
      },
      Buffer.from("x")
    ),
    /Invalid Treasury artifact ID/
  );
  await treasury.put(
    {
      artifactId: "safe",
      outcomeId: "outcome-1",
      dataPolicyFingerprint: "policy-1",
      mimeType: "text/plain"
    },
    Buffer.from("secret")
  );
  const file = path.join(root, "safe.treasury");
  const envelope = JSON.parse(await readFile(file, "utf8")) as { ciphertext: string };
  envelope.ciphertext = Buffer.from("changed").toString("base64");
  const { writeFile } = await import("node:fs/promises");
  await writeFile(file, JSON.stringify(envelope));
  await assert.rejects(treasury.get("safe"));
});

test("Treasury supports resource purge and full clear", async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), "orchize-treasury-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const key = randomBytes(32);
  const treasury = new ContextTreasury(root, () => Buffer.from(key));
  for (const [artifactId, resourceId] of [
    ["one", "doc-1"],
    ["two", "doc-1"],
    ["three", "doc-2"]
  ] as const) {
    await treasury.put(
      {
        artifactId,
        outcomeId: "outcome-1",
        resourceId,
        dataPolicyFingerprint: "policy-1",
        mimeType: "text/plain"
      },
      Buffer.from(artifactId)
    );
  }
  assert.equal(await treasury.purgeResource("doc-1"), 2);
  assert.equal((await treasury.list()).length, 1);
  assert.equal(await treasury.clear(), 1);
  assert.equal((await treasury.list()).length, 0);
});

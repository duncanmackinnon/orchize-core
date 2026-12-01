import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { openWindowsTreasuryKey } from "./windows-treasury-key.js";
import { ContextTreasury } from "./context-treasury.js";

test("headless Windows key survives concurrent creation and restart without plaintext key storage", { skip: process.platform !== "win32" }, async t => {
  const directory = await mkdtemp(path.join(tmpdir(), "orchize-dpapi-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const [first, second] = await Promise.all([openWindowsTreasuryKey(directory), openWindowsTreasuryKey(directory)]);
  t.after(() => { first.clear(); second.clear(); });
  const a = first.key();
  const b = second.key();
  assert.equal(a.length, 32);
  assert.deepEqual(a, b);
  const stored = await readFile(path.join(directory, "treasury-key.dpapi.json"), "utf8");
  assert.ok(!stored.includes(a.toString("base64")));
  assert.ok(!stored.includes(a.toString("hex")));
  assert.deepEqual(await readdir(directory), ["treasury-key.dpapi.json"]);
  const treasury = new ContextTreasury(path.join(directory, "artifacts"), () => first.key());
  const meta = await treasury.put({ artifactId: "draft", outcomeId: "finance", dataPolicyFingerprint: "local-only", mimeType: "text/plain" }, Buffer.from("a private finance draft"));
  first.clear();
  assert.throws(() => first.key(), /unavailable/);
  const reopened = await openWindowsTreasuryKey(directory);
  t.after(() => reopened.clear());
  const recovered = new ContextTreasury(path.join(directory, "artifacts"), () => reopened.key());
  assert.equal((await recovered.get(meta.artifactId)).content.toString(), "a private finance draft");
  a.fill(0); b.fill(0);
});

test("corrupt Windows key fails closed and is not silently regenerated", { skip: process.platform !== "win32" }, async t => {
  const directory = await mkdtemp(path.join(tmpdir(), "orchize-dpapi-bad-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const target = path.join(directory, "treasury-key.dpapi.json");
  const broken = JSON.stringify({ version: 1, protection: "DPAPI-CurrentUser", protectedKey: Buffer.alloc(32).toString("base64") });
  await writeFile(target, broken);
  await assert.rejects(openWindowsTreasuryKey(directory), /No key was replaced/);
  assert.equal(await readFile(target, "utf8"), broken);
});

test("missing Windows key is not regenerated over existing encrypted artifacts", { skip: process.platform !== "win32" }, async t => {
  const directory = await mkdtemp(path.join(tmpdir(), "orchize-dpapi-missing-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const artifacts = path.join(directory, "artifacts");
  await mkdir(artifacts);
  await writeFile(path.join(artifacts, "preserved.json"), "existing ciphertext");
  const keys = path.join(directory, "keys");
  await assert.rejects(openWindowsTreasuryKey(keys, artifacts), /No key was replaced/);
  assert.deepEqual(await readdir(keys), []);
});

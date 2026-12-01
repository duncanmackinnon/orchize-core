import test from "node:test";
import assert from "node:assert/strict";
import { compressLosslessText, decompressLosslessText } from "./lossless-text.js";

const repeated = (newline = "\n") => Array.from({ length: 100 }, (_, i) =>
  `Routine ledger entry ${String(i).padStart(4, "0")}: amount -000${i}.00; exact big integer 90071992547409930001; retain this text.${newline}`);

test("lossless lines preserve amounts, exceptions, CRLF, offsets and all numeric lexemes", () => {
  const lines = repeated("\r\n");
  lines.splice(38, 0, "🧾 EXCEPTION: void entry 0037; restore the withdrawn correction, not the original.\r\n");
  lines.push("Last line without newline \ud800");
  const original = lines.join("");
  const result = compressLosslessText(original);
  assert.ok(result);
  const restored = decompressLosslessText(result.content);
  assert.equal(restored, original);
  const start = original.indexOf("EXCEPTION");
  assert.equal(restored!.slice(start, start + 70), original.slice(start, start + 70));
  assert.ok(Buffer.byteLength(result.content) < Buffer.byteLength(original) * 0.85);
});

test("unseen exception positions, Unicode and mixed newlines always round trip", () => {
  for (let seed = 0; seed < 40; seed++) {
    const lines = repeated(seed % 2 ? "\r" : "\n");
    lines.splice((seed * 37) % 101, 0, `例外 ${seed}: NEVER OMIT -0.00, null, false, 1e-09, __proto__, \"{x}\", 😀\r\n`);
    const original = lines.join("");
    const result = compressLosslessText(original);
    assert.ok(result);
    assert.equal(decompressLosslessText(result.content), original);
  }
});

test("tampered templates, amounts, references, hashes and expansion limits are rejected", () => {
  const result = compressLosslessText(repeated().join(""))!;
  for (const mutate of [
    (v: any) => { v.originalUtf16Sha256 = "0".repeat(64); },
    (v: any) => { v.records[0][1] = "99999"; },
    (v: any) => { v.records[0][0] = -1; },
    (v: any) => { v.records[0].push("1"); },
    (v: any) => { v.templates[0][0] += "changed"; },
    (v: any) => { v.originalCharacters = 10; },
    (v: any) => { v.originalCharacters = 2 ** 32; },
    (v: any) => { v.records[0][1] = 1; },
    (v: any) => { v.extra = "unrecognized"; }
  ]) {
    const value = JSON.parse(result.content);
    mutate(value);
    assert.equal(decompressLosslessText(JSON.stringify(value)), undefined);
  }
});

test("incompressible and oversized sources fall back without losing the original", () => {
  assert.equal(compressLosslessText("no repeated source text"), undefined);
  assert.equal(compressLosslessText("x".repeat(2 * 1024 * 1024 + 1)), undefined);
  assert.equal(decompressLosslessText("invalid JSON"), undefined);
});

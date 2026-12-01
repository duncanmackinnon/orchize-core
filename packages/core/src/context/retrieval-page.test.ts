import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { ToolRegistry } from "../tools/tool-registry.js";
import { createRetrievalPage, type RetrievalPageOptions } from "./retrieval-page.js";

function readAll(original: string, options: RetrievalPageOptions = {}): string {
  const parts: string[] = [];
  let offset = 0;
  for (let count = 0; count < 10_000; count++) {
    const page = createRetrievalPage(original, { ...options, offset });
    assert.equal(page.offset, offset);
    assert.ok(page.content.length <= 30_000);
    for (const range of page.sourceRanges) {
      assert.equal(page.content.slice(range.pageStart, range.pageEnd), original.slice(range.sourceStart, range.sourceEnd));
    }
    parts.push(page.content);
    if (page.nextOffset === null) return parts.join("");
    assert.ok(page.nextOffset > offset, "Continuation must make progress");
    assert.equal(page.nextOffset, offset + page.content.length);
    assert.equal(page.hasMore, true);
    assert.match(page.notice, new RegExp(`offset ${page.nextOffset}\\.`));
    offset = page.nextOffset;
  }
  throw new Error("Paging did not terminate");
}

describe("lossless context retrieval pages", () => {
  it("recovers all of a long single-line JSON array, including its middle", () => {
    const original = JSON.stringify([{ source: "A".repeat(40_000) }, { exception: "UNIQUE_MIDDLE_EXCEPTION" }, { source: "B".repeat(40_000) }]);
    const first = createRetrievalPage(original, { maxCharacters: 30_000 });
    assert.equal(first.content, original.slice(0, 30_000));
    assert.equal(first.nextOffset, 30_000);
    assert.equal(first.totalChars, original.length);
    assert.equal(first.selection, "original");
    const restored = readAll(original, { maxCharacters: 30_000 });
    assert.equal(restored, original);
    assert.deepEqual(JSON.parse(restored), JSON.parse(original));
    assert.match(restored, /UNIQUE_MIDDLE_EXCEPTION/);
  });

  it("pages a query's long matching line without deleting the matching middle", () => {
    const original = `prefix\r\n${"a".repeat(40_000)}MiDdLe evidence${"b".repeat(40_000)}\r\nsuffix`;
    const options = { query: "middle", maxCharacters: 30_000 };
    const first = createRetrievalPage(original, options);
    assert.equal(first.selection, "query");
    assert.equal(first.hasMore, true);
    assert.match(first.notice, /Omit query and line filters/);
    assert.equal(readAll(original, options), original);
  });

  it("preserves line endings and maps line filters to exact source offsets", () => {
    const original = "first\r\nsecond\r\nthird\r\nfourth\n";
    const page = createRetrievalPage(original, { startLine: 2, endLine: 3 });
    assert.equal(page.selection, "lines");
    assert.equal(page.content, "second\r\nthird\r\n");
    assert.equal(page.totalChars, page.content.length);
    assert.equal(page.nextOffset, null);
    assert.deepEqual(page.sourceRanges, [{ pageStart: 0, pageEnd: 15, sourceStart: 7, sourceEnd: 22, startLine: 2, endLine: 3 }]);
    assert.equal(readAll(original, { startLine: 2, endLine: 3 }), page.content);
  });

  it("marks query gaps and retains provenance for disjoint matches across pages", () => {
    const original = Array.from({ length: 30 }, (_, index) => `${index}: ${index === 4 || index === 24 ? "MATCH" : "ordinary"} ${"data".repeat(70)}`).join("\r\n");
    const selection = readAll(original, { query: "match", maxCharacters: 256 });
    const lines = original.split("\r\n");
    const expected = lines.slice(2, 7).join("\r\n") + "\r\n" +
      "\n[Orchize query gap: nonmatching source lines omitted]\n" + lines.slice(22, 27).join("\r\n") + "\r\n";
    assert.equal(selection, expected);
    assert.ok(!selection.includes("14: ordinary"));
    const later = createRetrievalPage(original, { query: "match", offset: 1_700, maxCharacters: 256 });
    assert.equal(later.content, selection.slice(1_700, 1_956));
    assert.ok(later.sourceRanges.some(range => range.sourceStart > 1_700));
  });

  it("coalesces overlapping query context without duplicating source lines", () => {
    const original = "zero\none\nmatch first\nmatch second\nfour\nfive\nsix";
    const result = readAll(original, { query: "match" });
    assert.equal(result, "zero\none\nmatch first\nmatch second\nfour\nfive\n");
    assert.ok(!result.includes("query gap"));
  });

  it("returns honest terminal pages for empty, unmatched and out-of-range selections", () => {
    for (const [original, options] of [
      ["", {}], ["some text", { query: "missing" }], ["some text", { startLine: 5 }], ["some text", { offset: 100 }]
    ] as Array<[string, RetrievalPageOptions]>) {
      const page = createRetrievalPage(original, options);
      assert.equal(page.content, "");
      assert.equal(page.nextOffset, null);
      assert.equal(page.hasMore, false);
      assert.match(page.notice, /End of this selection/);
    }
    assert.match(createRetrievalPage("source", { query: "absent" }).notice, /No content matched/);
  });

  it("bounds and normalizes numeric controls while preserving every continuation", () => {
    const original = "x".repeat(60_000);
    assert.equal(createRetrievalPage(original, { maxCharacters: 1_000_000 }).content.length, 30_000);
    assert.equal(createRetrievalPage(original, { maxCharacters: -1 }).content.length, 256);
    assert.equal(createRetrievalPage(original, { maxCharacters: NaN }).content.length, 12_000);
    assert.equal(createRetrievalPage(original, { offset: -3 }).offset, 0);
    assert.equal(createRetrievalPage(original, { offset: 256.8, maxCharacters: 256.8 }).nextOffset, 512);
    assert.equal(createRetrievalPage(original, { offset: Infinity }).offset, 0);
    assert.equal(readAll(original, { maxCharacters: 256 }), original);
  });

  it("does not split Unicode surrogate pairs at generated page boundaries", () => {
    const original = "a".repeat(255) + "🧪" + "b".repeat(400) + "界\r\n";
    const first = createRetrievalPage(original, { maxCharacters: 256 });
    assert.equal(first.content.length, 255);
    assert.equal(first.nextOffset, 255);
    assert.ok(createRetrievalPage(original, { offset: first.nextOffset, maxCharacters: 256 }).content.startsWith("🧪"));
    assert.equal(readAll(original, { maxCharacters: 256 }), original);
  });

  it("bounds provenance metadata without losing selected query content", () => {
    const original = Array.from({ length: 3_500 }, (_, index) => `${index % 7 === 3 ? "match" : "plain"}:${index}`).join("\n");
    const page = createRetrievalPage(original, { query: "match", maxCharacters: 30_000 });
    assert.equal(page.sourceRanges.length, 128);
    assert.equal(page.sourceRangesTruncated, true);
    assert.equal(page.content.length, 30_000);
    const all = readAll(original, { query: "match", maxCharacters: 30_000 });
    assert.equal((all.match(/match:/g) ?? []).length, 500);
  });

  it("publishes and validates the continuation offset in the read-only tool schema", () => {
    const registry = new ToolRegistry();
    const definition = registry.get("retrieve_context");
    assert.match(definition.description, /nextOffset/);
    assert.equal(definition.minimumTrust, "read_only");
    assert.equal(definition.approvalClass, "never");
    assert.doesNotThrow(() => registry.validateModelCall("retrieve_context", {
      ticket: `ctx_${"a".repeat(20)}`, offset: 30_000, maxCharacters: 30_000, query: "exception"
    }));
    assert.throws(() => registry.validateModelCall("retrieve_context", { ticket: `ctx_${"a".repeat(20)}`, offset: -1 }), /below/);
    assert.throws(() => registry.validateModelCall("retrieve_context", { ticket: `ctx_${"a".repeat(20)}`, offset: "30000" }), /number/);
  });
});

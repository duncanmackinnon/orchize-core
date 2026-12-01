import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  compressStructuredContext,
  decompressStructuredContext
} from "./structured-context.js";

function compress(text: string): string {
  const result = compressStructuredContext(text);
  assert.ok(result, "Fixture must achieve the required byte reduction");
  assert.equal(result.strategy, "lossless_typed_table");
  assert.ok(Buffer.byteLength(result.content) <= Buffer.byteLength(text) * 0.85);
  return result.content;
}

function repeated(row: string, count = 40): string {
  return `[${Array.from({ length: count }, () => row).join(",")}]`;
}

describe("lossless structured context", () => {
  it("retains every row, scalar type, value and ordering", () => {
    const records = Array.from({ length: 80 }, (_, index) => ({
      invoice_reference_identifier: `invoice-${index}`,
      invoice_total_amount: index === 0 ? -0 : index / 10,
      invoice_is_paid: index % 2 === 0,
      invoice_optional_comment: index % 3 === 0 ? null : "",
      invoice_status_description: index % 2 === 0 ? "true" : "0"
    }));
    const original = JSON.stringify(records, null, 2);
    const compressed = compress(original);
    const restored = decompressStructuredContext(compressed);
    assert.ok(restored);
    assert.deepEqual(JSON.parse(restored), JSON.parse(original));
    const envelope = JSON.parse(compressed);
    assert.match(envelope.meaning, /All rows and JSON value types are retained/);
    assert.equal(envelope.rows.length, records.length);
    assert.notEqual(restored, original, "Byte formatting is explicitly not preserved");
  });

  it("preserves exact number lexemes beyond JavaScript precision and range", () => {
    const row = '{"large_integer_identifier":900719925474099312345678901,"negative_zero_value":-0,"precise_decimal_amount":0.123456789012345678901,"exponential_value":1e+999,"tiny_exponential_value":-7.30E-999}';
    const original = repeated(row);
    const restored = decompressStructuredContext(compress(original));
    assert.equal(restored, original);
    assert.ok(Object.is(JSON.parse(restored!)[0].negative_zero_value, -0));
  });

  it("retains escaped Unicode, quoted text, newlines and empty keys", () => {
    const original = repeated('{"":null,"customer\\u005fdisplay_name":"Caf\\u00e9 \\ud83e\\uddea 漢字","opaque_source_value":"line\\n\\\"quoted\\\"\\t\\\\path","unpaired_surrogate_value":"\\ud800"}');
    const restored = decompressStructuredContext(compress(original));
    assert.ok(restored);
    assert.deepEqual(JSON.parse(restored), JSON.parse(original));
    assert.match(restored, /\\ud800/);
  });

  it("keeps prototype-like keys as ordinary data", () => {
    const original = repeated('{"__proto__":"data","constructor":null,"prototype":"value","long_description_field":"safe"}');
    const restored = decompressStructuredContext(compress(original));
    assert.ok(restored);
    assert.deepEqual(JSON.parse(restored), JSON.parse(original));
    assert.equal(Object.getPrototypeOf({}), Object.prototype);
    assert.ok(Object.hasOwn(JSON.parse(restored)[0], "__proto__"));
  });

  it("does not coerce mixed scalar types within a column", () => {
    const values = [null, true, false, "true", "false", "null", 0, "0", 2.5, "", "[1,2]"];
    const original = JSON.stringify(Array.from({ length: 88 }, (_, index) => ({
      exact_original_scalar_value: values[index % values.length],
      stable_reference_identifier: index
    })));
    const restored = decompressStructuredContext(compress(original));
    assert.ok(restored);
    assert.deepEqual(JSON.parse(restored), JSON.parse(original));
  });

  it("rejects missing keys, extra keys and different key ordering", () => {
    for (const input of [
      '[{"a":1,"b":null},{"a":1}]',
      '[{"a":1},{"a":1,"b":null}]',
      '[{"a":1,"b":2},{"b":2,"a":1}]'
    ]) assert.equal(compressStructuredContext(input), undefined);
  });

  it("rejects nested structures and unsupported top-level shapes", () => {
    for (const input of [
      "[]", "[{}]", "[{},{}]", "null", "{}", '"text"', "[1,2]",
      '[{"a":[1,2]},{"a":[1,2]}]',
      '[{"a":{"b":1}},{"a":{"b":1}}]'
    ]) assert.equal(compressStructuredContext(input), undefined);
  });

  it("rejects malformed JSON and duplicate keys including escaped aliases", () => {
    for (const input of [
      '[{"a":1,"a":2},{"a":1}]',
      '[{"a":1,"\\u0061":2},{"a":1}]',
      '[{"a":NaN},{"a":1}]', '[{"a":Infinity},{"a":1}]',
      '[{"a":01},{"a":1}]', '[{"a":1.},{"a":1}]',
      '[{"a":trueX},{"a":1}]', '[{"a":1},{"a":1},]',
      '[{"a":"\\x20"},{"a":1}]', '[{"a":"\u0000"},{"a":1}]',
      '[{"a":1},{"a":1}] trailing', '[{"a":"unfinished\\'
    ]) assert.equal(compressStructuredContext(input), undefined, input);
  });

  it("declines representations that cannot save at least fifteen percent", () => {
    assert.equal(compressStructuredContext('[{"a":1},{"a":2}]'), undefined);
    const rows = Array.from({ length: 40 }, (_, index) => ({
      a: "opaque, unabridged value ".repeat(30) + index
    }));
    assert.equal(compressStructuredContext(JSON.stringify(rows)), undefined);
  });

  it("enforces UTF-8 input, row, column, cell and nesting limits", () => {
    const oversizedBytes = repeated(JSON.stringify({ long_description_field: "界".repeat(370_000) }), 2);
    assert.ok(oversizedBytes.length < 2 * 1024 * 1024);
    assert.equal(compressStructuredContext(oversizedBytes), undefined);
    assert.equal(compressStructuredContext(repeated('{"long_field":0}', 10_001)), undefined);
    const tooWide = Object.fromEntries(Array.from({ length: 129 }, (_, i) => [`column_${i}`, 0]));
    assert.equal(compressStructuredContext(JSON.stringify([tooWide, tooWide])), undefined);
    const manyCells = Object.fromEntries(Array.from({ length: 101 }, (_, i) => [`f${i}`, 0]));
    assert.equal(compressStructuredContext(JSON.stringify(Array.from({ length: 991 }, () => manyCells))), undefined);
    assert.equal(compressStructuredContext("[".repeat(100) + "0" + "]".repeat(100)), undefined);
  });

  it("rejects tampered envelopes and bounds decompression expansion", () => {
    const good = JSON.parse(compress(repeated('{"long_original_field_name":1,"other_original_field_name":null}')));
    const invalid = [
      { ...good, $format: "other" },
      { ...good, meaning: "Silently ignore every second row" },
      { ...good, columns: ["a", "a"] },
      { ...good, columns: ["a", 2] },
      { ...good, rows: [[1, null], [2]] },
      { ...good, rows: [[{}, null], [2, null]] },
      { ...good, extra: true },
      { ...good, rows: [] },
      { ...good, columns: ["x".repeat(1_000)], rows: Array.from({ length: 3_000 }, () => [0]) }
    ];
    for (const envelope of invalid) assert.equal(decompressStructuredContext(JSON.stringify(envelope)), undefined);
    assert.equal(decompressStructuredContext("not JSON"), undefined);
    assert.equal(decompressStructuredContext(JSON.stringify(good).replace('"$format":', '"$format":"duplicate","$format":')), undefined);
  });

  it("round-trips generated records through an independent JSON parser", () => {
    let seed = 127;
    const random = (): number => {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
      return seed;
    };
    for (let trial = 0; trial < 30; trial++) {
      const records = Array.from({ length: 60 }, (_, row) => ({
        generated_record_identifier: row,
        generated_numeric_amount: (random() % 100_000) / 100,
        generated_optional_value: random() % 3 === 0 ? null : Boolean(random() % 2),
        generated_opaque_text: JSON.stringify({ n: random(), label: "é 🧪 \"\\\n" })
      }));
      const original = JSON.stringify(records);
      const restored = decompressStructuredContext(compress(original));
      assert.ok(restored);
      assert.deepEqual(JSON.parse(restored), records);
    }
  });
});

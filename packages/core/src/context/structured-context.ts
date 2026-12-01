/**
 * Independent schema/rows implementation inspired by Headroom's lossless-first
 * design. No upstream code is included. Research and Apache-2.0 provenance:
 * docs/research/benchmarks-and-headroom.md.
 *
 * Only representation changes: no rows/cells are omitted. Numeric lexemes stay
 * intact, including integers beyond JS precision and negative zero. Callers own
 * role protection and retention of the original bytes as a retrieval artifact.
 */

const MAX_BYTES = 2 * 1024 * 1024;
const MAX_ROWS = 10_000;
const MAX_COLUMNS = 128;
const MAX_CELLS = 100_000;
const MAX_NODES = MAX_CELLS + MAX_ROWS * 2 + 512;
const FORMAT = "orchize.typed-table.v1";
const MEANING =
  "Equivalent JSON records: each row maps to columns in order. All rows and JSON value types are retained; text formatting differs.";

interface Scalar {
  kind: "scalar";
  raw: string;
}
interface ArrayValue {
  kind: "array";
  items: Value[];
}
interface ObjectValue {
  kind: "object";
  entries: Array<[string, Value]>;
}
type Value = Scalar | ArrayValue | ObjectValue;

/** A bounded JSON reader that never converts numeric data to JS numbers. */
class JsonReader {
  private offset = 0;
  private nodes = 0;

  constructor(private readonly text: string) {}

  read(): Value {
    const result = this.value(0);
    this.space();
    if (this.offset !== this.text.length) throw new Error("Trailing JSON");
    return result;
  }

  private space(): void {
    while (/[\x20\t\r\n]/.test(this.text[this.offset] ?? "x")) this.offset++;
  }

  private consume(character: string): boolean {
    this.space();
    if (this.text[this.offset] !== character) return false;
    this.offset++;
    return true;
  }

  private string(): string {
    this.space();
    const start = this.offset;
    if (this.text[this.offset++] !== '"') throw new Error("Expected string");
    while (this.offset < this.text.length) {
      const character = this.text[this.offset++];
      if (character === "\\") {
        this.offset++;
      } else if (character === '"') {
        const raw = this.text.slice(start, this.offset);
        JSON.parse(raw); // Validates escapes, control characters and surrogates.
        return raw;
      }
    }
    throw new Error("Unclosed string");
  }

  private value(depth: number): Value {
    if (depth > 4 || ++this.nodes > MAX_NODES) throw new Error("JSON limit");
    this.space();
    const next = this.text[this.offset];
    if (next === '"') return { kind: "scalar", raw: this.string() };
    if (next === "[") {
      this.offset++;
      const items: Value[] = [];
      if (this.consume("]")) return { kind: "array", items };
      do {
        items.push(this.value(depth + 1));
        if (this.consume("]")) return { kind: "array", items };
      } while (this.consume(","));
      throw new Error("Invalid array");
    }
    if (next === "{") {
      this.offset++;
      const entries: ObjectValue["entries"] = [];
      const keys = new Set<string>();
      if (this.consume("}")) return { kind: "object", entries };
      do {
        const key = JSON.parse(this.string()) as string;
        if (keys.has(key)) throw new Error("Duplicate key");
        keys.add(key);
        if (!this.consume(":")) throw new Error("Expected colon");
        entries.push([key, this.value(depth + 1)]);
        if (this.consume("}")) return { kind: "object", entries };
      } while (this.consume(","));
      throw new Error("Invalid object");
    }
    const primitive = /(?:-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?|true|false|null)/y;
    primitive.lastIndex = this.offset;
    const match = primitive.exec(this.text);
    if (!match) throw new Error("Invalid primitive");
    this.offset = primitive.lastIndex;
    return { kind: "scalar", raw: match[0] };
  }
}

function parse(text: string): Value | undefined {
  if (text.length > MAX_BYTES || Buffer.byteLength(text, "utf8") > MAX_BYTES) {
    return undefined;
  }
  try {
    return new JsonReader(text).read();
  } catch {
    return undefined;
  }
}

function scalarString(value: Value | undefined): string | undefined {
  if (value?.kind !== "scalar" || !value.raw.startsWith('"')) return undefined;
  return JSON.parse(value.raw) as string;
}

function renderRecords(columns: string[], rows: Scalar[][]): string {
  const keys = columns.map((column) => JSON.stringify(column));
  return `[${rows.map((row) => `{${row.map((cell, index) => `${keys[index]}:${cell.raw}`).join(",")}}`).join(",")}]`;
}

/** Returns equivalent JSON records, not the source's whitespace/escape spelling. */
export function decompressStructuredContext(text: string): string | undefined {
  const envelope = parse(text);
  if (envelope?.kind !== "object" || envelope.entries.length !== 4) return undefined;
  const fields = new Map(envelope.entries);
  if (scalarString(fields.get("$format")) !== FORMAT || scalarString(fields.get("meaning")) !== MEANING) {
    return undefined;
  }
  const rawColumns = fields.get("columns");
  const rawRows = fields.get("rows");
  if (rawColumns?.kind !== "array" || rawRows?.kind !== "array") return undefined;
  if (!rawColumns.items.length || rawColumns.items.length > MAX_COLUMNS ||
      rawRows.items.length < 2 || rawRows.items.length > MAX_ROWS ||
      rawRows.items.length * rawColumns.items.length > MAX_CELLS) return undefined;
  const columns: string[] = [];
  for (const column of rawColumns.items) {
    const key = scalarString(column);
    if (key === undefined || columns.includes(key)) return undefined;
    columns.push(key);
  }
  const rows: Scalar[][] = [];
  let outputBytes = 2;
  const keyBytes = columns.reduce((sum, column) => sum + Buffer.byteLength(JSON.stringify(column), "utf8") + 1, 0);
  for (const row of rawRows.items) {
    if (row.kind !== "array" || row.items.length !== columns.length ||
        !row.items.every((cell): cell is Scalar => cell.kind === "scalar")) return undefined;
    outputBytes += 3 + keyBytes + columns.length - 1 + row.items.reduce((sum, cell) => sum + Buffer.byteLength(cell.raw, "utf8"), 0);
    if (outputBytes > MAX_BYTES) return undefined;
    rows.push(row.items);
  }
  return renderRecords(columns, rows);
}

export function compressStructuredContext(
  text: string
): { content: string; strategy: string } | undefined {
  const source = parse(text);
  if (source?.kind !== "array" || source.items.length < 2 || source.items.length > MAX_ROWS) return undefined;
  const first = source.items[0];
  if (first?.kind !== "object" || !first.entries.length || first.entries.length > MAX_COLUMNS) return undefined;
  const columns = first.entries.map(([key]) => key);
  if (columns.length * source.items.length > MAX_CELLS) return undefined;
  const rows: Scalar[][] = [];
  for (const record of source.items) {
    if (record.kind !== "object" || record.entries.length !== columns.length) return undefined;
    const row: Scalar[] = [];
    for (let index = 0; index < record.entries.length; index++) {
      const entry = record.entries[index];
      if (!entry || entry[0] !== columns[index] || entry[1].kind !== "scalar") return undefined;
      row.push(entry[1]);
    }
    rows.push(row);
  }
  const content = `{"$format":${JSON.stringify(FORMAT)},"meaning":${JSON.stringify(MEANING)},"columns":${JSON.stringify(columns)},"rows":[${rows.map((row) => `[${row.map((cell) => cell.raw).join(",")}]`).join(",")}]}`;
  if (Buffer.byteLength(content, "utf8") * 100 > Buffer.byteLength(text, "utf8") * 85) return undefined;
  // Independent envelope validation also bounds possible expansion on retrieval.
  if (decompressStructuredContext(content) !== renderRecords(columns, rows)) return undefined;
  return { content, strategy: "lossless_typed_table" };
}

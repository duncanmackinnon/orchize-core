import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  HeadroomContextCompressor,
  HeadroomJsonCrusher,
  HeadroomLogCollapser,
  HeadroomCodeOutlineCompressor,
  HeadroomCcrStore
} from "./headroom-compressor.js";
import type { ProviderMessage } from "@orchize/contracts";
import { decompressStructuredContext } from "./structured-context.js";
import { decompressLosslessText } from "./lossless-text.js";

function payload(content: string): string {
  return content.slice(content.indexOf("\n") + 1);
}

describe("Headroom Context Compression & CCR", () => {
  it("crushes repetitive uniform JSON arrays into high-efficiency tables", () => {
    // Generate a sample array of 25 objects (typical API / database dump)
    const records = Array.from({ length: 25 }, (_, i) => ({
      id: `usr_${1000 + i}`,
      username: `engineer_${i}`,
      role: i % 2 === 0 ? "admin" : "member",
      department: "Platform Engineering",
      isActive: true,
      quotaUsagePercent: 0.15 + (i * 0.02)
    }));
    const rawJson = JSON.stringify(records, null, 2);

    const result = HeadroomJsonCrusher.crush(rawJson);
    assert.ok(result, "JSON crusher should compress uniform object array");
    assert.equal(result.strategy, "headroom.json-crush.table");
    assert.ok(
      result.compressionRatio < 0.70,
      `Expected compression ratio < 0.70, got ${result.compressionRatio}`
    );
    assert.ok(result.content.includes("Headroom CCR: hash="));
    assert.deepEqual(JSON.parse(decompressStructuredContext(payload(result.content))!), records);

    // Verify reversible retrieval from CCR store
    const retrieved = HeadroomContextCompressor.retrieveRawContext(result.contentHash);
    assert.equal(retrieved.found, true);
    assert.equal(retrieved.content, rawJson);
  });

  it("collapses repetitive log streams while strictly preserving critical exceptions", () => {
    const logLines: string[] = [];
    // 30 repeated connection debug messages
    for (let i = 0; i < 30; i++) {
      logLines.push(`2026-11-02T14:40:${String(i).padStart(2, "0")}Z [INFO] Polling telemetry connection worker`);
    }
    // Critical error
    logLines.push("2026-11-02T14:40:31Z [FATAL] Exception: Database connection lost during checkpoint commit");
    logLines.push("   at DB.commit (/src/db.ts:42:15)");
    logLines.push("   at async run (/src/index.ts:10:5)");
    // 20 more repeated messages
    for (let i = 32; i < 50; i++) {
      logLines.push(`2026-11-02T14:40:${String(i).padStart(2, "0")}Z [INFO] Retrying connection attempt`);
    }
    const rawLogs = logLines.join("\n");

    const result = HeadroomLogCollapser.collapse(rawLogs);
    assert.ok(result, "Log collapser should compress repetitive log stream");
    assert.equal(result.strategy, "headroom.log-collapse");
    assert.ok(result.compressionRatio < 0.65, `Expected log compression ratio < 0.65, got ${result.compressionRatio}`);
    // Check that critical error was NOT collapsed
    assert.ok(result.content.includes("[FATAL] Exception: Database connection lost during checkpoint commit"));
    assert.ok(result.content.includes("DB.commit"));
    assert.ok(result.content.includes("Headroom collapsed 30x:"));

    // Reversible recovery
    const retrieved = HeadroomContextCompressor.retrieveRawContext(result.contentHash);
    assert.equal(retrieved.found, true);
    assert.equal(retrieved.content, rawLogs);
  });

  it("compresses large code files into outlines, collapsing interior function bodies", () => {
    const codeLines: string[] = [
      "import { createHash } from 'node:crypto';",
      "import { EventEmitter } from 'node:events';",
      "",
      "export interface ServiceConfig {",
      "  host: string;",
      "  port: number;",
      "}",
      "",
      "export class EnterpriseOrchestrator extends EventEmitter {",
      "  constructor(private readonly config: ServiceConfig) {",
      "    super();",
      "    console.log('Init orchestrator');",
      "    this.setupListeners();",
      "    this.initializeRouting();",
      "    this.prepareCache();",
      "    this.validateTokens();",
      "    this.ready = true;",
      "  }",
      "",
      "  public async executePipeline(task: unknown): Promise<void> {",
      "    const id = this.config.host + ':' + this.config.port;",
      "    // 30 lines of internal logic",
      ...Array.from({ length: 30 }, (_, i) => `    const step_${i} = runStep(${i});`),
      "    return step_29;",
      "  }",
      "}"
    ];
    const rawCode = codeLines.join("\n");

    const result = HeadroomCodeOutlineCompressor.compressOutline(rawCode);
    assert.ok(result, "Code outline compressor should compress large function bodies");
    assert.equal(result.strategy, "headroom.code-outline");
    assert.ok(result.content.includes("Headroom:"));
    assert.ok(result.content.includes("lines collapsed"));
    // Exports and signatures preserved
    assert.ok(result.content.includes("export class EnterpriseOrchestrator"));
    assert.ok(result.content.includes("public async executePipeline(task: unknown): Promise<void>"));

    // Verify CCR recovery
    const retrieved = HeadroomContextCompressor.retrieveRawContext(result.contentHash);
    assert.equal(retrieved.found, true);
    assert.equal(retrieved.content, rawCode);
  });

  it("integrates transparently into HeadroomContextCompressor.compressMessage", () => {
    const toolOutput = JSON.stringify(
      Array.from({ length: 20 }, (_, i) => ({
        index: i,
        status: "success",
        elapsedMs: 120 + i * 5,
        target: `node_${i}`
      }))
    );
    const message: ProviderMessage = {
      role: "tool",
      name: "cluster_inspect",
      content: toolOutput
    };

    const { compressedMessage, result } = HeadroomContextCompressor.compressMessage(message);
    assert.ok(result);
    assert.ok(compressedMessage.content.length < message.content.length);
    assert.ok(compressedMessage.content.includes("Headroom CCR: hash="));

    const retrieved = HeadroomContextCompressor.retrieveRawContext(result.contentHash);
    assert.equal(retrieved.content, toolOutput);
  });

  it("preserves ledger values and measures the complete message on the gateway path", () => {
    const cells = ["null", '""', "9007199254740993", "-0", "1e-60", '"0"', '"CAD | Québec"'];
    const rows = Array.from({ length: 48 }, (_, i) =>
      `{"transactionReference":${i},"adjustmentAmountOrMemo":${cells[i % cells.length]}}`);
    const source = `[\n  ${rows.join(",\n  ")}\n]`;
    const { result, compressedMessage } = HeadroomContextCompressor.compressMessage({
      role: "tool", toolCallId: "ledger", content: source
    });
    assert.ok(result);
    assert.equal(result.strategy, "headroom.json-crush.table");
    assert.equal(decompressStructuredContext(payload(result.content)), `[${rows.join(",")}]`);
    assert.equal(compressedMessage.toolCallId, "ledger");
    assert.equal(result.originalBytes, Buffer.byteLength(source));
    assert.equal(result.compressedBytes, Buffer.byteLength(compressedMessage.content));
    assert.equal(result.compressionRatio, result.compressedBytes / result.originalBytes);
    assert.equal(HeadroomCcrStore.getInstance().get(result.contentHash)?.originalContent, source);
    for (const role of ["system", "user", "assistant"] as const) {
      const turn = { role, content: source };
      assert.equal(HeadroomContextCompressor.compressMessage(turn).compressedMessage, turn);
    }
    const retrieved = { role: "tool" as const, name: "retrieve_context", content: source };
    assert.equal(HeadroomContextCompressor.compressMessage(retrieved).compressedMessage, retrieved);
  });

  it("minifies non-tabular JSON without stripping fields or rounding numbers", () => {
    const values = ['"left"', 'null', '""', '-0', '9007199254740993', '"quotes: \\"x\\"  | y"'];
    const fields = values.map(value => `"repeatedKey":${value}`);
    const source = `{\n${fields.map(field => " ".repeat(120) + field).join(",\n")}\n}`;
    const result = HeadroomJsonCrusher.crush(source);
    assert.ok(result);
    assert.equal(result.strategy, "headroom.json-crush.minified");
    assert.equal(payload(result.content), `{${fields.join(",")}}`);
  });

  it("passes through a candidate when its marker would consume the byte saving", () => {
    const original = `{\n  "value":${" ".repeat(90)}"${"x".repeat(120)}"\n}`;
    const message = { role: "tool" as const, content: original };
    assert.equal(HeadroomContextCompressor.compressMessage(message).compressedMessage, message);
  });

  it("preserves timestamps and a unique warning in gateway log results", () => {
    const lines = Array.from({ length: 120 }, (_, i) =>
      `2026-11-01T04:05:06Z [INFO] Processing scheduled ledger reconciliation for invoice ${i}`);
    lines[29] = "2026-11-01T04:06:00Z [WARN] Credit reversal for invoice 29 needs review";
    const message = { role: "tool" as const, content: lines.join("\r\n") };
    const { result } = HeadroomContextCompressor.compressMessage(message);
    assert.ok(result);
    assert.equal(decompressLosslessText(payload(result.content)), message.content);
    const bracketed = { ...message, content: "[INFO] Reconciliation started\r\n" + message.content };
    const bracketedResult = HeadroomContextCompressor.compressMessage(bracketed).result;
    assert.ok(bracketedResult);
    assert.equal(decompressLosslessText(payload(bracketedResult.content)), bracketed.content);
  });
});

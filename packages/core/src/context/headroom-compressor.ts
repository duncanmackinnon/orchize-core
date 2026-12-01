import { createHash } from "node:crypto";
import { compressStructuredContext } from "./structured-context.js";
import { compressLosslessText } from "./lossless-text.js";
import type { ProviderMessage } from "@orchize/contracts";

export interface HeadroomCompressionResult {
  content: string;
  strategy: string;
  originalBytes: number;
  compressedBytes: number;
  compressionRatio: number;
  contentHash: string;
}

export interface HeadroomCcrEntry {
  hash: string;
  strategy: string;
  originalContent: string;
  originalBytes: number;
  createdAt: string;
}

/**
 * Local in-memory and addressable storage for Cached Context Retrieval (CCR).
 * Keeps originals available to callers in this process until eviction.
 */
export class HeadroomCcrStore {
  private static instance: HeadroomCcrStore;
  private readonly store = new Map<string, HeadroomCcrEntry>();
  private readonly maxEntries = 500;

  static getInstance(): HeadroomCcrStore {
    if (!HeadroomCcrStore.instance) {
      HeadroomCcrStore.instance = new HeadroomCcrStore();
    }
    return HeadroomCcrStore.instance;
  }

  put(content: string, strategy: string): string {
    const hash = createHash("sha256").update(content, "utf8").digest("hex");
    if (!this.store.has(hash)) {
      if (this.store.size >= this.maxEntries) {
        // Evict oldest entry
        const oldestKey = this.store.keys().next().value;
        if (oldestKey) this.store.delete(oldestKey);
      }
      this.store.set(hash, {
        hash,
        strategy,
        originalContent: content,
        originalBytes: Buffer.byteLength(content, "utf8"),
        createdAt: new Date().toISOString()
      });
    }
    return hash;
  }

  get(hash: string): HeadroomCcrEntry | undefined {
    return this.store.get(hash);
  }

  has(hash: string): boolean {
    return this.store.has(hash);
  }

  clear(): void {
    this.store.clear();
  }
}

const JSON_CONTAINER = /^\s*(?:\[|\{)/u;

// Include the retrieval marker itself in both the acceptance gate and byte accounting.
function retainCompression(
  original: string, payload: string, strategy: string, markerDetails = ""
): HeadroomCompressionResult | undefined {
  const originalBytes = Buffer.byteLength(original, "utf8");
  // SHA-256 is always 64 ASCII bytes. Check before inserting into the bounded store.
  const marker = (hash: string) =>
    `[Headroom CCR: hash="${hash}" strategy="${strategy}" original_bytes=${originalBytes}${markerDetails}]\n`;
  const compressedBytes = Buffer.byteLength(marker(""), "utf8") + 64 + Buffer.byteLength(payload, "utf8");
  if (compressedBytes >= originalBytes * 0.85) return undefined;
  const contentHash = HeadroomCcrStore.getInstance().put(original, strategy);
  return {
    content: marker(contentHash) + payload,
    strategy,
    originalBytes,
    compressedBytes,
    compressionRatio: compressedBytes / originalBytes,
    contentHash
  };
}

export class HeadroomJsonCrusher {
  static isCompressibleJson(text: string): boolean {
    if (text.length < 200 || text.length > 2 * 1024 * 1024 || !JSON_CONTAINER.test(text)) return false;
    try {
      JSON.parse(text);
      return true;
    } catch {
      return false;
    }
  }

  static crush(jsonText: string): HeadroomCompressionResult | undefined {
    if (!this.isCompressibleJson(jsonText)) return undefined;
    const table = compressStructuredContext(jsonText);
    if (table) {
      const result = retainCompression(jsonText, table.content, "headroom.json-crush.table");
      if (result) return result;
    }
    // Work on the validated source, never on parsed JS numbers. Match quoted
    // strings whole to keep whitespace, escapes and duplicate fields intact.
    const minified = jsonText.replace(/"(?:[^"\\]|\\.)*"|[ \t\r\n]+/gu,
      (token) => token.startsWith('"') ? token : "");
    return retainCompression(jsonText, minified, "headroom.json-crush.minified");
  }
}

/**
 * Headroom Log Collapser:
 * Deduplicates repeated debug/info log lines and collapsed stack traces,
 * while strictly safeguarding all error, fail, exception, and warning lines.
 */
export class HeadroomLogCollapser {
  private static readonly CRITICAL_PATTERN =
    /\b(error|fail(?:ed|ure)?|warn(?:ing)?|exception|traceback|fatal|critical|segfault|denied|unauthorized|panic)\b/i;

  static isCompressibleLog(text: string): boolean {
    if (text.length < 500) return false;
    const lines = text.split(/\r?\n/);
    return lines.length >= 10;
  }

  static collapse(logText: string): HeadroomCompressionResult | undefined {
    if (!this.isCompressibleLog(logText)) return undefined;
    const lines = logText.split(/\r?\n/);
    const resultLines: string[] = [];

    let currentRepeatLine = "";
    let repeatCount = 0;

    const flushRepeat = () => {
      if (repeatCount === 1) {
        resultLines.push(currentRepeatLine);
      } else if (repeatCount > 1) {
        resultLines.push(`[Headroom collapsed ${repeatCount}x: "${currentRepeatLine.trim().slice(0, 80)}"]`);
      }
      currentRepeatLine = "";
      repeatCount = 0;
    };

    for (const line of lines) {
      const isCritical = this.CRITICAL_PATTERN.test(line);
      // Strip timestamp/PID prefixes for similarity matching
      const normalized = line.replace(/^\d{4}-\d{2}-\d{2}[T\s]\d{2}:\d{2}:\d{2}[^\s]*\s*/, "").replace(/^\[\d+\]\s*/, "").trim();

      if (isCritical) {
        flushRepeat();
        resultLines.push(line);
        continue;
      }

      if (normalized === currentRepeatLine) {
        repeatCount++;
      } else {
        flushRepeat();
        currentRepeatLine = normalized;
        repeatCount = 1;
      }
    }
    flushRepeat();

    return retainCompression(logText, resultLines.join("\n"), "headroom.log-collapse", ` original_lines=${lines.length}`);
  }
}

/**
 * Headroom Code Outline Compressor:
 * Extracts function signatures, class interfaces, and exported symbols while
 * collapsing interior function/method bodies of secondary reference files.
 */
export class HeadroomCodeOutlineCompressor {
  static isCompressibleCode(text: string, languageHint?: string): boolean {
    if (text.length < 1_000) return false;
    const lines = text.split(/\r?\n/);
    if (lines.length < 30) return false;
    // Check if looks like TS/JS/Python/Go/Rust
    return (
      languageHint === "typescript" ||
      languageHint === "javascript" ||
      languageHint === "python" ||
      /\b(function|class|interface|type|def|export|import|const|let)\b/.test(text)
    );
  }

  static compressOutline(codeText: string): HeadroomCompressionResult | undefined {
    if (!this.isCompressibleCode(codeText)) return undefined;
    const lines = codeText.split(/\r?\n/);
    const outputLines: string[] = [];

    let inFunctionBody = false;
    let functionBraceDepth = 0;
    let collapsedBodyLines = 0;

    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      if (line === undefined) continue;
      const trimmed = line.trim();

      const openBraces = (line.match(/{/g) || []).length;
      const closeBraces = (line.match(/}/g) || []).length;

      // Class or interface declaration (not a function body)
      const isTypeOrClass =
        /^(export\s+)?(default\s+)?(public\s+|private\s+|protected\s+|static\s+|abstract\s+)*(class|interface|type|enum|namespace)\b/u.test(
          trimmed
        );

      // Method, constructor, or function signature
      const isFunctionSignature =
        !isTypeOrClass &&
        (/^(export\s+)?(default\s+)?(public\s+|private\s+|protected\s+|static\s+|abstract\s+|override\s+|readonly\s+)*(async\s+)?(function|constructor|[A-Za-z0-9_]+\s*\()/u.test(
          trimmed
        ) ||
          /^def\s+/.test(trimmed));

      if (!inFunctionBody) {
        outputLines.push(line);
        if (isFunctionSignature && openBraces > closeBraces) {
          inFunctionBody = true;
          functionBraceDepth = openBraces - closeBraces;
          collapsedBodyLines = 0;
        }
      } else {
        functionBraceDepth += openBraces - closeBraces;
        collapsedBodyLines++;
        if (functionBraceDepth <= 0) {
          inFunctionBody = false;
          if (collapsedBodyLines > 3) {
            outputLines.push(`  // ... [Headroom: ${collapsedBodyLines} lines collapsed] ...`);
          }
          outputLines.push(line); // closing brace line
        }
      }
    }

    return retainCompression(codeText, outputLines.join("\n"), "headroom.code-outline");
  }
}

/**
 * Unified Headroom Context Compressor for Orchize:
 * Transforms tool results using a typed table, JSON whitespace removal, or
 * reversible line templates. Explicit lossy previews stay outside this path.
 */
export class HeadroomContextCompressor {
  static compressMessage(message: ProviderMessage): {
    compressedMessage: ProviderMessage;
    result?: HeadroomCompressionResult;
  } {
    // Gateway callers can supply any role and may have no retrieval tool.
    // Preserve conversation turns verbatim and send self-contained tool results.
    if (message.role !== "tool" || message.name === "retrieve_context" ||
        message.content.startsWith("[Orchize retrieved context")) {
      return { compressedMessage: message };
    }
    let result: HeadroomCompressionResult | undefined;
    if (JSON_CONTAINER.test(message.content)) {
      result = HeadroomJsonCrusher.crush(message.content);
    }
    if (!result) {
      const lossless = compressLosslessText(message.content);
      if (lossless) result = retainCompression(message.content, lossless.content, lossless.strategy);
    }
    return result
      ? { compressedMessage: { ...message, content: result.content }, result }
      : { compressedMessage: message };
  }

  /**
   * On-demand retrieval of raw context cached via CCR (Reversible Compression).
   */
  static retrieveRawContext(hash: string): { found: boolean; content?: string; originalBytes?: number } {
    const entry = HeadroomCcrStore.getInstance().get(hash);
    if (!entry) return { found: false };
    return {
      found: true,
      content: entry.originalContent,
      originalBytes: entry.originalBytes
    };
  }
}

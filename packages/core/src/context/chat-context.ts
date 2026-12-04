import { createHash } from "node:crypto";
import type { ContextTransformMode, ProviderMessage } from "@orchize/contracts";
import { compressStructuredContext, decompressStructuredContext } from "./structured-context.js";
import { compressLosslessText, decompressLosslessText } from "./lossless-text.js";

/**
 * Chat-path context compaction.
 *
 * Live chat turns arrive as one user message: the user's words plus any pasted
 * data and, on a follow-up, the selected previous output. The general
 * optimizer only touches tool/runtime evidence, so chat input was never
 * compacted. This transform rewrites only the bodies of fenced data blocks and
 * only with lossless representations that this module can decode back to
 * equivalent data. Prose outside fences (instructions, questions, amounts) is
 * never changed, and no retrieval tool is needed because nothing is dropped.
 */
export const CHAT_CONTEXT_VERSION = "orchize.chat-context.v1";

const MIN_BLOCK_CHARACTERS = 400;
const MAX_MESSAGE_CHARACTERS = 2 * 1024 * 1024;
/** A transform must save at least 15% of the block, including its notice. */
const MIN_SAVING_RATIO = 0.85;
/** Fences carrying their own versioned protocol stay byte-identical. */
const PROTECTED_INFO = /^orchize-/u;

export interface ChatContextStats {
  version: typeof CHAT_CONTEXT_VERSION;
  mode: ContextTransformMode;
  blocksConsidered: number;
  blocksCompacted: number;
  charactersBefore: number;
  charactersAfter: number;
  strategies: string[];
  /** SHA-256 of each original block body that was rewritten, in order. */
  originalBlockSha256: string[];
}

export interface ChatContextResult {
  messages: ProviderMessage[];
  stats: ChatContextStats;
}

interface FencedBlock {
  start: number;
  end: number;
  fence: string;
  info: string;
  bodyStart: number;
  bodyEnd: number;
}

/** CommonMark-style backtick fences at line start; an unclosed fence is left as prose. */
export function findFencedBlocks(text: string): FencedBlock[] {
  const blocks: FencedBlock[] = [];
  const opener = /^(`{3,})([^`\n]*)\n/gmu;
  let match: RegExpExecArray | null;
  while ((match = opener.exec(text))) {
    const fence = match[1]!;
    const bodyStart = match.index + match[0].length;
    const closer = new RegExp(`^${fence}\`*[ \\t]*$`, "gmu");
    closer.lastIndex = bodyStart;
    const close = closer.exec(text);
    if (!close) break;
    const bodyEnd = close.index > bodyStart ? close.index - 1 : bodyStart;
    blocks.push({ start: match.index, end: close.index + close[0].length, fence,
      info: match[2]!.trim(), bodyStart, bodyEnd });
    opener.lastIndex = close.index + close[0].length;
  }
  return blocks;
}

function minifyJson(text: string): string | undefined {
  try { JSON.parse(text); } catch { return undefined; }
  // Keep quoted strings whole; drop only insignificant whitespace.
  const minified = text.replace(/"(?:[^"\\]|\\.)*"|[ \t\r\n]+/gu, token => token.startsWith('"') ? token : "");
  try { return isDeepStrictEqualJson(JSON.parse(minified), JSON.parse(text)) ? minified : undefined; }
  catch { return undefined; }
}

function isDeepStrictEqualJson(a: unknown, b: unknown): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}

function sameJson(a: string, b: string): boolean {
  try { return isDeepStrictEqualJson(JSON.parse(a), JSON.parse(b)); } catch { return false; }
}

export interface ChatContextOptions {
  /** Also offer the line-template codec for repetitive text. Off by default: see candidatesFor. */
  lineTemplates?: boolean;
}

interface Candidate { content: string; strategy: string; notice: string }

/** Each candidate is decoded and compared with the source before it is accepted. */
function candidatesFor(body: string, options: ChatContextOptions): Candidate[] {
  const candidates: Candidate[] = [];
  const table = compressStructuredContext(body);
  if (table) {
    const decoded = decompressStructuredContext(table.content);
    if (decoded !== undefined && sameJson(decoded, body)) {
      candidates.push({ content: table.content, strategy: "chat.lossless_typed_table",
        notice: "Lossless table form of the original JSON records: every record and value is retained." });
    }
  }
  const minified = minifyJson(body);
  if (minified !== undefined) {
    candidates.push({ content: minified, strategy: "chat.json_minified",
      notice: "Whitespace-free form of the original JSON: every key and value is retained." });
  }
  // Line-template text is exact but not readable in place: a 3B model answered
  // field lookups from it 0/10 times against 10/10 from the raw log
  // (docs/verification/chat-compression/output-and-cache.md). It stays
  // available behind an explicit opt-in until a readability check passes.
  if (options.lineTemplates) {
    const lines = compressLosslessText(body);
    if (lines && decompressLosslessText(lines.content) === body) {
      candidates.push({ content: lines.content, strategy: `chat.${lines.strategy}`,
        notice: "Lossless line-template form of the original text: every character is retained." });
    }
  }
  return candidates;
}

function compactBody(body: string, options: ChatContextOptions): Candidate | undefined {
  let best: Candidate | undefined;
  for (const candidate of candidatesFor(body, options)) {
    const size = candidate.content.length + candidate.notice.length + 32;
    if (size > body.length * MIN_SAVING_RATIO) continue;
    if (!best || size < best.content.length + best.notice.length + 32) best = candidate;
  }
  return best;
}

function compactText(text: string, stats: ChatContextStats, apply: boolean, options: ChatContextOptions): string {
  if (text.length > MAX_MESSAGE_CHARACTERS) return text;
  const blocks = findFencedBlocks(text);
  if (!blocks.length) return text;
  let output = "";
  let cursor = 0;
  for (const block of blocks) {
    const body = text.slice(block.bodyStart, block.bodyEnd);
    if (PROTECTED_INFO.test(block.info) || body.length < MIN_BLOCK_CHARACTERS) continue;
    stats.blocksConsidered++;
    const compacted = compactBody(body, options);
    if (!compacted) continue;
    stats.blocksCompacted++;
    if (!stats.strategies.includes(compacted.strategy)) stats.strategies.push(compacted.strategy);
    stats.originalBlockSha256.push(createHash("sha256").update(body, "utf8").digest("hex"));
    if (!apply) continue;
    // A longer fence than any backtick run in the payload keeps the block closed.
    const longestRun = Math.max(2, ...(compacted.content.match(/`+/gu) ?? []).map(run => run.length));
    const fence = "`".repeat(Math.max(block.fence.length, longestRun + 1));
    output += text.slice(cursor, block.start) +
      `[Orchize ${compacted.notice}]\n${fence}${block.info}\n${compacted.content}\n${fence}`;
    cursor = block.end;
  }
  return output + text.slice(cursor);
}

/**
 * Compacts fenced data in user messages. System prompts, assistant turns and
 * tool traffic pass through unchanged; the general optimizer owns tool output.
 */
export function compactChatMessages(input: ProviderMessage[], mode: ContextTransformMode = "apply", options: ChatContextOptions = {}): ChatContextResult {
  const stats: ChatContextStats = { version: CHAT_CONTEXT_VERSION, mode, blocksConsidered: 0, blocksCompacted: 0,
    charactersBefore: 0, charactersAfter: 0, strategies: [], originalBlockSha256: [] };
  const messages = input.map(message => {
    stats.charactersBefore += message.content.length;
    if (mode === "off" || message.role !== "user" || message.contextKind === "runtime_evidence") {
      stats.charactersAfter += message.content.length;
      return { ...message };
    }
    const content = compactText(message.content, stats, mode === "apply", options);
    stats.charactersAfter += content.length;
    return { ...message, content };
  });
  return { messages, stats };
}

/**
 * Wraps text as an inert fenced block whose fence cannot be closed by the
 * content. Used for the selected previous output on chat follow-ups instead of
 * a JSON string literal, which escaped every newline and quote.
 */
export function fenceUntrusted(text: string, info = "text"): string {
  const longestRun = Math.max(2, ...(text.match(/`+/gu) ?? []).map(run => run.length));
  const fence = "`".repeat(longestRun + 1);
  return `${fence}${info}\n${text}\n${fence}`;
}

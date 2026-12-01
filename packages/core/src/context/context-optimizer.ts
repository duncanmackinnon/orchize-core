import { createHash } from "node:crypto";
import type {
  ContextTransformMode,
  ContextTransformStats,
  ProviderMessage,
  TaskType
} from "@orchize/contracts";
import { compressStructuredContext } from "./structured-context.js";
import { compressLosslessText } from "./lossless-text.js";
import { HeadroomContextCompressor } from "./headroom-compressor.js";

export interface ContextOptimizerOptions {
  runId: string;
  idempotencyKey: string;
  taskType?: TaskType;
  mode?: ContextTransformMode;
  maxInputTokens?: number;
  /** Opt-in candidate: retain all text; never fall back to a lossy excerpt. */
  losslessTextOnly?: boolean;
}

export interface ContextRetrievalSegment {
  ticket: string;
  messageIndex: number;
  role: ProviderMessage["role"];
  toolName?: string;
  originalContent: string;
  originalSha256: string;
  originalCharacters: number;
  condensedCharacters: number;
  strategy: string[];
}

export interface OptimizedProviderContext {
  messages: ProviderMessage[];
  segments: ContextRetrievalSegment[];
  stats: ContextTransformStats;
}

const TOKEN_CHARACTER_RATIO = 4;
const MIN_COMPRESSIBLE_CHARACTERS = 4_000;
const RETRIEVAL_TOOL = "retrieve_context";
const IMPORTANT_LINE =
  /\b(error|failed?|failure|exception|traceback|warning|warn|assert|expected|actual|timeout|denied|invalid|missing|not found|exit|changed|regression|conflict|critical|security)\b/i;

/**
 * A deterministic, local context transform. It never removes messages or
 * mutates system or user prompts, assistant tool-call metadata,
 * or retrieval results. Condensed content is recoverable through a run-scoped
 * ticket persisted by RouterRuntime.
 */
export class LocalContextOptimizer {
  readonly id = "orchize-local-context-v1";

  optimize(
    input: ProviderMessage[],
    options: ContextOptimizerOptions
  ): OptimizedProviderContext {
    const mode = options.mode ?? "apply";
    const optimizerId = options.losslessTextOnly ? "orchize-local-context-v2-lossless-candidate" : this.id;
    const messages = input.map(cloneMessage);
    const before = footprint(messages);
    if (mode === "off") {
      return {
        messages,
        segments: [],
        stats: stats(optimizerId, mode, messages.length, 0, before, before, [], 0)
      };
    }

    const transformed = messages.map(cloneMessage);
    const segments: ContextRetrievalSegment[] = [];
    const strategies = new Set<string>();

    for (const [index, message] of messages.entries()) {
      if (!isCompressible(message)) continue;
      const targetCharacters = targetCharactersFor(message, options.taskType);
      const losslessText = options.losslessTextOnly ? compressLosslessText(message.content) : undefined;
      if (options.losslessTextOnly && !losslessText) continue;
      const structured = options.losslessTextOnly ? undefined : compressStructuredContext(message.content);
      const headroomResult = options.losslessTextOnly ? undefined : HeadroomContextCompressor.compressMessage(message).result;
      const compacted = structured
        ? { content: structured.content, strategies: [structured.strategy] }
        : headroomResult
        ? { content: headroomResult.content, strategies: [headroomResult.strategy] }
        : losslessText ? { content: losslessText.content, strategies: [losslessText.strategy] }
          : compactText(message.content, targetCharacters);
      if (
        compacted.content.length >=
        Math.floor(message.content.length * 0.9)
      ) {
        continue;
      }
      const ticket = contextTicket(options, message.content);
      const marker = [
        structured
          ? "[Orchize lossless typed-table representation; every record and scalar value is retained."
          : headroomResult
          ? `[Headroom content-aware representation (${headroomResult.strategy}); original retained in CCR.`
          : losslessText
          ? "[Orchize lossless line-template representation; all characters and numeric strings are retained."
          : `[Orchize condensed ${lineCount(message.content).toLocaleString("en-US")} lines / ${message.content.length.toLocaleString("en-US")} characters.`,
        `Original is available only inside this run with ${RETRIEVAL_TOOL} ticket "${ticket}".]`
      ].join(" ");
      const condensed = `${marker}\n\n${compacted.content}`;
      if (condensed.length >= message.content.length) continue;
      if (structured && Buffer.byteLength(condensed, "utf8") * 100 >
          Buffer.byteLength(message.content, "utf8") * 85) continue;

      for (const strategy of compacted.strategies) strategies.add(strategy);
      segments.push({
        ticket,
        messageIndex: index,
        role: message.role,
        toolName: message.name,
        originalContent: message.content,
        originalSha256: sha256(message.content),
        originalCharacters: message.content.length,
        condensedCharacters: condensed.length,
        strategy: compacted.strategies
      });
      transformed[index] = { ...message, content: condensed };
    }

    if (mode !== "apply") {
      return {
        messages,
        segments: [],
        stats: stats(
          optimizerId,
          mode,
          messages.length,
          0,
          before,
          before,
          [...strategies],
          0
        )
      };
    }

    fitWithinContextWindow(
      messages,
      transformed,
      options,
      segments,
      strategies
    );
    const after = footprint(transformed);
    return {
      messages: transformed,
      segments,
      stats: stats(
        optimizerId,
        mode,
        messages.length,
        segments.length,
        before,
        after,
        [...strategies],
        segments.length
      )
    };
  }
}

function fitWithinContextWindow(
  original: ProviderMessage[],
  transformed: ProviderMessage[],
  options: ContextOptimizerOptions,
  segments: ContextRetrievalSegment[],
  strategies: Set<string>
): void {
  const maximumTokens = options.maxInputTokens;
  if (
    maximumTokens === undefined ||
    !Number.isFinite(maximumTokens) ||
    maximumTokens <= 0
  ) {
    return;
  }
  const maximumCharacters = Math.max(
    1_000,
    Math.floor(maximumTokens * TOKEN_CHARACTER_RATIO)
  );
  if (footprint(transformed) <= maximumCharacters) return;
  if (options.losslessTextOnly) {
    throw new Error("Lossless context exceeds the model input budget; original-context fallback or explicit scoped recovery is required.");
  }

  const candidates = transformed
    .map((message, index) => ({ message, index }))
    .filter(
      ({ message }) =>
        !isProtected(message) &&
        (message.role === "tool" ||
          (message.role === "user" && message.contextKind === "runtime_evidence") ||
          (message.role === "assistant" && !message.toolCalls?.length)) &&
        message.content.length > 320
    );

  // Preserve the newest evidence when older observations can provide the
  // required headroom. If that is insufficient, compact every eligible
  // message while keeping a run-scoped retrieval ticket for its full text.
  const older = candidates.slice(0, Math.max(0, candidates.length - 2));
  for (const candidate of older) {
    compactForWindow(
      candidate.index,
      480,
      original,
      transformed,
      options,
      maximumCharacters,
      segments,
      strategies
    );
    if (footprint(transformed) <= maximumCharacters) return;
  }
  for (const candidate of candidates) {
    compactForWindow(
      candidate.index,
      candidate.message.role === "tool" ? 700 : 420,
      original,
      transformed,
      options,
      maximumCharacters,
      segments,
      strategies
    );
    if (footprint(transformed) <= maximumCharacters) return;
  }
  strategies.add("protected_context_headroom_exhausted");
}

function compactForWindow(
  index: number,
  minimumCharacters: number,
  original: ProviderMessage[],
  transformed: ProviderMessage[],
  options: ContextOptimizerOptions,
  maximumCharacters: number,
  segments: ContextRetrievalSegment[],
  strategies: Set<string>
): void {
  const message = transformed[index];
  const source = original[index];
  if (!message || !source) return;
  const excess = footprint(transformed) - maximumCharacters;
  if (excess <= 0) return;
  const targetCharacters = Math.max(
    minimumCharacters,
    message.content.length - excess
  );
  if (targetCharacters >= message.content.length - 80) return;

  const existing = segments.find((segment) => segment.messageIndex === index);
  const originalContent = existing?.originalContent ?? source.content;
  const ticket = existing?.ticket ?? contextTicket(options, originalContent);
  const marker = [
    `[Orchize condensed ${lineCount(originalContent).toLocaleString("en-US")} lines / ${originalContent.length.toLocaleString("en-US")} characters to fit this model's context window.`,
    `The run-scoped original is available with ${RETRIEVAL_TOOL} ticket "${ticket}".]`
  ].join(" ");
  const excerptLimit = Math.max(120, targetCharacters - marker.length - 2);
  const compacted = compactText(originalContent, excerptLimit);
  const excerpt = boundedHeadTail(compacted.content, excerptLimit);
  const condensed = `${marker}\n\n${excerpt}`;
  if (condensed.length >= message.content.length) return;

  transformed[index] = { ...message, content: condensed };
  const segmentStrategies = [
    ...new Set([...compacted.strategies, "context_window_fit"])
  ];
  for (const strategy of segmentStrategies) strategies.add(strategy);
  if (existing) {
    existing.condensedCharacters = condensed.length;
    existing.strategy = [
      ...new Set([...existing.strategy.filter((strategy) => strategy !== "lossless_typed_table"), ...segmentStrategies])
    ];
    if (!segments.some((segment) => segment.strategy.includes("lossless_typed_table"))) {
      strategies.delete("lossless_typed_table");
    }
  } else {
    segments.push({
      ticket,
      messageIndex: index,
      role: source.role,
      toolName: source.name,
      originalContent,
      originalSha256: sha256(originalContent),
      originalCharacters: originalContent.length,
      condensedCharacters: condensed.length,
      strategy: segmentStrategies
    });
  }
}

function isProtected(message: ProviderMessage): boolean {
  return message.role === "system" ||
    (message.role === "user" && message.contextKind !== "runtime_evidence") ||
    message.name === RETRIEVAL_TOOL ||
    message.content.startsWith("[Orchize retrieved context");
}

function isCompressible(message: ProviderMessage): boolean {
  if (message.content.length < MIN_COMPRESSIBLE_CHARACTERS) return false;
  return !isProtected(message) && (message.role === "tool" || message.contextKind === "runtime_evidence");
}

function targetCharactersFor(
  message: ProviderMessage,
  taskType?: TaskType
): number {
  if (message.name === "read_file" || message.name === "git_diff") {
    return taskType === "long_context_synthesis" ? 14_000 : 10_000;
  }
  if (
    message.name === "run_tests" ||
    message.name === "run_build" ||
    message.name === "run_lint" ||
    message.name === "execute_process" ||
    message.name === "run_terminal"
  ) {
    return 5_000;
  }
  return 6_000;
}

function compactText(
  value: string,
  maximumCharacters: number
): { content: string; strategies: string[] } {
  const normalized = value.replace(/\r\n/g, "\n").replace(/\n{4,}/g, "\n\n\n");
  const deduplicated = collapseAdjacentDuplicates(normalized.split("\n"));
  const strategies: string[] = [];
  if (deduplicated.collapsed > 0) strategies.push("deduplicate_lines");

  let lines = deduplicated.lines;
  let content = lines.join("\n");
  if (content.length > maximumCharacters) {
    lines = salientWindow(lines, maximumCharacters);
    content = lines.join("\n");
    strategies.push("salience_window");
  }
  if (content.length > maximumCharacters) {
    content = boundedHeadTail(content, maximumCharacters);
    strategies.push("bounded_head_tail");
  }
  return { content, strategies: [...new Set(strategies)] };
}

function collapseAdjacentDuplicates(lines: string[]): {
  lines: string[];
  collapsed: number;
} {
  const output: string[] = [];
  let collapsed = 0;
  for (let index = 0; index < lines.length; ) {
    const line = lines[index] ?? "";
    let end = index + 1;
    while (end < lines.length && lines[end] === line) end += 1;
    const count = end - index;
    output.push(line);
    if (count > 1 && line.trim()) {
      output.push(`[preceding line repeated ${count - 1} more time${count === 2 ? "" : "s"}]`);
      collapsed += count - 1;
    } else if (count > 2) {
      collapsed += count - 2;
      output.push("");
    }
    index = end;
  }
  return { lines: output, collapsed };
}

function salientWindow(lines: string[], maximumCharacters: number): string[] {
  const selected = new Set<number>();
  const head = Math.min(28, lines.length);
  const tailStart = Math.max(head, lines.length - 28);
  for (let index = 0; index < head; index += 1) selected.add(index);
  for (let index = tailStart; index < lines.length; index += 1) {
    selected.add(index);
  }
  for (let index = head; index < tailStart; index += 1) {
    if (IMPORTANT_LINE.test(lines[index] ?? "")) {
      for (
        let context = Math.max(head, index - 1);
        context <= Math.min(tailStart - 1, index + 1);
        context += 1
      ) {
        selected.add(context);
      }
    }
  }

  const ordered = [...selected].sort((left, right) => left - right);
  const output: string[] = [];
  let previous = -1;
  let characters = 0;
  for (const index of ordered) {
    const gap =
      previous >= 0 && index > previous + 1
        ? `...[${index - previous - 1} non-salient lines omitted; original is retrievable]...`
        : undefined;
    const additions = [gap, lines[index]].filter(
      (line): line is string => line !== undefined
    );
    const additionCharacters = additions.reduce(
      (sum, line) => sum + line.length + 1,
      0
    );
    if (characters + additionCharacters > maximumCharacters && output.length) {
      continue;
    }
    output.push(...additions);
    characters += additionCharacters;
    previous = index;
  }
  return output;
}

function boundedHeadTail(value: string, maximumCharacters: number): string {
  if (value.length <= maximumCharacters) return value;
  const marker =
    "\n...[additional context omitted; retrieve the run-scoped original if needed]...\n";
  const available = Math.max(0, maximumCharacters - marker.length);
  const head = Math.floor(available * 0.55);
  return `${value.slice(0, head)}${marker}${value.slice(
    value.length - (available - head)
  )}`;
}

function stats(
  provider: string,
  mode: ContextTransformMode,
  messagesExamined: number,
  messagesChanged: number,
  charactersBefore: number,
  charactersAfter: number,
  strategies: string[],
  retrievalTicketsIssued: number
): ContextTransformStats {
  const estimatedTokensBefore = estimateTokens(charactersBefore);
  const estimatedTokensAfter = estimateTokens(charactersAfter);
  return {
    provider,
    mode,
    messagesExamined,
    messagesChanged,
    charactersBefore,
    charactersAfter,
    estimatedTokensBefore,
    estimatedTokensAfter,
    estimatedTokensSaved: Math.max(
      0,
      estimatedTokensBefore - estimatedTokensAfter
    ),
    retrievalTicketsIssued,
    strategies
  };
}

function footprint(messages: ProviderMessage[]): number {
  return messages.reduce(
    (total, message) =>
      total +
      message.content.length +
      JSON.stringify(message.toolCalls ?? []).length,
    0
  );
}

function estimateTokens(characters: number): number {
  return Math.ceil(characters / TOKEN_CHARACTER_RATIO);
}

function contextTicket(
  options: ContextOptimizerOptions,
  content: string
): string {
  // Retrieval identifies immutable bytes within a run, not a provider call or
  // position. Keeping this stable also keeps unchanged prompt prefixes stable.
  return `ctx_${createHash("sha256")
    .update(options.runId)
    .update("\0")
    .update(content)
    .digest("hex")
    .slice(0, 20)}`;
}

function sha256(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

function lineCount(value: string): number {
  return value ? value.split(/\r?\n/).length : 0;
}

function cloneMessage(message: ProviderMessage): ProviderMessage {
  return {
    ...message,
    toolCalls: message.toolCalls?.map((call) => ({
      ...call,
      arguments: structuredClone(call.arguments)
    }))
  };
}

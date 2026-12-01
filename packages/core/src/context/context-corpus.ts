import { createHash } from "node:crypto";

const CONTEXT_MARKER = "```orchize-context-v1";
const CONTEXT_FENCE = /^```orchize-context-v1\n([\s\S]*)\n```$/u;
const COMPARISON_MARKER = "```orchize-context-compare-v1";
const COMPARISON_FENCE = /^```orchize-context-compare-v1\n([\s\S]*)\n```$/u;
const REPRESENTATION_MARKER = "```orchize-context-compare-v2";
const REPRESENTATION_FENCE = /^```orchize-context-compare-v2\n([\s\S]*)\n```$/u;
const SOURCE_ID = /^[a-zA-Z0-9_-]{1,80}$/u;
const MAX_INSTRUCTION_CHARACTERS = 64_000;
const MAX_SOURCE_CHARACTERS = 8_000_000;
const MAX_SOURCES = 64;
const MAX_RANGES = 32;

export interface ContextSource {
  id: string;
  content: string;
  sha256: string;
  characters: number;
}

export interface ContextSubmission {
  version: 1;
  instructions: string;
  sources: ContextSource[];
  sha256: string;
  experiment?: { version: 1; modelId: string } | {
    version: 2; modelId: string; order: Array<"direct-full-context" | "lossless-lines-v2">;
  };
}

export interface ContextSourceRange {
  sourceId: string;
  start: number;
  end: number;
}

export interface ResolvedContextRange extends ContextSourceRange {
  content: string;
  sha256: string;
}

interface ContextPayload {
  version: 1;
  instructions: string;
  sources: Array<{ id: string; content: string }>;
}

/**
 * Parse the explicit, whole-prompt context submission envelope. Ordinary prompts
 * are ignored; a prompt containing the v1 fence marker must be fully valid.
 */
export function parseContextSubmission(prompt: string): ContextSubmission | undefined {
  if (!prompt.includes(CONTEXT_MARKER) && !prompt.includes(COMPARISON_MARKER) && !prompt.includes(REPRESENTATION_MARKER)) return undefined;

  const comparison = prompt.startsWith(COMPARISON_MARKER);
  const representation = prompt.startsWith(REPRESENTATION_MARKER);
  const match = (representation ? REPRESENTATION_FENCE : comparison ? COMPARISON_FENCE : CONTEXT_FENCE).exec(prompt);
  if (!match) {
    throw new Error("The orchize context marker must wrap the entire prompt.");
  }

  let raw = parseContextJson(match[1]!);
  let experiment: ContextSubmission["experiment"];
  if (comparison || representation) {
    if (!isRecord(raw) || !hasOnlyKeys(raw, ["version", "modelId", "instructions", "sources", ...(representation ? ["order"] : [])]) ||
        typeof raw.modelId !== "string" || !/^[A-Za-z0-9][A-Za-z0-9_.-]{0,99}:reasoning-(?:none|minimal|low|medium|high|xhigh|max|ultra)$/.test(raw.modelId)) {
      throw new Error("Document comparisons require one exact subscription model and the complete instructions and sources.");
    }
    if (representation) {
      if (raw.version !== 2 || !Array.isArray(raw.order) || raw.order.length !== 2 || new Set(raw.order).size !== 2 ||
          !raw.order.every(arm => arm === "direct-full-context" || arm === "lossless-lines-v2")) {
        throw new Error("Representation comparisons require both fixed methods in their preregistered order.");
      }
      experiment = { version: 2, modelId: raw.modelId, order: [...raw.order] };
    } else experiment = { version: 1, modelId: raw.modelId };
    raw = { version: representation ? 1 : raw.version, instructions: raw.instructions, sources: raw.sources };
  }
  const payload = validatePayload(raw);
  const sources = payload.sources.map((source) => ({
    ...source,
    sha256: sha256(source.content),
    characters: source.content.length
  }));

  return {
    version: 1,
    instructions: payload.instructions,
    sources,
    sha256: hashSubmission(payload.instructions, payload.sources),
    ...(experiment ? { experiment } : {})
  };
}

/** Parse JSON without permitting JSON.parse's last-value-wins duplicate-key behavior. */
export function parseContextJson(value: string): unknown {
  rejectDuplicateJsonKeys(value);
  try {
    return JSON.parse(value) as unknown;
  } catch (error) {
    throw new Error("The orchize context payload must be valid JSON.", { cause: error });
  }
}

/** Resolve bounded, integrity-checked UTF-16 ranges from a parsed submission. */
export function resolveContextRanges(
  submission: ContextSubmission,
  ranges: ContextSourceRange[],
  maxCharacters = 30_000
): ResolvedContextRange[] {
  if (!Number.isSafeInteger(maxCharacters) || maxCharacters < 0) {
    throw new Error("The context range character limit must be a non-negative safe integer.");
  }
  if (!Array.isArray(ranges) || ranges.length < 1 || ranges.length > MAX_RANGES) {
    throw new Error(`A context request must contain 1 to ${MAX_RANGES} ranges.`);
  }

  assertSubmissionIntegrity(submission);
  const sources = new Map(submission.sources.map((source) => [source.id, source]));
  const bySource = new Map<string, ContextSourceRange[]>();
  let totalCharacters = 0;

  for (const range of ranges) {
    if (!isRecord(range) || !hasOnlyKeys(range, ["sourceId", "start", "end"])) {
      throw new Error("Each context range must contain only sourceId, start, and end.");
    }
    if (typeof range.sourceId !== "string") {
      throw new Error("Each context range must name a source.");
    }
    const source = sources.get(range.sourceId);
    if (!source) throw new Error(`Unknown context source: ${range.sourceId}`);
    if (!Number.isSafeInteger(range.start) || !Number.isSafeInteger(range.end)) {
      throw new Error("Context range offsets must be safe integers.");
    }
    if (range.start < 0 || range.end <= range.start || range.end > source.content.length) {
      throw new Error(`Invalid context range for source: ${range.sourceId}`);
    }
    if (
      splitsSurrogatePair(source.content, range.start) ||
      splitsSurrogatePair(source.content, range.end)
    ) {
      throw new Error(`Context range splits a UTF-16 surrogate pair: ${range.sourceId}`);
    }

    totalCharacters += range.end - range.start;
    if (totalCharacters > maxCharacters) {
      throw new Error("Context ranges exceed the character limit.");
    }
    const prior = bySource.get(range.sourceId) ?? [];
    prior.push(range);
    bySource.set(range.sourceId, prior);
  }

  for (const [sourceId, sourceRanges] of bySource) {
    const ordered = [...sourceRanges].sort((left, right) => left.start - right.start);
    for (let index = 1; index < ordered.length; index += 1) {
      if (ordered[index]!.start < ordered[index - 1]!.end) {
        throw new Error(`Context ranges overlap for source: ${sourceId}`);
      }
    }
  }

  return ranges.map((range) => {
    const content = sources.get(range.sourceId)!.content.slice(range.start, range.end);
    return { ...range, content, sha256: sha256(content) };
  });
}

function validatePayload(value: unknown): ContextPayload {
  if (!isRecord(value) || !hasOnlyKeys(value, ["version", "instructions", "sources"])) {
    throw new Error("The context payload must contain only version, instructions, and sources.");
  }
  if (value.version !== 1) throw new Error("The context payload version must be 1.");
  if (
    typeof value.instructions !== "string" ||
    value.instructions.trim().length === 0 ||
    value.instructions.length > MAX_INSTRUCTION_CHARACTERS
  ) {
    throw new Error(
      `Context instructions must contain 1 to ${MAX_INSTRUCTION_CHARACTERS} characters.`
    );
  }
  if (!Array.isArray(value.sources) || value.sources.length < 1 || value.sources.length > MAX_SOURCES) {
    throw new Error(`A context payload must contain 1 to ${MAX_SOURCES} sources.`);
  }

  const ids = new Set<string>();
  let totalCharacters = 0;
  const sources = value.sources.map((source): { id: string; content: string } => {
    if (!isRecord(source) || !hasOnlyKeys(source, ["id", "content"])) {
      throw new Error("Each context source must contain only id and content.");
    }
    if (typeof source.id !== "string" || !SOURCE_ID.test(source.id)) {
      throw new Error("Context source IDs must be 1 to 80 simple ASCII characters.");
    }
    if (ids.has(source.id)) throw new Error(`Duplicate context source ID: ${source.id}`);
    ids.add(source.id);
    if (typeof source.content !== "string" || source.content.length === 0) {
      throw new Error(`Context source content must be non-empty: ${source.id}`);
    }
    totalCharacters += source.content.length;
    if (totalCharacters > MAX_SOURCE_CHARACTERS) {
      throw new Error(`Context source content exceeds ${MAX_SOURCE_CHARACTERS} characters.`);
    }
    return { id: source.id, content: source.content };
  });

  return { version: 1, instructions: value.instructions, sources };
}

function assertSubmissionIntegrity(submission: ContextSubmission): void {
  if (
    !isRecord(submission) ||
    !hasOnlyKeys(submission, ["version", "instructions", "sources", "sha256", ...(Object.hasOwn(submission, "experiment") ? ["experiment"] : [])]) ||
    typeof submission.sha256 !== "string"
  ) {
    throw new Error("Invalid context submission.");
  }
  if (Object.hasOwn(submission, "experiment") && (!isRecord(submission.experiment) ||
      !hasOnlyKeys(submission.experiment, ["version", "modelId"]) || submission.experiment.version !== 1 ||
      typeof submission.experiment.modelId !== "string" ||
      !/^[A-Za-z0-9][A-Za-z0-9_.-]{0,99}:reasoning-(?:none|minimal|low|medium|high|xhigh|max|ultra)$/.test(submission.experiment.modelId))) {
    throw new Error("Invalid document comparison identity.");
  }

  const payload = validatePayload({
    version: submission.version,
    instructions: submission.instructions,
    sources: Array.isArray(submission.sources)
      ? submission.sources.map((source) => {
          if (
            !isRecord(source) ||
            !hasOnlyKeys(source, ["id", "content", "sha256", "characters"]) ||
            typeof source.sha256 !== "string" ||
            !Number.isSafeInteger(source.characters)
          ) {
            throw new Error("Invalid context source manifest.");
          }
          if (source.characters !== source.content.length || source.sha256 !== sha256(source.content)) {
            throw new Error(`Context source integrity check failed: ${String(source.id)}`);
          }
          return { id: source.id, content: source.content };
        })
      : submission.sources
  });

  if (submission.sha256 !== hashSubmission(payload.instructions, payload.sources)) {
    throw new Error("Context submission integrity check failed.");
  }
}

function hashSubmission(
  instructions: string,
  sources: Array<{ id: string; content: string }>
): string {
  return sha256(JSON.stringify({ version: 1, instructions, sources }));
}

function sha256(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

function splitsSurrogatePair(value: string, offset: number): boolean {
  if (offset <= 0 || offset >= value.length) return false;
  const left = value.charCodeAt(offset - 1);
  const right = value.charCodeAt(offset);
  return left >= 0xd800 && left <= 0xdbff && right >= 0xdc00 && right <= 0xdfff;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function hasOnlyKeys(value: Record<string, unknown>, allowed: string[]): boolean {
  const keys = Object.keys(value);
  return keys.length === allowed.length && keys.every((key) => allowed.includes(key));
}

/** Detect decoded duplicate names before JSON.parse discards all but the last value. */
function rejectDuplicateJsonKeys(json: string): void {
  let offset = 0;

  const skipWhitespace = (): void => {
    while (/\s/u.test(json[offset] ?? "")) offset += 1;
  };

  const scanString = (): string => {
    const start = offset;
    offset += 1;
    while (offset < json.length) {
      const character = json[offset]!;
      if (character === '"') {
        offset += 1;
        return JSON.parse(json.slice(start, offset)) as string;
      }
      if (character === "\\") offset += 1;
      offset += 1;
    }
    throw new Error("The orchize context payload must be valid JSON.");
  };

  const scanValue = (): void => {
    skipWhitespace();
    if (json[offset] === "{") {
      scanObject();
      return;
    }
    if (json[offset] === "[") {
      scanArray();
      return;
    }
    if (json[offset] === '"') {
      scanString();
      return;
    }
    while (offset < json.length && !/[\s,\]}]/u.test(json[offset]!)) offset += 1;
  };

  const scanObject = (): void => {
    offset += 1;
    const keys = new Set<string>();
    skipWhitespace();
    if (json[offset] === "}") {
      offset += 1;
      return;
    }
    while (offset < json.length) {
      skipWhitespace();
      if (json[offset] !== '"') return;
      const key = scanString();
      if (keys.has(key)) throw new Error(`Duplicate JSON key: ${key}`);
      keys.add(key);
      skipWhitespace();
      if (json[offset] !== ":") return;
      offset += 1;
      scanValue();
      skipWhitespace();
      if (json[offset] === "}") {
        offset += 1;
        return;
      }
      if (json[offset] !== ",") return;
      offset += 1;
    }
  };

  const scanArray = (): void => {
    offset += 1;
    skipWhitespace();
    if (json[offset] === "]") {
      offset += 1;
      return;
    }
    while (offset < json.length) {
      scanValue();
      skipWhitespace();
      if (json[offset] === "]") {
        offset += 1;
        return;
      }
      if (json[offset] !== ",") return;
      offset += 1;
    }
  };

  try {
    scanValue();
  } catch (error) {
    if (error instanceof Error && error.message.startsWith("Duplicate JSON key:")) throw error;
    throw new Error("The orchize context payload must be valid JSON.", { cause: error });
  }
}

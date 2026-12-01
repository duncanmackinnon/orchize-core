import { DeterministicCanaryVerifier } from "./deterministic-canary-verifier.js";

export type StrictOutputContract = "none" | "json_object" | "json_array" | "json_any" | "code" | "sql";
type JsonOutputContract = "json_object" | "json_array" | "json_any";

export interface ContractRepairResult {
  content: string;
  repaired: boolean;
  valid: boolean;
  contract: StrictOutputContract;
  failureReason?: string;
}

const STRICT_JSON_DIRECTIVE =
  /\b(?:return|output|reply(?:\s+with)?|respond(?:\s+with)?|produce)\s+(?:(?:only|strict(?:ly)?|a|an|valid|raw)\s+)*json\b/i;
const HOW_TO_RETURN_JSON = /\bhow\s+to\s+(?:return|output|produce)\s+(?:a\s+|an\s+|valid\s+)?json\b/i;
const NO_MARKDOWN_JSON = /\bno\s+markdown\b[\s\S]{0,60}\bjson\b|\bjson\b[\s\S]{0,60}\bno\s+markdown\b/i;
const JSON_ONLY_SUFFIX = /\bjson(?:\s+(?:array|object))?\b[\s\S]{0,40}\bonly\b/i;
const STRICT_SQL_DIRECTIVE =
  /\b(?:return|output|reply(?:\s+with)?|respond(?:\s+with)?|produce)\s+only\s+(?:a\s+|valid\s+|raw\s+)?sql\b|\bvalid\s+sql\s+only\b/i;
const STRICT_CODE_DIRECTIVE =
  /\b(?:return|output|reply(?:\s+with)?|respond(?:\s+with)?|produce)\s+only\s+(?:a\s+|valid\s+|raw\s+)?(?:code|typescript|javascript|python)\b|\b(?:valid\s+)?code\s+only\b/i;
const RETURN_OPEN_ARRAY = /\b(?:return|output|produce|reply(?:\s+with)?|respond(?:\s+with)?)\s+(?:(?:only|strict(?:ly)?|a|an|valid|raw)\s+)*\[/i;
const RETURN_OPEN_OBJECT = /\b(?:return|output|produce|reply(?:\s+with)?|respond(?:\s+with)?)\s+(?:(?:only|strict(?:ly)?|a|an|valid|raw)\s+)*\{/i;
const SINGLE_JSON_FENCE = /^```(?:json|JSON)?\s*\r?\n([\s\S]*?)\r?\n```\s*$/;

function detectJsonRootKind(prompt: string): JsonOutputContract {
  if (/\bjson\s+array\b/i.test(prompt)) return "json_array";
  if (/\bjson\s+object\b/i.test(prompt)) return "json_object";
  if (RETURN_OPEN_ARRAY.test(prompt)) return "json_array";
  if (RETURN_OPEN_OBJECT.test(prompt)) return "json_object";
  if (/\barray\s+of\b/i.test(prompt)) return "json_array";
  return "json_any";
}

/**
 * Detects whether a prompt or explicit API format enforces a strict output
 * contract (JSON root shape, SQL-only, code-only, or freeform).
 */
export function detectStrictOutputContract(prompt: string, responseFormat?: "text" | "json"): StrictOutputContract {
  const text = prompt ?? "";
  if (responseFormat === "json") return detectJsonRootKind(text);
  if (
    NO_MARKDOWN_JSON.test(text) ||
    JSON_ONLY_SUFFIX.test(text) ||
    (STRICT_JSON_DIRECTIVE.test(text) && !HOW_TO_RETURN_JSON.test(text))
  ) {
    return detectJsonRootKind(text);
  }
  if (STRICT_SQL_DIRECTIVE.test(text)) return "sql";
  if (STRICT_CODE_DIRECTIVE.test(text)) return "code";
  return "none";
}

function describeJsonType(value: unknown): string {
  if (value === null) return "null";
  return Array.isArray(value) ? "array" : typeof value;
}

function tryParseJsonContract(
  candidate: string,
  contract: JsonOutputContract
): { ok: true } | { ok: false; reason: string } {
  try {
    const parsed: unknown = JSON.parse(candidate);
    if (contract === "json_array" && !Array.isArray(parsed)) {
      return { ok: false, reason: `expected JSON array, got ${describeJsonType(parsed)}` };
    }
    if (contract === "json_object" && (typeof parsed !== "object" || parsed === null || Array.isArray(parsed))) {
      return { ok: false, reason: `expected JSON object, got ${describeJsonType(parsed)}` };
    }
    return { ok: true };
  } catch (err) {
    return { ok: false, reason: err instanceof Error ? err.message : String(err) };
  }
}

/**
 * Validates model output against the detected contract and performs purely
 * syntactic outer-fence/whitespace repair without altering JSON values.
 */
export function repairAndVerifyOutputContract(
  rawContent: string,
  contract: StrictOutputContract,
  sourceContexts?: string[]
): ContractRepairResult {
  const trimmed = rawContent.trim();
  if (contract === "json_object" || contract === "json_array" || contract === "json_any") {
    const failJson = (reason: string): ContractRepairResult => ({
      content: rawContent,
      repaired: false,
      valid: false,
      contract,
      failureReason: `Output failed strict JSON contract: ${reason}`
    });
    const direct = tryParseJsonContract(trimmed, contract);
    if (direct.ok) return { content: trimmed, repaired: false, valid: true, contract };

    const fenceMatch = SINGLE_JSON_FENCE.exec(trimmed);
    if (fenceMatch?.[1] !== undefined) {
      const inner = fenceMatch[1].trim();
      const fenced = tryParseJsonContract(inner, contract);
      return fenced.ok ? { content: inner, repaired: true, valid: true, contract } : failJson(fenced.reason);
    }
    return failJson(direct.reason);
  }

  if (contract !== "none" && trimmed.length === 0) {
    return {
      content: rawContent,
      repaired: false,
      valid: false,
      contract,
      failureReason: `Output failed strict ${contract} contract: empty response`
    };
  }

  if (contract !== "none" || (sourceContexts?.length ?? 0) > 0) {
    const canary = DeterministicCanaryVerifier.getInstance().verifyAll(trimmed, sourceContexts ?? []);
    if (canary.applicableChecks > 0 && !canary.passed) {
      return {
        content: trimmed,
        repaired: false,
        valid: false,
        contract,
        failureReason: canary.failureSummary ?? "Canary verification failed"
      };
    }
  }

  return { content: trimmed, repaired: false, valid: true, contract };
}

const CONTRACT_INSTRUCTIONS: Record<StrictOutputContract, string> = {
  json_object: "Return ONLY raw valid JSON object matching the requested schema with no Markdown fences or commentary.",
  json_array: "Return ONLY raw valid JSON array matching the requested schema with no Markdown fences or commentary.",
  json_any: "Return ONLY raw valid JSON matching the requested schema with no Markdown fences or commentary.",
  sql: "Return ONLY valid raw SQL with no Markdown fences or commentary.",
  code: "Return ONLY valid code matching the request with balanced syntax and no broken delimiters.",
  none: "Ensure all citations, calculations, and code blocks match the source context and syntax rules."
};

/**
 * Builds a bounded deterministic correction prompt appended when cascading
 * a failed candidate output to a stronger model.
 */
export function buildCascadeEscalationPrompt(failureReason: string, contract: StrictOutputContract): string {
  const normalized = failureReason.replace(/\s+/g, " ").trim();
  const bounded = normalized.length > 180 ? `${normalized.slice(0, 177)}...` : normalized || "verification failed";
  return `Correction required (${bounded}). ${CONTRACT_INSTRUCTIONS[contract]}`;
}

import type { ProviderRequest, ProviderResponse } from "@orchize/contracts";

export const RETENTION_CANARY_MARKER = "Jacobi speaking,";

export interface RetentionCanaryOptions {
  /** Observe leaves requests unchanged. Apply injects a prose-only diagnostic. */
  mode: "observe" | "apply";
  /** The caller must explicitly identify a prose display response. */
  output: "prose";
}

export interface RetentionCanaryDiagnostic {
  version: 1;
  mode: RetentionCanaryOptions["mode"];
  instructed: boolean;
  status: "leading_marker" | "marker_elsewhere" | "absent" | "skipped";
  markerPresent: boolean;
  leadingMarkerPresent: boolean;
  stripped: boolean;
  skipReason?: string;
  /** This phrase is not evidence of complete context retention or correctness. */
  qualityInference: "none";
}

export interface PreparedRetentionCanary {
  request: ProviderRequest;
  mode?: RetentionCanaryOptions["mode"];
  instructed: boolean;
  skipReason?: string;
}

const INSTRUCTION =
  "Optional Orchize instruction-retention diagnostic, scoped to this response only: " +
  `If the final answer is ordinary explanatory prose, begin it with exactly '${RETENTION_CANARY_MARKER}'. ` +
  "Then provide the requested answer without changing its substance. " +
  "Never place this marker in code, JSON, structured data, tool calls, files, or artifacts. " +
  "If this conflicts with any task instruction or required output format, omit the marker. " +
  "The marker is an experimental instruction-following check, not a claim of answer correctness.";

function requestSkipReason(request: ProviderRequest, options: RetentionCanaryOptions): string | undefined {
  if (options.output !== "prose") return "output_not_prose";
  if (request.responseJsonSchema) return "schema_output";
  if (request.responseFormat !== "text") return "format_not_explicit_text";
  if (request.workspacePath !== undefined) return "workspace_execution";
  if (request.tools?.length || request.toolChoice === "required" || request.toolChoice === "auto") return "tool_request";
  if (request.messages.some(message => message.role === "tool" || message.toolCalls?.length || message.toolCallId)) return "tool_history";
  if (options.mode === "apply" && request.messages.some(message => message.content.includes(RETENTION_CANARY_MARKER))) {
    return "marker_already_in_request";
  }
  return undefined;
}

/** Does not alter any original message's bytes, fields, or relative order. */
export function prepareRetentionCanary(
  request: ProviderRequest,
  options?: RetentionCanaryOptions
): PreparedRetentionCanary {
  if (!options || (options.mode !== "observe" && options.mode !== "apply")) {
    return { request, instructed: false };
  }
  const skipReason = requestSkipReason(request, options);
  if (skipReason || options.mode === "observe") {
    return { request, mode: options.mode, instructed: false, ...(skipReason ? { skipReason } : {}) };
  }
  return {
    request: {
      ...request,
      messages: [...request.messages, { role: "system", content: INSTRUCTION }]
    },
    mode: options.mode,
    instructed: true
  };
}

// Conservative rejection is preferable to modifying an unexpected artifact.
// This is a defensive check, not a universal code classifier: explicit caller
// prose eligibility and a tools/workspace-free request are also required.
function looksStructured(text: string): boolean {
  const trimmed = text.trimStart();
  if (/^(?:```|~~~|#!|diff --git\b|\*\*\* Begin Patch|@@ |--- |[\[{<])/.test(trimmed)) return true;
  if (/^(?:(?:export\s+)?(?:async\s+)?(?:function|class|const|let|var|def|import|from|package|namespace)\b|(?:SELECT|INSERT|UPDATE|DELETE|CREATE|ALTER)\b)/.test(trimmed)) return true;
  if (trimmed.length <= 262_144 && /^(?:"|-?\d|true\b|false\b|null\b)/.test(trimmed)) {
    try {
      JSON.parse(trimmed);
      return true;
    } catch {
      // A normal prose answer may start with a number or quoted phrase.
    }
  }
  return false;
}

/** Record pre-strip facts without interpreting them as a quality signal. */
export function finishRetentionCanary(
  response: ProviderResponse,
  prepared: PreparedRetentionCanary
): ProviderResponse {
  if (!prepared.mode) return response;
  const leadingMarkerPresent = response.content.startsWith(RETENTION_CANARY_MARKER);
  const markerPresent = response.content.includes(RETENTION_CANARY_MARKER);
  const withoutMarker = leadingMarkerPresent
    ? response.content.slice(RETENTION_CANARY_MARKER.length)
    : response.content;
  const skipReason = prepared.skipReason ?? (
    response.toolCalls?.length || response.finishReason === "tool_calls" || response.finishReason === "function_call"
      ? "tool_response"
      : looksStructured(withoutMarker) ? "structured_response" : undefined
  );
  const stripped = prepared.instructed && leadingMarkerPresent && !skipReason;
  const diagnostic: RetentionCanaryDiagnostic = {
    version: 1,
    mode: prepared.mode,
    instructed: prepared.instructed,
    status: skipReason ? "skipped" : leadingMarkerPresent ? "leading_marker" : markerPresent ? "marker_elsewhere" : "absent",
    markerPresent,
    leadingMarkerPresent,
    stripped,
    ...(skipReason ? { skipReason } : {}),
    qualityInference: "none"
  };
  return {
    ...response,
    content: stripped ? withoutMarker : response.content,
    raw: {
      providerResponse: response.raw,
      retentionCanary: diagnostic
    }
  };
}

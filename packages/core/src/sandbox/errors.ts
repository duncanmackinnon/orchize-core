export type SealedRunnerErrorCode =
  | "INVALID_CONFIGURATION"
  | "DOCKER_UNAVAILABLE"
  | "IMAGE_UNAVAILABLE"
  | "INVALID_PATH"
  | "UNSAFE_FILESYSTEM_ENTRY"
  | "APPROVAL_MISMATCH"
  | "INPUT_CHANGED"
  | "VERIFIER_CHANGED"
  | "OUTPUT_SCOPE_VIOLATION"
  | "OUTPUT_LIMIT_EXCEEDED";

export class SealedRunnerError extends Error {
  constructor(
    readonly code: SealedRunnerErrorCode,
    message: string,
    readonly details?: Readonly<Record<string, unknown>>
  ) {
    super(message);
    this.name = "SealedRunnerError";
  }
}

/** Every error a run can end with carries a stable `code`: investigations are grouped by it. */
export type ErrorCode =
  | "POLICY_DENIED"
  | "APPROVAL_REJECTED"
  | "TOOL_ERROR"
  | "TOOL_UNAVAILABLE"
  | "TOOL_INPUT_INVALID"
  | "SCHEMA_DRIFT"
  | "OUTPUT_DRIFT"
  | "OUTPUT_UNCHECKED"
  | "INPUT_INVALID"
  | "LLM_OUTPUT_INVALID"
  | "LLM_ERROR"
  | "AGENT_ERROR"
  | "NON_DETERMINISM"
  | "INTEGRITY"
  | "SANDBOX_UNAVAILABLE"
  | "LIMIT_WALL_CLOCK"
  | "LIMIT_MEMORY"
  | "LIMIT_TOOL_CALLS"
  | "SCRIPT_ERROR"
  | "UNRECORDED_CALL"
  | "CONFIG"
  | "NOT_FOUND"
  | "STATE"
  | "IMPORT_REFUSED"
  | "TOOL_AUTH"
  | "RECORDING_REFUSED"
  | "TOO_LARGE"
  | "TOO_MANY_JOBS"
  | "UNAUTHORIZED"
  | "FORBIDDEN";

export class ByroteError extends Error {
  override readonly name: string = "ByroteError";
  constructor(
    readonly code: ErrorCode,
    message: string,
    readonly details?: unknown,
  ) {
    super(message);
  }
}

export interface SerializedError {
  code: ErrorCode;
  message: string;
  step?: string;
  details?: unknown;
  /** Who knows that a failed write was not made: byrote, which never sent it, or the tool's source, by contract. Missing: nobody. */
  notMade?: "byrote" | "source";
}

export function serializeError(error: unknown): SerializedError {
  if (error instanceof ByroteError) {
    return { code: error.code, message: error.message, ...(error.details === undefined ? {} : { details: error.details }) };
  }
  return { code: "SCRIPT_ERROR", message: error instanceof Error ? error.message : String(error) };
}

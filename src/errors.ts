export type ErrorCode =
  | "schema_invalid"
  | "base_revision_required"
  | "revision_conflict"
  | "unknown_target"
  | "unknown_token"
  | "target_drift"
  | "unsafe_source"
  | "unsupported_source"
  | "op_id_conflict"
  | "project_exists"
  | "project_not_found"
  | "unsupported_surface"
  | "render_failed"
  | "verification_failed";

export class CodexDesignError extends Error {
  constructor(
    public readonly code: ErrorCode,
    message: string,
    public readonly details: unknown = undefined,
    public readonly exitCode = 2,
  ) {
    super(message);
    this.name = "CodexDesignError";
  }
}

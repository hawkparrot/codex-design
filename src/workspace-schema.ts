import { readFileSync } from "node:fs";
import { Ajv2020 } from "ajv/dist/2020.js";
import type { AnySchemaObject, ErrorObject, ValidateFunction } from "ajv";
import { CodexDesignError } from "./errors.js";
import type {
  EditableWorkspace,
  ReadableGenerateRequest,
  NodeAdjustment,
  NormalizedRect,
  ReadableCommentTarget,
  VerificationIntent,
  StoredWorkspaceOperation,
  WorkspaceOperation,
  WorkspaceSnapshotState,
} from "./workspace-types.js";
import { CODEX_DESIGN_VERSION } from "./version.js";

function loadSchema(filename: string): AnySchemaObject {
  const schema = JSON.parse(
    readFileSync(new URL(`../schemas/${filename}`, import.meta.url), "utf8"),
  ) as AnySchemaObject;
  const comment = typeof schema.$comment === "string" ? schema.$comment : "";
  if (comment !== `codex-design-version:${CODEX_DESIGN_VERSION}`) {
    throw new CodexDesignError(
      "schema_invalid",
      `${filename} protocol version does not match ${CODEX_DESIGN_VERSION}`,
    );
  }
  return schema;
}

const ajv = new Ajv2020({ allErrors: true, strict: true });
const workspaceSchema = loadSchema("workspace.schema.json");
const workspaceOperationSchema = loadSchema("workspace-operation.schema.json");
const generateRequestSchema = loadSchema("generate-request.schema.json");
const verificationIntentSchema = loadSchema("verification-intent.schema.json");
ajv.addSchema(workspaceSchema);
const workspaceValidator = ajv.compile({
  $ref: "https://codex.design/schemas/workspace.schema.json#/$defs/currentWorkspace",
}) as ValidateFunction<EditableWorkspace>;
const workspaceOperationValidator = ajv.compile(
  workspaceOperationSchema,
) as ValidateFunction<WorkspaceOperation>;

function requiredDefinition(schema: AnySchemaObject, key: string): AnySchemaObject {
  const definition = schema.$defs?.[key];
  if (typeof definition !== "object" || definition === null || Array.isArray(definition)) {
    throw new CodexDesignError("schema_invalid", `workspace schema is missing $defs.${key}`);
  }
  return definition;
}

const adjustmentValidator = ajv.compile(
  requiredDefinition(workspaceSchema, "adjustment"),
) as ValidateFunction<NodeAdjustment>;
const generateRequestValidator = ajv.compile(
  generateRequestSchema,
) as ValidateFunction<ReadableGenerateRequest>;
const verificationIntentValidator = ajv.compile(
  verificationIntentSchema,
) as ValidateFunction<VerificationIntent>;

function formatErrors(errors: ErrorObject[] | null | undefined): string {
  return (errors ?? [])
    .map((error) => `${error.instancePath || "/"} ${error.message ?? "is invalid"}`)
    .join("; ");
}

function assertSchema<T>(validator: ValidateFunction<T>, input: unknown, label: string): T {
  if (!validator(input)) {
    throw new CodexDesignError(
      "schema_invalid",
      `${label} failed schema validation: ${formatErrors(validator.errors)}`,
      validator.errors,
    );
  }
  return input;
}

function assertUnique(values: string[], label: string): void {
  if (new Set(values).size !== values.length) {
    throw new CodexDesignError("schema_invalid", `Duplicate ${label} id`);
  }
}

function fitsNormalizedViewport(rect: NormalizedRect): boolean {
  return rect.x + rect.width <= 1 && rect.y + rect.height <= 1;
}

function targetFitsNormalizedBounds(target: ReadableCommentTarget): boolean {
  if ("kind" in target) {
    if (target.kind === "direction") return true;
    return fitsNormalizedViewport(target.kind === "node" ? target.bbox : target.documentRect);
  }
  return fitsNormalizedViewport(target.bbox);
}

export function validateNodeAdjustment(input: unknown): NodeAdjustment {
  return assertSchema(adjustmentValidator, input, "node adjustment");
}

function assertUniqueAdjustmentProperties(adjustments: NodeAdjustment[], label: string): void {
  const properties = adjustments.map(({ property }) => property);
  if (new Set(properties).size !== properties.length) {
    throw new CodexDesignError("schema_invalid", `Duplicate adjustment property in ${label}`);
  }
}

export function validateWorkspaceOperation(input: unknown): WorkspaceOperation {
  const operation = assertSchema(workspaceOperationValidator, input, "workspace operation");
  if (operation.op === "adjustNode") {
    assertUniqueAdjustmentProperties(operation.value, operation.id);
  }
  if (operation.op === "addComment") {
    assertUniqueAdjustmentProperties(operation.value.proposedAdjustments, operation.id);
    if (!targetFitsNormalizedBounds(operation.value.target)) {
      throw new CodexDesignError("schema_invalid", "Comment target exceeds the normalized viewport bounds");
    }
  }
  return operation;
}

export function validateStoredWorkspaceOperation(input: unknown): StoredWorkspaceOperation {
  try {
    return validateWorkspaceOperation(input);
  } catch (error) {
    if (
      isRecord(input)
      && input.op === "setDirectionStatus"
      && input.value === "approved"
    ) {
      validateWorkspaceOperation({ ...input, value: "selected" });
      return input as unknown as StoredWorkspaceOperation;
    }
    if (
      !isRecord(input)
      || input.op !== "resolveComment"
      || Object.hasOwn(input, "value")
    ) {
      throw error;
    }
    validateWorkspaceOperation({
      ...input,
      value: { resolution: "Legacy resolution evidence" },
    });
    return input as unknown as StoredWorkspaceOperation;
  }
}

function isRecord(input: unknown): input is Record<string, unknown> {
  return typeof input === "object" && input !== null && !Array.isArray(input);
}

export function validateWorkspaceSnapshot(input: unknown): WorkspaceSnapshotState {
  if (!isRecord(input)) {
    throw new CodexDesignError("schema_invalid", "Workspace snapshot must be an object");
  }
  const required = [
    "createdAt",
    "direction",
    "directionId",
    "directionRevision",
    "id",
    "label",
    "project",
    "projectRevision",
    "schema",
    "schemaVersion",
    "selectedDirectionId",
  ];
  const allowed = new Set([...required, "approvedDirectionId"]);
  const actual = Object.keys(input);
  if (
    required.some((key) => !Object.hasOwn(input, key))
    || actual.some((key) => !allowed.has(key))
    || input.schema !== "codex-design.workspace-snapshot"
    || input.schemaVersion !== CODEX_DESIGN_VERSION
    || typeof input.id !== "string"
    || !/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(input.id)
    || typeof input.project !== "string"
    || input.project.length === 0
    || typeof input.label !== "string"
    || input.label.length === 0
    || input.label.length > 200
    || !Number.isInteger(input.projectRevision)
    || (input.projectRevision as number) < 0
    || !Number.isInteger(input.directionRevision)
    || (input.directionRevision as number) < 0
    || typeof input.directionId !== "string"
    || typeof input.selectedDirectionId !== "string"
    || typeof input.createdAt !== "string"
    || !Number.isFinite(Date.parse(input.createdAt))
    || (input.approvedDirectionId !== undefined && typeof input.approvedDirectionId !== "string")
  ) {
    throw new CodexDesignError("schema_invalid", "Workspace snapshot fields are invalid");
  }
  const snapshot = input as unknown as WorkspaceSnapshotState;
  if (
    snapshot.direction.id !== snapshot.directionId
    || snapshot.direction.revision !== snapshot.directionRevision
    || snapshot.selectedDirectionId !== snapshot.directionId
    || (snapshot.approvedDirectionId !== undefined
      && snapshot.approvedDirectionId !== snapshot.directionId)
  ) {
    throw new CodexDesignError("schema_invalid", "Workspace snapshot direction identity is invalid");
  }
  const normalized = structuredClone(snapshot) as WorkspaceSnapshotState;
  delete normalized.approvedDirectionId;
  if ((normalized.direction.status as string) === "approved") {
    normalized.direction.status = "selected";
  }
  validateCurrentWorkspace({
    workspaceVersion: 2,
    selectedDirectionId: normalized.selectedDirectionId,
    directions: [normalized.direction],
    comments: [],
    snapshots: [],
    generation: { status: "idle" },
  });
  return normalized;
}

export function validateCurrentWorkspace(input: unknown): EditableWorkspace {
  if (isRecord(input)) {
    if (Object.hasOwn(input, "approvedDirectionId")) {
      throw new CodexDesignError("schema_invalid", "Current workspace cannot write approvedDirectionId");
    }
    if (
      Array.isArray(input.directions)
      && input.directions.some((direction) => isRecord(direction) && direction.status === "approved")
    ) {
      throw new CodexDesignError("schema_invalid", "Current workspace cannot write approved direction status");
    }
  }
  const workspace = assertSchema(workspaceValidator, input, "editable workspace");
  assertUnique(workspace.directions.map(({ id }) => id), "direction");
  assertUnique(workspace.comments.map(({ id }) => id), "comment");
  assertUnique(workspace.snapshots.map(({ id }) => id), "snapshot");

  const directions = new Map(workspace.directions.map((direction) => [direction.id, direction]));
  const selected = directions.get(workspace.selectedDirectionId);
  if (!selected || selected.status !== "selected") {
    throw new CodexDesignError("schema_invalid", "Selected direction does not exist or has the wrong status");
  }

  for (const direction of workspace.directions) {
    const sourcePrefix = `directions/${direction.id}/source/`;
    if (
      !direction.sourcePath.startsWith(sourcePrefix)
      || direction.artifactPath !== `directions/${direction.id}/canvas.html`
    ) {
      throw new CodexDesignError("schema_invalid", `Direction paths do not match ${direction.id}`);
    }
    for (const [nodeId, adjustments] of Object.entries(direction.adjustments)) {
      assertUniqueAdjustmentProperties(adjustments, `${direction.id}:${nodeId}`);
    }
  }
  for (const comment of workspace.comments) {
    if (!directions.has(comment.directionId)) {
      throw new CodexDesignError("schema_invalid", `Comment direction does not exist: ${comment.directionId}`);
    }
    if (!targetFitsNormalizedBounds(comment.target)) {
      throw new CodexDesignError("schema_invalid", "Comment target exceeds the normalized viewport bounds");
    }
    if (!Number.isFinite(Date.parse(comment.createdAt))) {
      throw new CodexDesignError("schema_invalid", `Comment createdAt is invalid: ${comment.id}`);
    }
    if (
      comment.resolution !== undefined
      && (comment.resolution.trim().length === 0 || comment.resolution.trim().length > 500)
    ) {
      throw new CodexDesignError("schema_invalid", `Comment resolution is invalid: ${comment.id}`);
    }
    if (comment.claim !== undefined) {
      const claimedAt = Date.parse(comment.claim.claimedAt);
      const expiresAt = Date.parse(comment.claim.expiresAt);
      if (!Number.isFinite(claimedAt) || !Number.isFinite(expiresAt) || expiresAt <= claimedAt) {
        throw new CodexDesignError(
          "schema_invalid",
          `Comment claim expiresAt must be later than claimedAt: ${comment.id}`,
        );
      }
    }
  }
  for (const snapshot of workspace.snapshots) {
    if (!directions.has(snapshot.directionId)) {
      throw new CodexDesignError("schema_invalid", `Snapshot direction does not exist: ${snapshot.directionId}`);
    }
    if (snapshot.statePath !== `snapshots/${snapshot.id}.json`) {
      throw new CodexDesignError("schema_invalid", `Snapshot path does not match ${snapshot.id}`);
    }
  }
  return workspace;
}

export const validateWorkspace = validateCurrentWorkspace;

export function validateGenerateRequest(input: unknown): ReadableGenerateRequest {
  const request = assertSchema(generateRequestValidator, input, "generate request");
  if (request.target.baselineHash !== request.target.currentHash) {
    throw new CodexDesignError("target_drift", "Target drift prevents generation request");
  }
  if (request.snapshot !== undefined && request.snapshot.path !== `snapshots/${request.snapshot.id}.json`) {
    throw new CodexDesignError("schema_invalid", "Generate request snapshot path does not match id");
  }
  return request;
}

export function validateVerificationIntent(input: unknown): VerificationIntent {
  const intent = assertSchema(verificationIntentValidator, input, "verification intent");
  if (!Number.isFinite(Date.parse(intent.createdAt))) {
    throw new CodexDesignError("schema_invalid", "Verification intent createdAt is invalid");
  }
  return intent;
}

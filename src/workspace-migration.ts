import { CodexDesignError } from "./errors.js";
import { validateCurrentWorkspace } from "./workspace-schema.js";
import {
  CURRENT_WORKSPACE_VERSION,
  type EditableWorkspace,
  type ReadableCommentTarget,
} from "./workspace-types.js";

const LEGACY_RESOLUTION =
  "Migrated legacy resolution; exact resolving revision unavailable.";

interface ReadMetadata {
  projectRevision: number;
}

const readMetadata = new WeakMap<EditableWorkspace, ReadMetadata>();

function isRecord(input: unknown): input is Record<string, unknown> {
  return typeof input === "object" && input !== null && !Array.isArray(input);
}

function invalidWorkspace(message: string): CodexDesignError {
  return new CodexDesignError("schema_invalid", message);
}

function validateApprovalCompatibility(candidate: Record<string, unknown>): boolean {
  const directions = Array.isArray(candidate.directions) ? candidate.directions : [];
  const approvedDirections = directions.filter((direction) => (
    isRecord(direction) && direction.status === "approved"
  ));
  const hasApprovalId = Object.hasOwn(candidate, "approvedDirectionId");
  if (!hasApprovalId && approvedDirections.length === 0) return false;
  if (hasApprovalId) {
    if (typeof candidate.approvedDirectionId !== "string") {
      throw invalidWorkspace("Approval compatibility approvedDirectionId must be an id");
    }
    const approvedId = candidate.approvedDirectionId;
    const approvedIdDirection = directions.find((direction) => (
      isRecord(direction) && direction.id === approvedId
    ));
    if (approvedIdDirection === undefined) {
      throw invalidWorkspace("Approval compatibility id does not reference a direction");
    }
    if (approvedId !== candidate.selectedDirectionId) {
      throw invalidWorkspace("Approval compatibility id must match selectedDirectionId");
    }
  }
  if (approvedDirections.length !== 1) {
    throw invalidWorkspace("Approval compatibility requires exactly one approved direction");
  }
  if (approvedDirections[0]?.id !== candidate.selectedDirectionId) {
    throw invalidWorkspace("Approved direction must be the selected direction");
  }
  return true;
}

export interface NormalizedWorkspaceRead {
  workspace: EditableWorkspace;
  legacy: boolean;
}

export function normalizeWorkspaceForRead(
  input: unknown,
  projectRevision: number,
): NormalizedWorkspaceRead {
  if (!Number.isInteger(projectRevision) || projectRevision < 0) {
    throw invalidWorkspace("Project revision for workspace normalization is invalid");
  }
  if (!isRecord(input)) {
    throw invalidWorkspace("Editable workspace must be an object");
  }
  if (
    input.workspaceVersion !== undefined
    && input.workspaceVersion !== CURRENT_WORKSPACE_VERSION
  ) {
    throw invalidWorkspace(`Unsupported workspace version: ${String(input.workspaceVersion)}`);
  }

  const legacyFeedback = input.workspaceVersion === undefined;
  const candidate = structuredClone(input) as Record<string, unknown>;
  candidate.workspaceVersion = CURRENT_WORKSPACE_VERSION;
  if (legacyFeedback) {
    if (!Array.isArray(candidate.comments)) {
      throw invalidWorkspace("Legacy workspace comments must be an array");
    }
    candidate.comments = candidate.comments.map((value) => {
      if (!isRecord(value)) {
        throw invalidWorkspace("Legacy workspace comment must be an object");
      }
      if (value.status === "open") {
        return { ...value, status: "pending" };
      }
      if (value.status === "resolved") {
        return {
          ...value,
          status: "resolved",
          resolvedRevision: projectRevision,
          resolution: LEGACY_RESOLUTION,
        };
      }
      throw invalidWorkspace(`Unsupported legacy feedback status: ${String(value.status)}`);
    });
  }

  const approvalCompatible = validateApprovalCompatibility(candidate);
  delete candidate.approvedDirectionId;
  if (Array.isArray(candidate.directions)) {
    candidate.directions = candidate.directions.map((direction) => (
      isRecord(direction) && direction.status === "approved"
        ? { ...direction, status: direction.id === candidate.selectedDirectionId ? "selected" : "draft" }
        : direction
    ));
  }

  const workspace = validateCurrentWorkspace(candidate);
  readMetadata.set(workspace, { projectRevision });
  return { workspace, legacy: legacyFeedback || approvalCompatible };
}

export function migrateWorkspaceForMutation(
  workspace: EditableWorkspace,
  baseRevision: number,
): EditableWorkspace {
  const metadata = readMetadata.get(workspace);
  if (metadata === undefined) {
    throw invalidWorkspace("Workspace mutation migration requires a normalized read workspace");
  }
  if (baseRevision !== metadata.projectRevision) {
    throw new CodexDesignError(
      "revision_conflict",
      `Expected revision ${baseRevision}; current revision is ${metadata.projectRevision}`,
    );
  }
  const candidate = structuredClone(workspace);
  candidate.comments = candidate.comments.map((comment) => ({
    ...comment,
    target: canonicalizeCommentTarget(comment.target),
  }));
  return validateCurrentWorkspace(candidate);
}

function canonicalizeCommentTarget(target: ReadableCommentTarget): ReadableCommentTarget {
  if ("kind" in target) return target;
  if (target.nodeId !== undefined) {
    return {
      kind: "node",
      nodeId: target.nodeId,
      bbox: target.bbox,
      viewport: target.viewport,
    };
  }
  return {
    kind: "region",
    documentRect: target.bbox,
    viewport: target.viewport,
  };
}

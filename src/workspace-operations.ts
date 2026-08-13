import { randomUUID } from "node:crypto";
import { mkdir, readFile, rm } from "node:fs/promises";
import path from "node:path";
import { CodexDesignError } from "./errors.js";
import {
  canonicalHash,
  readJson,
  removeFileIfPresent,
  sha256,
  writeJsonAtomic,
} from "./fs.js";
import {
  acquireProjectOperationLock,
  assertProjectReady,
  clonePublicationObject,
  compareAndSwapPublicationPointer,
  getProjectPaths,
  resolveProjectPublication,
  validatePublicationObject,
  writePublicationManifest,
} from "./project.js";
import { validateDesign } from "./schema.js";
import type { AppliedOperationRecord, DesignCxd } from "./types.js";
import { CODEX_DESIGN_VERSION } from "./version.js";
import { materializeWebProject, validateWebSourceHtml } from "./web-renderer.js";
import { migrateWorkspaceForMutation } from "./workspace-migration.js";
import {
  validateWorkspace,
  validateWorkspaceOperation,
  validateStoredWorkspaceOperation,
  validateWorkspaceSnapshot,
} from "./workspace-schema.js";
import type {
  CommentAnchor,
  ReadableCommentTarget,
  DirectionDefinition,
  FeedbackStatus,
  OperationActor,
  SnapshotRecord,
  StoredWorkspaceOperation,
  WorkspaceOperation,
  WorkspaceOperationEvidence,
  WorkspaceSnapshotState,
} from "./workspace-types.js";

type WebDesign = Extract<DesignCxd, { surface: "web/app" }>;

export interface WorkspaceOperationResult {
  applied: boolean;
  idempotent: boolean;
  revision: number;
  directionRevision: number;
  diffPath: string;
  artifactHash: string;
  evidence?: WorkspaceOperationEvidence;
  snapshotId?: string;
  snapshotPath?: string;
}

export interface ApplyWorkspaceOperationOptions {
  actor: OperationActor;
  now?: () => Date;
  activeWatcherIds?: (now: Date) => Promise<ReadonlySet<string>>;
}

interface StoredSnapshotEvidence {
  id: string;
  path: string;
  hash: string;
}

export interface WorkspaceDiffRecord {
  operation: StoredWorkspaceOperation;
  payloadHash: string;
  fromRevision: number;
  toRevision: number;
  directionRevision: number;
  before: unknown;
  after: unknown;
  artifactHash: string;
  evidence?: WorkspaceOperationEvidence;
  snapshot?: StoredSnapshotEvidence;
}

export interface ValidatedWorkspaceOperationRetry {
  record: AppliedOperationRecord;
  diff: WorkspaceDiffRecord;
  diffPath: string;
}

interface AppliedWorkspaceEvidence {
  operation: StoredWorkspaceOperation;
  resultRevision: number;
}

const OPERATION_ACTORS = new Set<OperationActor>(["user", "codex", "system"]);

export function effectiveFeedbackStatus(
  comment: CommentAnchor,
  now: Date,
  activeWatcherIds: ReadonlySet<string>,
): FeedbackStatus {
  if (comment.status !== "processing" || comment.claim === undefined) return comment.status;
  return Date.parse(comment.claim.expiresAt) <= now.getTime()
    || !activeWatcherIds.has(comment.claim.id)
    ? "pending"
    : "processing";
}

function assertOperationActor(
  options: ApplyWorkspaceOperationOptions | undefined,
): asserts options is ApplyWorkspaceOperationOptions {
  if (options === undefined || !OPERATION_ACTORS.has(options.actor)) {
    throw new CodexDesignError("schema_invalid", "Workspace operation actor is invalid");
  }
}

function operationDate(options: ApplyWorkspaceOperationOptions): Date {
  const now = options.now?.() ?? new Date();
  if (!(now instanceof Date) || !Number.isFinite(now.getTime())) {
    throw new CodexDesignError("schema_invalid", "Workspace operation time is invalid");
  }
  return now;
}

function findComment(design: WebDesign, id: string): CommentAnchor {
  const comment = design.workspace.comments.find((candidate) => candidate.id === id);
  if (!comment) throw new CodexDesignError("unknown_target", `Unknown comment: ${id}`);
  return comment;
}

function commentTargetNodeId(target: ReadableCommentTarget): string | undefined {
  if ("kind" in target) return target.kind === "node" ? target.nodeId : undefined;
  return target.nodeId;
}

function isFeedbackOperation(operation: StoredWorkspaceOperation): boolean {
  return operation.op === "claimComment"
    || operation.op === "releaseComment"
    || operation.op === "requestCommentInput"
    || operation.op === "reopenComment"
    || operation.op === "resolveComment";
}

function findDirection(design: WebDesign, id: string): DirectionDefinition {
  const direction = design.workspace.directions.find((candidate) => candidate.id === id);
  if (!direction) throw new CodexDesignError("unknown_target", `Unknown direction: ${id}`);
  return direction;
}

function findSnapshot(design: WebDesign, id: string): SnapshotRecord {
  const snapshot = design.workspace.snapshots.find((candidate) => candidate.id === id);
  if (!snapshot) throw new CodexDesignError("unknown_target", `Unknown snapshot: ${id}`);
  return snapshot;
}

function operationDirectionId(design: WebDesign, operation: WorkspaceOperation): string {
  if (operation.op === "addDirection") return operation.target;
  if (operation.op === "adjustNode") return operation.directionId;
  if (operation.op === "addComment") return operation.value.directionId;
  if (isFeedbackOperation(operation)) return findComment(design, operation.target).directionId;
  if (operation.op === "rollbackSnapshot") return findSnapshot(design, operation.target).directionId;
  return operation.target;
}

function operationTargetSnapshot(design: WebDesign, operation: WorkspaceOperation): unknown {
  if (operation.op === "addDirection") return null;
  if (operation.op === "addComment" || isFeedbackOperation(operation)) {
    return structuredClone(
      design.workspace.comments.find(({ id }) => id === operation.target) ?? null,
    );
  }
  if (operation.op === "createSnapshot") {
    return {
      direction: structuredClone(findDirection(design, operation.target)),
      snapshots: design.workspace.snapshots.map(({ id }) => id),
    };
  }
  if (operation.op === "rollbackSnapshot") {
    const snapshot = findSnapshot(design, operation.target);
    return {
      snapshot: structuredClone(snapshot),
      direction: structuredClone(findDirection(design, snapshot.directionId)),
      selectedDirectionId: design.workspace.selectedDirectionId,
    };
  }
  const directionId = operation.op === "adjustNode" ? operation.directionId : operation.target;
  return {
    direction: structuredClone(findDirection(design, directionId)),
    selectedDirectionId: design.workspace.selectedDirectionId,
  };
}

function immutableDiffRelativePath(operationId: string, revision: number): string {
  return path.posix.join(
    "operations",
    `r${String(revision).padStart(4, "0")}-${operationId}.json`,
  );
}

function immutableDiffPath(
  projectRoot: string,
  operation: StoredWorkspaceOperation,
  record: AppliedOperationRecord,
): string {
  const expected = immutableDiffRelativePath(operation.id, record.resultRevision);
  if (record.diffPath !== expected) {
    throw new CodexDesignError(
      "schema_invalid",
      `Immutable workspace diff has an unsafe or unexpected path: ${record.diffPath}`,
    );
  }
  return path.join(projectRoot, ...expected.split("/"));
}

function parseOperationEvidence(input: unknown): WorkspaceOperationEvidence | undefined {
  if (input === undefined) return undefined;
  if (typeof input !== "object" || input === null || Array.isArray(input)) {
    throw new CodexDesignError("schema_invalid", "Workspace diff actor evidence is invalid");
  }
  const value = input as Record<string, unknown>;
  if (
    JSON.stringify(Object.keys(value).sort())
      !== JSON.stringify(["actor", "createdAt", "resultRevision"])
    || typeof value.actor !== "string"
    || !OPERATION_ACTORS.has(value.actor as OperationActor)
    || typeof value.createdAt !== "string"
    || !Number.isFinite(Date.parse(value.createdAt))
    || !Number.isInteger(value.resultRevision)
    || (value.resultRevision as number) < 0
  ) {
    throw new CodexDesignError("schema_invalid", "Workspace diff actor evidence is invalid");
  }
  return value as unknown as WorkspaceOperationEvidence;
}

function parseStoredSnapshotEvidence(input: unknown): StoredSnapshotEvidence | undefined {
  if (input === undefined) return undefined;
  if (typeof input !== "object" || input === null || Array.isArray(input)) {
    throw new CodexDesignError("schema_invalid", "Workspace diff snapshot evidence is invalid");
  }
  const value = input as Record<string, unknown>;
  if (
    JSON.stringify(Object.keys(value).sort()) !== JSON.stringify(["hash", "id", "path"])
    || typeof value.id !== "string"
    || typeof value.path !== "string"
    || value.path !== `snapshots/${value.id}.json`
    || typeof value.hash !== "string"
    || !/^[a-f0-9]{64}$/.test(value.hash)
  ) {
    throw new CodexDesignError("schema_invalid", "Workspace diff snapshot evidence is invalid");
  }
  return value as unknown as StoredSnapshotEvidence;
}

async function readValidatedSnapshot(
  projectRoot: string,
  design: WebDesign,
  snapshot: SnapshotRecord,
): Promise<WorkspaceSnapshotState> {
  const snapshotPath = path.join(projectRoot, ...snapshot.statePath.split("/"));
  let bytes: Buffer;
  let parsed: unknown;
  try {
    bytes = await readFile(snapshotPath);
    parsed = JSON.parse(bytes.toString("utf8"));
  } catch {
    throw new CodexDesignError("schema_invalid", `Missing or unreadable snapshot: ${snapshot.id}`);
  }
  if (sha256(bytes) !== snapshot.stateHash) {
    throw new CodexDesignError("schema_invalid", `Snapshot hash mismatch: ${snapshot.id}`);
  }
  const state = validateWorkspaceSnapshot(parsed);
  const direction = findDirection(design, snapshot.directionId);
  if (
    state.id !== snapshot.id
    || state.project !== design.meta.project
    || state.projectRevision !== snapshot.projectRevision
    || state.directionRevision !== snapshot.directionRevision
    || state.directionId !== snapshot.directionId
    || state.direction.sourceHash !== snapshot.sourceHash
    || state.direction.artifactHash !== snapshot.artifactHash
    || direction.sourceHash !== state.direction.sourceHash
  ) {
    throw new CodexDesignError("schema_invalid", `Snapshot record does not match state: ${snapshot.id}`);
  }
  return state;
}

async function validateDiffRecord(
  projectRoot: string,
  diffPath: string,
  operation: StoredWorkspaceOperation,
  payloadHash: string,
  record: AppliedOperationRecord,
): Promise<WorkspaceDiffRecord> {
  let parsed: unknown;
  try {
    parsed = await readJson(diffPath);
  } catch {
    throw new CodexDesignError("schema_invalid", `Missing workspace diff record: ${diffPath}`);
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new CodexDesignError("schema_invalid", `Invalid workspace diff record: ${diffPath}`);
  }
  const value = parsed as Record<string, unknown>;
  const expectedKeys = [
    "after",
    "artifactHash",
    "before",
    "directionRevision",
    ...(value.evidence === undefined ? [] : ["evidence"]),
    "fromRevision",
    "operation",
    "payloadHash",
    ...(value.snapshot === undefined ? [] : ["snapshot"]),
    "toRevision",
  ].sort();
  let storedOperation: StoredWorkspaceOperation;
  try {
    storedOperation = validateStoredWorkspaceOperation(value.operation);
  } catch {
    throw new CodexDesignError("schema_invalid", `Workspace diff operation is invalid: ${diffPath}`);
  }
  const snapshot = parseStoredSnapshotEvidence(value.snapshot);
  const evidence = parseOperationEvidence(value.evidence);
  if (
    JSON.stringify(Object.keys(value).sort()) !== JSON.stringify(expectedKeys)
    || value.payloadHash !== payloadHash
    || canonicalHash(storedOperation) !== payloadHash
    || canonicalHash(storedOperation) !== canonicalHash(operation)
    || value.fromRevision !== record.resultRevision - 1
    || value.toRevision !== record.resultRevision
    || value.artifactHash !== record.artifactHash
    || (evidence !== undefined && evidence.resultRevision !== record.resultRevision)
    || typeof value.directionRevision !== "number"
    || canonicalHash(value) !== record.diffHash
    || !Object.hasOwn(value, "before")
    || !Object.hasOwn(value, "after")
  ) {
    throw new CodexDesignError("schema_invalid", `Workspace diff evidence mismatch: ${diffPath}`);
  }
  if (snapshot) {
    const bytes = await readFile(path.join(projectRoot, ...snapshot.path.split("/"))).catch(() => undefined);
    if (!bytes || sha256(bytes) !== snapshot.hash) {
      throw new CodexDesignError("schema_invalid", `Workspace diff snapshot is missing or corrupt: ${snapshot.id}`);
    }
  }
  return value as unknown as WorkspaceDiffRecord;
}

export async function readValidatedWorkspaceOperationRetry(
  projectRoot: string,
  design: WebDesign,
  operation: StoredWorkspaceOperation,
  payloadHash: string,
): Promise<ValidatedWorkspaceOperationRetry | undefined> {
  const existing = design.meta.appliedOperations[operation.id];
  if (!existing) return undefined;
  if (existing.payloadHash !== payloadHash) {
    throw new CodexDesignError("op_id_conflict", `Operation id already used: ${operation.id}`);
  }
  const diffPath = immutableDiffPath(projectRoot, operation, existing);
  const diff = await validateDiffRecord(
    projectRoot,
    diffPath,
    operation,
    payloadHash,
    existing,
  );
  return { record: existing, diff, diffPath };
}

async function readAppliedWorkspaceEvidence(
  projectRoot: string,
  design: WebDesign,
  operationId: string,
): Promise<AppliedWorkspaceEvidence> {
  const record = design.meta.appliedOperations[operationId];
  if (!record) {
    throw new CodexDesignError(
      "schema_invalid",
      `Unknown comment resolution operation: ${operationId}`,
    );
  }
  const expectedPath = immutableDiffRelativePath(operationId, record.resultRevision);
  if (record.diffPath !== expectedPath) {
    throw new CodexDesignError(
      "schema_invalid",
      `Comment resolution operation has invalid evidence path: ${operationId}`,
    );
  }
  const diffPath = path.join(projectRoot, ...expectedPath.split("/"));
  let input: unknown;
  try {
    input = await readJson(diffPath);
  } catch {
    throw new CodexDesignError(
      "schema_invalid",
      `Comment resolution operation evidence is unreadable: ${operationId}`,
    );
  }
  if (typeof input !== "object" || input === null || Array.isArray(input)) {
    throw new CodexDesignError(
      "schema_invalid",
      `Comment resolution operation evidence is invalid: ${operationId}`,
    );
  }
  let storedOperation: StoredWorkspaceOperation;
  try {
    storedOperation = validateStoredWorkspaceOperation(
      (input as Record<string, unknown>).operation,
    );
  } catch {
    throw new CodexDesignError(
      "schema_invalid",
      `Comment resolution operation is invalid: ${operationId}`,
    );
  }
  if (storedOperation.id !== operationId) {
    throw new CodexDesignError(
      "schema_invalid",
      `Comment resolution operation id mismatch: ${operationId}`,
    );
  }
  await validateDiffRecord(
    projectRoot,
    diffPath,
    storedOperation,
    record.payloadHash,
    record,
  );
  return { operation: storedOperation, resultRevision: record.resultRevision };
}

async function validateCodexResolutionEvidence(
  projectRoot: string,
  design: WebDesign,
  operation: WorkspaceOperation,
  actor: OperationActor,
): Promise<void> {
  if (actor !== "codex" || operation.op !== "resolveComment") return;
  const operationIds = operation.value.operationIds ?? [];
  if (operationIds.length === 0) {
    throw new CodexDesignError(
      "schema_invalid",
      "Codex resolution requires adjustment operation evidence",
    );
  }
  const comment = findComment(design, operation.target);
  const commentNodeId = commentTargetNodeId(comment.target);
  let commentCreatedRevision: number | undefined;
  for (const id of Object.keys(design.meta.appliedOperations)) {
    const evidence = await readAppliedWorkspaceEvidence(projectRoot, design, id);
    if (
      evidence.operation.op === "addComment"
      && evidence.operation.target === comment.id
    ) {
      commentCreatedRevision = evidence.resultRevision;
      break;
    }
  }
  if (commentCreatedRevision === undefined) {
    throw new CodexDesignError(
      "schema_invalid",
      `Comment creation evidence is missing: ${comment.id}`,
    );
  }
  for (const id of operationIds) {
    const evidence = await readAppliedWorkspaceEvidence(projectRoot, design, id);
    const isMatchingRevision = evidence.operation.op === "reviseDirection"
      && evidence.operation.target === comment.directionId;
    const isMatchingNodeAdjustment = commentNodeId !== undefined
      && evidence.operation.op === "adjustNode"
      && evidence.operation.directionId === comment.directionId
      && evidence.operation.target === commentNodeId;
    if (!isMatchingRevision && !isMatchingNodeAdjustment) {
      if (
        commentNodeId !== undefined
        && evidence.operation.op === "adjustNode"
        && evidence.operation.directionId === comment.directionId
      ) {
        throw new CodexDesignError(
          "schema_invalid",
          `Comment resolution operation must target comment node: ${id}`,
        );
      }
      throw new CodexDesignError(
        "schema_invalid",
        `Comment resolution operation does not address the feedback target: ${id}`,
      );
    }
    if (evidence.resultRevision <= commentCreatedRevision) {
      throw new CodexDesignError(
        "schema_invalid",
        `Comment resolution operation must be after the comment: ${id}`,
      );
    }
    if (evidence.resultRevision > operation.baseRevision) {
      throw new CodexDesignError(
        "schema_invalid",
        `Comment resolution operation is newer than the resolution base: ${id}`,
      );
    }
  }
}

function selectDirection(design: WebDesign, direction: DirectionDefinition): void {
  for (const candidate of design.workspace.directions) {
    if (candidate.id === direction.id) continue;
    if (candidate.status === "selected") candidate.status = "draft";
  }
  direction.status = "selected";
  design.workspace.selectedDirectionId = direction.id;
}

async function assertDirectionNode(
  projectRoot: string,
  direction: DirectionDefinition,
  nodeId: string,
): Promise<void> {
  const sourcePath = path.join(projectRoot, ...direction.sourcePath.split("/"));
  const source = await readFile(sourcePath, "utf8");
  if (!validateWebSourceHtml(source).includes(nodeId)) {
    throw new CodexDesignError(
      "unknown_target",
      `Unknown node ${nodeId} in direction ${direction.id}`,
    );
  }
}

function trimmedFeedbackText(value: string, label: string): string {
  const trimmed = value.trim();
  if (trimmed.length < 1 || trimmed.length > 500) {
    throw new CodexDesignError("schema_invalid", `${label} must be 1 through 500 characters`);
  }
  return trimmed;
}

function requireCodexActor(actor: OperationActor, operation: string): void {
  if (actor === "user") {
    throw new CodexDesignError("schema_invalid", `${operation} requires a trusted Codex boundary`);
  }
}

function requireClaim(
  comment: CommentAnchor,
  claimId: string,
  now: Date,
  activeWatcherIds?: ReadonlySet<string>,
): void {
  if (
    comment.status !== "processing"
    || comment.claim === undefined
    || comment.claim.id !== claimId
    || Date.parse(comment.claim.expiresAt) <= now.getTime()
    || (activeWatcherIds !== undefined && !activeWatcherIds.has(claimId))
  ) {
    throw new CodexDesignError("revision_conflict", `Feedback claim does not match: ${comment.id}`);
  }
}

async function mutateWorkspace(
  stagingRoot: string,
  design: WebDesign,
  operation: WorkspaceOperation,
  now: Date,
  actor: OperationActor,
  resultRevision: number,
  activeWatcherIds?: ReadonlySet<string>,
): Promise<{ directionId: string; snapshotLabel?: string }> {
  const nowIso = now.toISOString();
  if (operation.op === "selectDirection") {
    const direction = findDirection(design, operation.target);
    if (direction.status === "frozen") {
      throw new CodexDesignError("schema_invalid", `Frozen direction cannot be selected: ${direction.id}`);
    }
    selectDirection(design, direction);
    return { directionId: direction.id };
  }
  if (operation.op === "setDirectionStatus") {
    const direction = findDirection(design, operation.target);
    if (operation.value === "selected") {
      if (direction.status === "frozen") {
        throw new CodexDesignError("schema_invalid", `Frozen direction cannot change status: ${direction.id}`);
      }
      selectDirection(design, direction);
      return { directionId: direction.id };
    }
    if (design.workspace.selectedDirectionId === direction.id) {
      throw new CodexDesignError("schema_invalid", "The selected direction cannot be draft or frozen");
    }
    direction.status = operation.value;
    return { directionId: direction.id };
  }
  if (operation.op === "addComment") {
    if (design.workspace.comments.some(({ id }) => id === operation.target)) {
      throw new CodexDesignError("op_id_conflict", `Comment id already exists: ${operation.target}`);
    }
    const direction = findDirection(design, operation.value.directionId);
    const nodeId = commentTargetNodeId(operation.value.target);
    if (nodeId !== undefined) {
      await assertDirectionNode(stagingRoot, direction, nodeId);
    }
    design.workspace.comments.push({
      id: operation.target,
      ...structuredClone(operation.value),
      status: "pending",
      createdAt: nowIso,
    });
    return { directionId: operation.value.directionId };
  }
  if (operation.op === "claimComment") {
    requireCodexActor(actor, operation.op);
    if (activeWatcherIds !== undefined && !activeWatcherIds.has(operation.value.claimId)) {
      throw new CodexDesignError(
        "revision_conflict",
        `Feedback claim watcher is not active: ${operation.value.claimId}`,
      );
    }
    const comment = findComment(design, operation.target);
    if (comment.status === "resolved" || comment.status === "needs-input") {
      throw new CodexDesignError("revision_conflict", `Feedback cannot be claimed: ${comment.id}`);
    }
    if (
      comment.status === "processing"
      && comment.claim !== undefined
      && Date.parse(comment.claim.expiresAt) > now.getTime()
      && (activeWatcherIds === undefined || activeWatcherIds.has(comment.claim.id))
      && comment.claim.id !== operation.value.claimId
    ) {
      throw new CodexDesignError("revision_conflict", `Feedback claim is already active: ${comment.id}`);
    }
    comment.status = "processing";
    comment.claim = {
      id: operation.value.claimId,
      claimedAt: nowIso,
      expiresAt: new Date(now.getTime() + operation.value.leaseMs).toISOString(),
    };
    delete comment.resolution;
    delete comment.resolvedRevision;
    return { directionId: comment.directionId };
  }
  if (operation.op === "releaseComment") {
    requireCodexActor(actor, operation.op);
    const comment = findComment(design, operation.target);
    requireClaim(comment, operation.value.claimId, now, activeWatcherIds);
    comment.status = "pending";
    delete comment.claim;
    return { directionId: comment.directionId };
  }
  if (operation.op === "requestCommentInput") {
    requireCodexActor(actor, operation.op);
    const comment = findComment(design, operation.target);
    requireClaim(comment, operation.value.claimId, now, activeWatcherIds);
    comment.status = "needs-input";
    comment.resolution = trimmedFeedbackText(operation.value.reason, "Feedback input reason");
    delete comment.claim;
    return { directionId: comment.directionId };
  }
  if (operation.op === "reopenComment") {
    const comment = findComment(design, operation.target);
    if (comment.status !== "needs-input") {
      throw new CodexDesignError("revision_conflict", `Only needs-input feedback can reopen: ${comment.id}`);
    }
    comment.status = "pending";
    delete comment.resolution;
    return { directionId: comment.directionId };
  }
  if (operation.op === "resolveComment") {
    const comment = findComment(design, operation.target);
    if (comment.status === "resolved") {
      throw new CodexDesignError("revision_conflict", `Feedback is already resolved: ${comment.id}`);
    }
    const activeClaim = comment.status === "processing"
      && comment.claim !== undefined
      && Date.parse(comment.claim.expiresAt) > now.getTime()
      && (activeWatcherIds === undefined || activeWatcherIds.has(comment.claim.id));
    if (activeClaim) {
      if (operation.value.claimId === undefined) {
        throw new CodexDesignError("revision_conflict", `Feedback claim is required: ${comment.id}`);
      }
      requireClaim(comment, operation.value.claimId, now, activeWatcherIds);
    } else {
      delete comment.claim;
      if (actor !== "user" && actor !== "system") {
        throw new CodexDesignError("revision_conflict", `Codex must claim feedback before resolving: ${comment.id}`);
      }
    }
    comment.status = "resolved";
    comment.resolution = trimmedFeedbackText(operation.value.resolution, "Feedback resolution");
    comment.resolvedRevision = resultRevision;
    delete comment.claim;
    return { directionId: comment.directionId };
  }
  if (operation.op === "adjustNode") {
    const direction = findDirection(design, operation.directionId);
    if (direction.id !== design.workspace.selectedDirectionId) {
      throw new CodexDesignError("schema_invalid", "Only the selected direction can be adjusted");
    }
    await assertDirectionNode(stagingRoot, direction, operation.target);
    const current = direction.adjustments[operation.target] ?? [];
    const merged = new Map(current.map((adjustment) => [adjustment.property, adjustment]));
    for (const adjustment of operation.value) merged.set(adjustment.property, structuredClone(adjustment));
    direction.adjustments[operation.target] = [...merged.values()]
      .sort((left, right) => left.property.localeCompare(right.property));
    direction.revision += 1;
    return { directionId: direction.id, snapshotLabel: `Saved ${operation.target}` };
  }
  if (operation.op === "createSnapshot") {
    const direction = findDirection(design, operation.target);
    if (direction.id !== design.workspace.selectedDirectionId) {
      throw new CodexDesignError("schema_invalid", "Only the selected direction can be snapshotted");
    }
    return { directionId: direction.id, snapshotLabel: operation.label };
  }
  if (operation.op === "rollbackSnapshot") {
    const snapshot = findSnapshot(design, operation.target);
    const state = await readValidatedSnapshot(stagingRoot, design, snapshot);
    const direction = findDirection(design, snapshot.directionId);
    const nextRevision = direction.revision + 1;
    direction.adjustments = structuredClone(state.direction.adjustments);
    direction.revision = nextRevision;
    selectDirection(design, direction);
    return { directionId: direction.id, snapshotLabel: `Rollback to ${snapshot.label}` };
  }
  throw new CodexDesignError(
    "verification_failed",
    "Generation requests require the Task 9 verification and drift gate",
  );
}

async function createSnapshot(
  projectRoot: string,
  design: WebDesign,
  direction: DirectionDefinition,
  operation: WorkspaceOperation,
  label: string,
  now: string,
): Promise<{ record: SnapshotRecord; evidence: StoredSnapshotEvidence }> {
  const id = `snapshot-r${String(design.meta.revision).padStart(4, "0")}-${operation.id}`;
  if (design.workspace.snapshots.some((snapshot) => snapshot.id === id)) {
    throw new CodexDesignError("op_id_conflict", `Snapshot id already exists: ${id}`);
  }
  const statePath = `snapshots/${id}.json`;
  const state: WorkspaceSnapshotState = {
    schema: "codex-design.workspace-snapshot",
    schemaVersion: CODEX_DESIGN_VERSION,
    id,
    project: design.meta.project,
    label,
    projectRevision: design.meta.revision,
    directionRevision: direction.revision,
    directionId: direction.id,
    selectedDirectionId: direction.id,
    direction: structuredClone(direction),
    createdAt: now,
  };
  validateWorkspaceSnapshot(state);
  const absolutePath = path.join(projectRoot, ...statePath.split("/"));
  await writeJsonAtomic(absolutePath, state);
  const stateHash = sha256(await readFile(absolutePath));
  const record: SnapshotRecord = {
    id,
    directionId: direction.id,
    label,
    projectRevision: design.meta.revision,
    directionRevision: direction.revision,
    sourceHash: direction.sourceHash,
    artifactHash: direction.artifactHash,
    statePath,
    stateHash,
    createdAt: now,
  };
  design.workspace.snapshots.push(record);
  return { record, evidence: { id, path: statePath, hash: stateHash } };
}

function logicalPath(projectDir: string, relative: string): string {
  return path.join(path.resolve(projectDir), ...relative.split("/"));
}

export async function applyWorkspaceOperation(
  projectDir: string,
  input: unknown,
  options: ApplyWorkspaceOperationOptions,
): Promise<WorkspaceOperationResult> {
  assertOperationActor(options);
  const storedOperation = validateStoredWorkspaceOperation(input);
  const payloadHash = canonicalHash(storedOperation);
  const owner = `applyWorkspaceOperation-${process.pid}-${randomUUID()}`;
  const lock = await acquireProjectOperationLock(projectDir, owner);
  let newObjectDir: string | undefined;
  try {
    const beforePaths = await assertProjectReady(projectDir);
    const publication = await resolveProjectPublication(projectDir);
    const current = validateDesign(await readJson(beforePaths.design));
    if (current.surface !== "web/app") {
      throw new CodexDesignError("unsupported_surface", `Workspace operation cannot target ${current.surface}`);
    }

    const retry = await readValidatedWorkspaceOperationRetry(
      beforePaths.root,
      current,
      storedOperation,
      payloadHash,
    );
    if (retry) {
      const { record: existing, diff, diffPath } = retry;
      return {
        applied: false,
        idempotent: true,
        revision: existing.resultRevision,
        directionRevision: diff.directionRevision,
        diffPath,
        artifactHash: existing.artifactHash,
        ...(diff.evidence === undefined ? {} : { evidence: diff.evidence }),
        ...(diff.snapshot
          ? {
              snapshotId: diff.snapshot.id,
              snapshotPath: logicalPath(projectDir, diff.snapshot.path),
            }
          : {}),
      };
    }
    const operation = validateWorkspaceOperation(input);
    if (operation.baseRevision !== current.meta.revision) {
      throw new CodexDesignError(
        "revision_conflict",
        `Expected revision ${operation.baseRevision}; current revision is ${current.meta.revision}`,
      );
    }
    if (operation.op === "addDirection") {
      throw new CodexDesignError(
        "schema_invalid",
        "addDirection requires the dedicated confined source importer",
      );
    }
    const nowDate = operationDate(options);
    const activeWatcherIds = await options.activeWatcherIds?.(nowDate);
    await validateCodexResolutionEvidence(
      beforePaths.root,
      current,
      operation,
      options.actor,
    );
    const migratedWorkspace = migrateWorkspaceForMutation(
      current.workspace,
      operation.baseRevision,
    );

    const clone = await clonePublicationObject(
      publication.objectDir,
      publication.controlDir,
      publication.project,
    );
    newObjectDir = clone.objectDir;
    const stagingPaths = getProjectPaths(clone.objectDir);
    const next = structuredClone(current);
    next.workspace = migratedWorkspace;
    const before = operationTargetSnapshot(current, operation);
    const now = nowDate.toISOString();
    const resultRevision = current.meta.revision + 1;
    const mutation = await mutateWorkspace(
      clone.objectDir,
      next,
      operation,
      nowDate,
      options.actor,
      resultRevision,
      activeWatcherIds,
    );
    const previousRequestPath = next.workspace.generation.status === "requested"
      ? next.workspace.generation.requestPath
      : undefined;
    next.workspace.generation = { status: "idle" };
    if (previousRequestPath !== undefined) {
      await removeFileIfPresent(path.join(stagingPaths.root, ...previousRequestPath.split("/")));
    }
    next.meta.revision = resultRevision;
    next.meta.updatedAt = now;
    next.verification.status = "not-run";
    validateWorkspace(next.workspace);

    await removeFileIfPresent(stagingPaths.designGate);
    await removeFileIfPresent(path.join(
      stagingPaths.verification,
      `intent-r${String(current.meta.revision).padStart(4, "0")}.json`,
    ));
    await rm(stagingPaths.screenshots, { recursive: true, force: true });
    await mkdir(stagingPaths.screenshots, { recursive: true });
    const materialized = await materializeWebProject(clone.objectDir, next);
    const rendered = materialized.design;
    const direction = findDirection(rendered, mutation.directionId);
    let snapshotEvidence: StoredSnapshotEvidence | undefined;
    if (mutation.snapshotLabel !== undefined) {
      snapshotEvidence = (await createSnapshot(
        clone.objectDir,
        rendered,
        direction,
        operation,
        mutation.snapshotLabel,
        now,
      )).evidence;
    }
    const after = operationTargetSnapshot(rendered, operation);
    const relativeDiffPath = immutableDiffRelativePath(operation.id, rendered.meta.revision);
    const diff: WorkspaceDiffRecord = {
      operation,
      payloadHash,
      fromRevision: current.meta.revision,
      toRevision: rendered.meta.revision,
      directionRevision: direction.revision,
      before,
      after,
      artifactHash: materialized.artifactHash,
      evidence: {
        actor: options.actor,
        createdAt: now,
        resultRevision: rendered.meta.revision,
      },
      ...(snapshotEvidence ? { snapshot: snapshotEvidence } : {}),
    };
    rendered.meta.appliedOperations[operation.id] = {
      payloadHash,
      resultRevision: rendered.meta.revision,
      diffPath: relativeDiffPath,
      artifactHash: materialized.artifactHash,
      diffHash: canonicalHash(diff),
    };
    validateDesign(rendered);
    await writeJsonAtomic(stagingPaths.design, rendered);
    const stagingDiffPath = path.join(clone.objectDir, ...relativeDiffPath.split("/"));
    await writeJsonAtomic(stagingDiffPath, diff);
    await validateDiffRecord(
      clone.objectDir,
      stagingDiffPath,
      operation,
      payloadHash,
      rendered.meta.appliedOperations[operation.id]!,
    );
    await writePublicationManifest(clone.objectDir, publication.project, clone.publicationId);
    await validatePublicationObject(clone.objectDir, publication.project);
    await compareAndSwapPublicationPointer(projectDir, publication.target, clone.objectDir, lock);

    return {
      applied: true,
      idempotent: false,
      revision: rendered.meta.revision,
      directionRevision: direction.revision,
      diffPath: logicalPath(projectDir, relativeDiffPath),
      artifactHash: materialized.artifactHash,
      evidence: diff.evidence!,
      ...(snapshotEvidence
        ? {
            snapshotId: snapshotEvidence.id,
            snapshotPath: logicalPath(projectDir, snapshotEvidence.path),
          }
        : {}),
    };
  } catch (error) {
    if (newObjectDir) await rm(newObjectDir, { recursive: true, force: true }).catch(() => undefined);
    throw error;
  } finally {
    await lock.release().catch(() => undefined);
  }
}

function operationSlug(value: string): string {
  const slug = value.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 48);
  return slug || "snapshot";
}

async function currentWebDesign(projectDir: string): Promise<WebDesign> {
  const paths = await assertProjectReady(projectDir);
  const design = validateDesign(await readJson(paths.design));
  if (design.surface !== "web/app") {
    throw new CodexDesignError("unsupported_surface", `Workspace operation cannot target ${design.surface}`);
  }
  return design;
}

export async function createWorkspaceSnapshot(
  projectDir: string,
  label: string,
): Promise<WorkspaceOperationResult> {
  const design = await currentWebDesign(projectDir);
  const nextRevision = design.meta.revision + 1;
  return applyWorkspaceOperation(projectDir, {
    id: `manual-snapshot-r${String(nextRevision).padStart(4, "0")}-${operationSlug(label)}`,
    op: "createSnapshot",
    target: design.workspace.selectedDirectionId,
    label,
    expectedChange: `Create immutable snapshot: ${label}`,
    verification: { regions: ["full-stage"], viewports: ["desktop", "mobile"] },
    baseRevision: design.meta.revision,
  }, { actor: "system" });
}

export async function rollbackWorkspaceSnapshot(
  projectDir: string,
  snapshotId: string,
): Promise<WorkspaceOperationResult> {
  const design = await currentWebDesign(projectDir);
  findSnapshot(design, snapshotId);
  const nextRevision = design.meta.revision + 1;
  return applyWorkspaceOperation(projectDir, {
    id: `rollback-r${String(nextRevision).padStart(4, "0")}-${snapshotId}`,
    op: "rollbackSnapshot",
    target: snapshotId,
    expectedChange: `Restore visual state from ${snapshotId} as a new revision`,
    verification: { regions: ["full-stage"], viewports: ["desktop", "mobile"] },
    baseRevision: design.meta.revision,
  }, { actor: "system" });
}

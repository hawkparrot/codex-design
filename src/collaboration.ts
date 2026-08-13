import { randomUUID } from "node:crypto";
import { lstat, readFile, realpath, rm } from "node:fs/promises";
import path from "node:path";
import { CodexDesignError } from "./errors.js";
import { canonicalHash, readJson, sha256, writeJsonAtomic } from "./fs.js";
import {
  acquireProjectOperationLock,
  assertProjectReady,
  clonePublicationObject,
  compareAndSwapPublicationPointer,
  getProjectPaths,
  readVerificationIntentRecord,
  resolveProjectPublication,
  validatePublicationObject,
  verificationIntentRelativePath,
  writePublicationManifest,
} from "./project.js";
import { validateDesign, validateVerificationReport } from "./schema.js";
import { isDesignGateCurrent } from "./design-gate.js";
import {
  applyWorkspaceOperation,
  effectiveFeedbackStatus,
  type WorkspaceOperationResult,
} from "./workspace-operations.js";
import {
  validateGenerateRequest,
  validateStoredWorkspaceOperation,
  validateVerificationIntent,
  validateWorkspaceOperation,
} from "./workspace-schema.js";
import type { DesignCxd, VerificationReport } from "./types.js";
import type {
  DirectionDefinition,
  FeedbackStatus,
  GenerateRequest,
  OperationActor,
  StoredWorkspaceOperation,
  VerificationIntent,
  WorkspaceOperation,
} from "./workspace-types.js";
import {
  readActiveWatcherLeases,
  withWatcherLease,
  type WatcherLease,
} from "./watcher.js";

interface CollaborationTargetStatus {
  path: string;
  baselineHash: string;
  currentHash: string | null;
  drifted: boolean;
}

export type ActivityTarget =
  | {
      kind: "comment";
      commentId: string;
      directionId: string;
      targetKind: "direction" | "node" | "region";
      nodeId?: string;
      bbox?: { x: number; y: number; width: number; height: number };
      documentRect?: { x: number; y: number; width: number; height: number };
      viewport?: "desktop" | "mobile";
    }
  | { kind: "node"; directionId: string; nodeId: string }
  | { kind: "snapshot"; snapshotId: string; statePath: string }
  | { kind: "direction"; directionId: string }
  | {
      kind: "verification";
      intentPath: string;
      reportPath: "verification/report.json";
      gatePath?: "verification/design-gate.json";
      reportStatus: VerificationReport["status"];
      gateReady: boolean;
      findings: Array<{ gate: string; target: string; issue: string }>;
    }
  | { kind: "handoff"; requestPath: string }
  | { kind: "none" };

export type ActivityStatus =
  | FeedbackStatus
  | "completed"
  | "created"
  | "added"
  | "selected"
  | "waiting"
  | "verifying"
  | "passed"
  | "failed";

export interface ActivityItem {
  id: string;
  type: "feedback" | "operation" | "snapshot" | "direction" | "verification" | "handoff";
  status: ActivityStatus;
  revision: number;
  createdAt: string;
  summary: string;
  target: ActivityTarget;
  actor?: OperationActor;
}

export interface CollaborationStatus {
  project: string;
  revision: number;
  selectedDirection: {
    id: string;
    name: string;
    revision: number;
    sourceHash: string;
    artifactHash: string;
  };
  feedback: {
    pending: number;
    processing: number;
    needsInput: number;
    resolved: number;
    items: Array<{
      id: string;
      directionId: string;
      text: string;
      status: FeedbackStatus;
      claimId?: string;
      resolvedRevision?: number;
      resolution?: string;
    }>;
  };
  watcher: { connected: boolean; count: number; ids: string[] };
  verification: {
    status: VerificationUiStatus;
    reportStatus: "not-run" | "pass" | "fixable" | "reject";
    gateReady: boolean;
    intentPath?: string;
  };
  handoff: { ready: boolean; reason: string };
  generation: { status: "idle" } | { status: "requested"; requestPath: string };
  target: CollaborationTargetStatus;
  activity: ActivityItem[];
}

export type VerificationUiStatus =
  | "ready"
  | "waiting-for-codex"
  | "verifying"
  | "needs-attention"
  | "passed";

export interface CreateVerificationIntentOptions {
  baseRevision: number;
  now?: () => Date;
}

export interface CreateVerificationIntentResult {
  idempotent: boolean;
  revision: number;
  intentPath: string;
}

export type WorkbenchEventType =
  | "revision-changed"
  | "feedback-changed"
  | "directions-changed"
  | "watcher-changed"
  | "verification-changed"
  | "handoff-changed";

export interface WorkbenchEventDigest {
  revision: number;
  feedback: string;
  directions: string;
  watcher: string;
  verification: string;
  handoff: string;
}

export function workbenchEventDigest(
  status: CollaborationStatus,
  directions: readonly DirectionDefinition[],
): WorkbenchEventDigest {
  return {
    revision: status.revision,
    feedback: canonicalHash(status.feedback),
    directions: canonicalHash({
      selectedDirectionId: status.selectedDirection.id,
      directions: directions.map(({ id, name, status: directionStatus }) => ({
        id,
        name,
        status: directionStatus,
      })),
    }),
    watcher: canonicalHash(status.watcher),
    verification: canonicalHash(status.verification),
    handoff: canonicalHash({
      handoff: status.handoff,
      generation: status.generation,
      target: status.target,
    }),
  };
}

export function diffWorkbenchEventDigests(
  previous: WorkbenchEventDigest,
  current: WorkbenchEventDigest,
): WorkbenchEventType[] {
  const changes: WorkbenchEventType[] = [];
  if (previous.revision !== current.revision) changes.push("revision-changed");
  if (previous.feedback !== current.feedback) changes.push("feedback-changed");
  if (previous.directions !== current.directions) changes.push("directions-changed");
  if (previous.watcher !== current.watcher) changes.push("watcher-changed");
  if (previous.verification !== current.verification) changes.push("verification-changed");
  if (previous.handoff !== current.handoff) changes.push("handoff-changed");
  return changes;
}

export interface ReadCollaborationStatusOptions {
  now?: () => Date;
  isProcessAlive?: (pid: number) => boolean;
}

export interface WatchCollaborationOptions extends ReadCollaborationStatusOptions {
  afterRevision: number;
  timeoutMs: number;
  signal?: AbortSignal;
}

export type WatchEvent =
  | { event: "connected"; watcherId: string; expiresAt: string; status: CollaborationStatus }
  | { event: "change"; watcherId: string; status: CollaborationStatus }
  | { event: "complete"; watcherId: string; timedOut: boolean; status: CollaborationStatus };

interface TargetBaselineRecord {
  schema: "codex-design.target-baseline";
  schemaVersion: string;
  targetPath: string;
  baselineHash: string;
  capturedAt: string;
}

function collaborationError(message: string): CodexDesignError {
  return new CodexDesignError("schema_invalid", message);
}

function statusDate(now: (() => Date) | undefined): Date {
  const value = now?.() ?? new Date();
  if (!(value instanceof Date) || !Number.isFinite(value.getTime())) {
    throw collaborationError("Collaboration status time is invalid");
  }
  return value;
}

function validateTargetBaseline(input: unknown): TargetBaselineRecord {
  if (typeof input !== "object" || input === null || Array.isArray(input)) {
    throw collaborationError("Target baseline is invalid");
  }
  const value = input as Record<string, unknown>;
  if (
    JSON.stringify(Object.keys(value).sort())
      !== JSON.stringify(["baselineHash", "capturedAt", "schema", "schemaVersion", "targetPath"])
    || value.schema !== "codex-design.target-baseline"
    || typeof value.schemaVersion !== "string"
    || typeof value.targetPath !== "string"
    || !path.isAbsolute(value.targetPath)
    || typeof value.baselineHash !== "string"
    || !/^[a-f0-9]{64}$/.test(value.baselineHash)
    || typeof value.capturedAt !== "string"
    || !Number.isFinite(Date.parse(value.capturedAt))
  ) {
    throw collaborationError("Target baseline is invalid");
  }
  return value as unknown as TargetBaselineRecord;
}

async function currentTargetStatus(input: unknown): Promise<CollaborationTargetStatus> {
  const baseline = validateTargetBaseline(input);
  let currentHash: string | null = null;
  try {
    const stats = await lstat(baseline.targetPath);
    if (
      !stats.isSymbolicLink()
      && stats.isFile()
      && await realpath(baseline.targetPath) === baseline.targetPath
    ) {
      currentHash = sha256(await readFile(baseline.targetPath));
    }
  } catch {
    currentHash = null;
  }
  return {
    path: baseline.targetPath,
    baselineHash: baseline.baselineHash,
    currentHash,
    drifted: currentHash === null || currentHash !== baseline.baselineHash,
  };
}

type WebDesign = Extract<DesignCxd, { surface: "web/app" }>;

function selectedWebDirection(design: WebDesign): DirectionDefinition {
  const direction = design.workspace.directions.find(
    ({ id }) => id === design.workspace.selectedDirectionId,
  );
  if (!direction) throw collaborationError("Selected direction is missing");
  return direction;
}

function assertVerificationIntentBindings(
  intent: VerificationIntent,
  design: WebDesign,
  direction: DirectionDefinition,
): void {
  if (
    intent.project !== design.meta.project
    || intent.projectRevision !== design.meta.revision
    || intent.directionId !== direction.id
    || intent.directionRevision !== direction.revision
    || intent.sourceHash !== direction.sourceHash
    || intent.artifactHash !== direction.artifactHash
  ) {
    throw collaborationError("Verification intent does not bind the current selected revision");
  }
}

export async function readCurrentVerificationIntent(
  projectDir: string,
): Promise<{ path: string; intent: VerificationIntent } | undefined> {
  const publication = await resolveProjectPublication(projectDir);
  await validatePublicationObject(publication.objectDir, publication.project);
  const paths = getProjectPaths(publication.objectDir);
  const design = validateDesign(await readJson(paths.design));
  if (design.surface !== "web/app") return undefined;
  const direction = selectedWebDirection(design);
  const record = await readVerificationIntentRecord(paths, design.meta.revision);
  if (record !== undefined) assertVerificationIntentBindings(record.intent, design, direction);
  return record;
}

export async function createVerificationIntent(
  projectDir: string,
  options: CreateVerificationIntentOptions,
): Promise<CreateVerificationIntentResult> {
  if (!Number.isInteger(options.baseRevision) || options.baseRevision < 0) {
    throw collaborationError("Verification intent baseRevision must be a non-negative integer");
  }
  const now = statusDate(options.now);
  const owner = `createVerificationIntent-${process.pid}-${randomUUID()}`;
  const lock = await acquireProjectOperationLock(projectDir, owner);
  let newObjectDir: string | undefined;
  try {
    const paths = await assertProjectReady(projectDir);
    const publication = await resolveProjectPublication(projectDir);
    const design = validateDesign(await readJson(paths.design));
    if (design.surface !== "web/app") {
      throw new CodexDesignError(
        "unsupported_surface",
        `Verification intent cannot target ${design.surface}`,
      );
    }
    if (design.meta.revision !== options.baseRevision) {
      throw new CodexDesignError(
        "revision_conflict",
        `Expected revision ${options.baseRevision}; current revision is ${design.meta.revision}`,
      );
    }
    const direction = selectedWebDirection(design);
    const activeWatcherIds = new Set(
      (await readActiveWatcherLeases(projectDir, { now: () => now }))
        .filter(({ purpose }) => purpose === "collaboration")
        .map(({ id }) => id),
    );
    const unresolved = design.workspace.comments.filter((comment) => (
      effectiveFeedbackStatus(comment, now, activeWatcherIds) !== "resolved"
    ));
    if (unresolved.length > 0) {
      throw new CodexDesignError(
        "verification_failed",
        `Verification is blocked by ${unresolved.length} unresolved feedback item(s)`,
      );
    }

    const existing = await readVerificationIntentRecord(paths, design.meta.revision);
    if (existing !== undefined) {
      assertVerificationIntentBindings(existing.intent, design, direction);
      return {
        idempotent: true,
        revision: design.meta.revision,
        intentPath: existing.path,
      };
    }

    const intent = validateVerificationIntent({
      schema: "codex-design.verification-intent",
      project: design.meta.project,
      projectRevision: design.meta.revision,
      directionId: direction.id,
      directionRevision: direction.revision,
      sourceHash: direction.sourceHash,
      artifactHash: direction.artifactHash,
      createdAt: now.toISOString(),
    });
    const clone = await clonePublicationObject(
      publication.objectDir,
      publication.controlDir,
      publication.project,
    );
    newObjectDir = clone.objectDir;
    const stagingPaths = getProjectPaths(clone.objectDir);
    const intentPath = verificationIntentRelativePath(design.meta.revision);
    await writeJsonAtomic(path.join(stagingPaths.root, ...intentPath.split("/")), intent);
    const staged = await readVerificationIntentRecord(stagingPaths, design.meta.revision);
    if (staged === undefined) throw collaborationError("Verification intent publication is missing");
    assertVerificationIntentBindings(staged.intent, design, direction);
    await writePublicationManifest(clone.objectDir, publication.project, clone.publicationId);
    await validatePublicationObject(clone.objectDir, publication.project);
    await compareAndSwapPublicationPointer(projectDir, publication.target, clone.objectDir, lock);
    newObjectDir = undefined;
    return {
      idempotent: false,
      revision: design.meta.revision,
      intentPath,
    };
  } catch (error) {
    if (newObjectDir !== undefined) {
      await rm(newObjectDir, { recursive: true, force: true }).catch(() => undefined);
    }
    throw error;
  } finally {
    await lock.release().catch(() => undefined);
  }
}

interface ImmutableActivityEvidence {
  operation: StoredWorkspaceOperation;
  revision: number;
  createdAt?: string;
  actor?: OperationActor;
}

function validIsoDate(value: unknown): value is string {
  return typeof value === "string" && Number.isFinite(Date.parse(value));
}

function operationEvidence(input: unknown): {
  actor: OperationActor;
  createdAt: string;
  resultRevision: number;
} | undefined {
  if (typeof input !== "object" || input === null || Array.isArray(input)) return undefined;
  const value = input as Record<string, unknown>;
  if (
    JSON.stringify(Object.keys(value).sort())
      !== JSON.stringify(["actor", "createdAt", "resultRevision"])
    ||
    (value.actor !== "user" && value.actor !== "codex" && value.actor !== "system")
    || !validIsoDate(value.createdAt)
    || !Number.isInteger(value.resultRevision)
    || (value.resultRevision as number) < 0
  ) return undefined;
  return value as { actor: OperationActor; createdAt: string; resultRevision: number };
}

async function readImmutableActivityEvidence(
  projectRoot: string,
  design: WebDesign,
): Promise<ImmutableActivityEvidence[]> {
  const evidence: ImmutableActivityEvidence[] = [];
  for (const [operationId, record] of Object.entries(design.meta.appliedOperations).sort(
    ([left], [right]) => left.localeCompare(right),
  )) {
    const relative = record.diffPath;
    if (relative !== `operations/r${String(record.resultRevision).padStart(4, "0")}-${operationId}.json`) {
      continue;
    }
    const diff = await readJson(path.join(projectRoot, ...relative.split("/")));
    if (typeof diff !== "object" || diff === null || Array.isArray(diff)) continue;
    const value = diff as Record<string, unknown>;
    let operation;
    try {
      operation = validateStoredWorkspaceOperation(value.operation);
    } catch {
      throw collaborationError(`Immutable activity operation is invalid: ${relative}`);
    }
    const immutable = value.evidence === undefined ? undefined : operationEvidence(value.evidence);
    if (
      canonicalHash(value) !== record.diffHash
      || value.payloadHash !== record.payloadHash
      || canonicalHash(operation) !== record.payloadHash
      || value.fromRevision !== record.resultRevision - 1
      || value.toRevision !== record.resultRevision
      || value.artifactHash !== record.artifactHash
      || operation.id !== operationId
      || (value.evidence !== undefined && immutable === undefined)
      || (immutable !== undefined && immutable.resultRevision !== record.resultRevision)
    ) {
      throw collaborationError(`Immutable activity evidence mismatch: ${relative}`);
    }
    evidence.push({
      operation,
      revision: record.resultRevision,
      ...(immutable === undefined ? {} : { createdAt: immutable.createdAt, actor: immutable.actor }),
    });
  }
  return evidence;
}

function feedbackActivity(
  design: WebDesign,
  effectiveItems: CollaborationStatus["feedback"]["items"],
  operations: ImmutableActivityEvidence[],
): ActivityItem[] {
  const effective = new Map(effectiveItems.map((item) => [item.id, item]));
  return design.workspace.comments.flatMap((comment): ActivityItem[] => {
    const item = effective.get(comment.id);
    const status = item?.status ?? comment.status;
    const evidence = operations
      .filter((candidate) => {
        if (
          candidate.actor === undefined
          || candidate.createdAt === undefined
          || candidate.operation.target !== comment.id
        ) return false;
        const operationStatus: FeedbackStatus | undefined =
          candidate.operation.op === "addComment"
            || candidate.operation.op === "releaseComment"
            || candidate.operation.op === "reopenComment"
            ? "pending"
            : candidate.operation.op === "claimComment"
              ? "processing"
              : candidate.operation.op === "requestCommentInput"
                ? "needs-input"
                : candidate.operation.op === "resolveComment"
                  ? "resolved"
                  : undefined;
        return operationStatus === status
          && (status !== "resolved" || candidate.revision === comment.resolvedRevision);
      })
      .sort((left, right) => right.revision - left.revision)[0];
    if (evidence?.actor === undefined || evidence.createdAt === undefined) return [];
    const target = comment.target;
    const targetDetails = "kind" in target
      ? target.kind === "direction"
        ? { targetKind: "direction" as const }
        : target.kind === "node"
          ? {
              targetKind: "node" as const,
              nodeId: target.nodeId,
              bbox: structuredClone(target.bbox),
              viewport: target.viewport,
            }
          : {
              targetKind: "region" as const,
              documentRect: structuredClone(target.documentRect),
              viewport: target.viewport,
            }
      : target.nodeId === undefined
        ? {
            targetKind: "region" as const,
            documentRect: structuredClone(target.bbox),
            viewport: target.viewport,
          }
        : {
            targetKind: "node" as const,
            nodeId: target.nodeId,
            bbox: structuredClone(target.bbox),
            viewport: target.viewport,
          };
    return [{
      id: `feedback:${comment.id}`,
      type: "feedback" as const,
      status,
      revision: evidence.revision,
      createdAt: evidence.createdAt,
      summary: comment.text,
      target: {
        kind: "comment" as const,
        commentId: comment.id,
        directionId: comment.directionId,
        ...targetDetails,
      },
      actor: evidence.actor,
    }];
  });
}

function immutableOperationActivity(
  design: WebDesign,
  operations: ImmutableActivityEvidence[],
): ActivityItem[] {
  const output: ActivityItem[] = [];
  for (const item of operations) {
    const operation = item.operation;
    if (!validIsoDate(item.createdAt) || typeof operation.id !== "string") continue;
    if (
      operation.op === "adjustNode"
      && typeof operation.target === "string"
      && typeof operation.directionId === "string"
    ) {
      output.push({
        id: `operation:${operation.id}`,
        type: "operation",
        status: "completed",
        revision: item.revision,
        createdAt: item.createdAt,
        summary: `Adjusted ${operation.target}`,
        target: { kind: "node", directionId: operation.directionId, nodeId: operation.target },
        ...(item.actor === undefined ? {} : { actor: item.actor }),
      });
      continue;
    }
    if (
      (operation.op === "addDirection" || operation.op === "selectDirection")
      && typeof operation.target === "string"
    ) {
      const direction = design.workspace.directions.find(({ id }) => id === operation.target);
      const action = operation.op === "addDirection" ? "added" : "selected";
      output.push({
        id: `direction:${operation.id}`,
        type: "direction",
        status: action,
        revision: item.revision,
        createdAt: item.createdAt,
        summary: `${action === "added" ? "Added" : "Selected"} direction ${direction?.name ?? operation.target}`,
        target: { kind: "direction", directionId: operation.target },
        ...(item.actor === undefined ? {} : { actor: item.actor }),
      });
    }
    if (operation.op === "reviseDirection") {
      output.push({
        id: `operation:${operation.id}`,
        type: "operation",
        status: "completed",
        revision: item.revision,
        createdAt: item.createdAt,
        summary: `Revised ${operation.target}`,
        target: { kind: "direction", directionId: operation.target },
        ...(item.actor === undefined ? {} : { actor: item.actor }),
      });
    }
  }
  return output;
}

function snapshotActivity(design: WebDesign): ActivityItem[] {
  return design.workspace.snapshots.map((snapshot) => ({
    id: `snapshot:${snapshot.id}`,
    type: "snapshot",
    status: "created",
    revision: snapshot.projectRevision,
    createdAt: snapshot.createdAt,
    summary: snapshot.label,
    target: { kind: "snapshot", snapshotId: snapshot.id, statePath: snapshot.statePath },
  }));
}

async function handoffActivity(
  projectRoot: string,
  generation: WebDesign["workspace"]["generation"],
): Promise<ActivityItem[]> {
  if (generation.status !== "requested") return [];
  const request = validateGenerateRequest(
    await readJson(path.join(projectRoot, ...generation.requestPath.split("/"))),
  ) as GenerateRequest;
  return [{
    id: `handoff:r${request.projectRevision}`,
    type: "handoff",
    status: "created",
    revision: request.projectRevision,
    createdAt: request.createdAt,
    summary: "Handoff request created for Codex",
    target: { kind: "handoff", requestPath: generation.requestPath },
  }];
}

async function deriveActivity(
  projectRoot: string,
  design: WebDesign,
  feedbackItems: CollaborationStatus["feedback"]["items"],
  intentRecord: { path: string; intent: VerificationIntent } | undefined,
  verification: CollaborationStatus["verification"],
  report: VerificationReport,
): Promise<ActivityItem[]> {
  const operations = await readImmutableActivityEvidence(projectRoot, design);
  const activityVerificationStatus: ActivityStatus = verification.status === "waiting-for-codex"
    || verification.status === "ready"
    ? "waiting"
    : verification.status === "needs-attention"
      ? "failed"
      : verification.status;
  const verificationRows: ActivityItem[] = intentRecord === undefined ? [] : [{
    id: `verification:r${intentRecord.intent.projectRevision}`,
    type: "verification",
    status: activityVerificationStatus,
    revision: intentRecord.intent.projectRevision,
    createdAt: intentRecord.intent.createdAt,
    summary: verification.status === "passed"
      ? "Verification passed"
      : verification.status === "needs-attention"
        ? "Verification needs attention"
        : verification.status === "verifying"
          ? "Verification is running"
          : "Verification is waiting for Codex",
    target: {
      kind: "verification",
      intentPath: intentRecord.path,
      reportPath: "verification/report.json",
      ...(verification.gateReady ? { gatePath: "verification/design-gate.json" as const } : {}),
      reportStatus: report.status,
      gateReady: verification.gateReady,
      findings: report.blocking.map(({ gate, target, issue }) => ({ gate, target, issue })),
    },
  }];
  const rows = [
    ...feedbackActivity(design, feedbackItems, operations),
    ...immutableOperationActivity(design, operations),
    ...snapshotActivity(design),
    ...verificationRows,
    ...await handoffActivity(projectRoot, design.workspace.generation),
  ];
  return rows.sort((left, right) => {
    const timestamp = Date.parse(right.createdAt) - Date.parse(left.createdAt);
    return timestamp === 0 ? left.id.localeCompare(right.id) : timestamp;
  });
}

function feedbackCounts(statuses: FeedbackStatus[]) {
  return {
    pending: statuses.filter((status) => status === "pending").length,
    processing: statuses.filter((status) => status === "processing").length,
    needsInput: statuses.filter((status) => status === "needs-input").length,
    resolved: statuses.filter((status) => status === "resolved").length,
  };
}

export async function readCollaborationStatus(
  projectDir: string,
  options: ReadCollaborationStatusOptions = {},
): Promise<CollaborationStatus> {
  const now = statusDate(options.now);
  const publication = await resolveProjectPublication(projectDir);
  await validatePublicationObject(publication.objectDir, publication.project);
  const paths = getProjectPaths(publication.objectDir);
  const design = validateDesign(await readJson(paths.design));
  if (design.surface !== "web/app") {
    throw new CodexDesignError("unsupported_surface", `Collaboration status cannot inspect ${design.surface}`);
  }
  const direction = design.workspace.directions.find(
    ({ id }) => id === design.workspace.selectedDirectionId,
  );
  if (!direction) throw collaborationError("Selected direction is missing");

  const [leases, report, gateReady, target, intentRecord] = await Promise.all([
    readActiveWatcherLeases(projectDir, {
      now: () => now,
      ...(options.isProcessAlive === undefined ? {} : { isProcessAlive: options.isProcessAlive }),
    }),
    readJson(paths.report).then(validateVerificationReport),
    isDesignGateCurrent(paths),
    readJson(paths.targetBaseline).then(currentTargetStatus),
    readVerificationIntentRecord(paths, design.meta.revision),
  ]);
  const activeWatcherIds = new Set(
    leases.filter(({ purpose }) => purpose === "collaboration").map(({ id }) => id),
  );
  const items = design.workspace.comments.map((comment) => {
    const status = effectiveFeedbackStatus(comment, now, activeWatcherIds);
    return {
      id: comment.id,
      directionId: comment.directionId,
      text: comment.text,
      status,
      ...(status === "processing" && comment.claim ? { claimId: comment.claim.id } : {}),
      ...(comment.resolvedRevision === undefined ? {} : { resolvedRevision: comment.resolvedRevision }),
      ...(comment.resolution === undefined ? {} : { resolution: comment.resolution }),
    };
  });
  const counts = feedbackCounts(items.map(({ status }) => status));
  if (intentRecord !== undefined) assertVerificationIntentBindings(intentRecord.intent, design, direction);
  const reportCurrent = report.projectRevision === design.meta.revision
    && report.artifactHash === direction.artifactHash;
  const hasVerificationWatcher = leases.some(({ purpose }) => purpose === "verification");
  const verificationStatus: VerificationUiStatus = intentRecord === undefined
    ? "ready"
    : hasVerificationWatcher
      ? "verifying"
      : reportCurrent && (report.status === "fixable" || report.status === "reject")
        ? "needs-attention"
        : gateReady
          ? "passed"
          : "waiting-for-codex";
  const unresolved = counts.pending + counts.processing + counts.needsInput;
  const selected = direction.status === "selected";
  const intentReady = intentRecord !== undefined;
  const generation = design.workspace.generation;
  const handoffReady = selected
    && unresolved === 0
    && intentReady
    && gateReady
    && !target.drifted
    && generation.status === "idle";
  const handoffReason = handoffReady
    ? "ready"
    : generation.status === "requested"
      ? "requested"
      : unresolved > 0
        ? "feedback-not-ready"
        : !selected
          ? "direction-not-selected"
          : !intentReady
            ? "intent-not-ready"
            : !gateReady
              ? "gate-not-ready"
              : target.drifted
                ? "target-drift"
                : "not-ready";

  const verification = {
    status: verificationStatus,
    reportStatus: report.status,
    gateReady,
    ...(intentRecord === undefined ? {} : { intentPath: intentRecord.path }),
  } satisfies CollaborationStatus["verification"];
  const activity = await deriveActivity(
    paths.root,
    design,
    items,
    intentRecord,
    verification,
    report,
  );

  return {
    project: design.meta.project,
    revision: design.meta.revision,
    selectedDirection: {
      id: direction.id,
      name: direction.name,
      revision: direction.revision,
      sourceHash: direction.sourceHash,
      artifactHash: direction.artifactHash,
    },
    feedback: { ...counts, items },
    watcher: {
      connected: leases.length > 0,
      count: leases.length,
      ids: leases.map(({ id }) => id),
    },
    verification,
    handoff: { ready: handoffReady, reason: handoffReason },
    generation: structuredClone(generation),
    target,
    activity,
  };
}

function watcherIds(leases: WatcherLease[]): ReadonlySet<string> {
  return new Set(
    leases.filter(({ purpose }) => purpose === "collaboration").map(({ id }) => id),
  );
}

function lifecycleClaimId(operation: WorkspaceOperation): string | undefined {
  if (
    operation.op === "claimComment"
    || operation.op === "releaseComment"
    || operation.op === "requestCommentInput"
  ) {
    return operation.value.claimId;
  }
  if (operation.op === "resolveComment") return operation.value.claimId;
  return undefined;
}

export async function applyCodexWorkspaceOperation(
  projectDir: string,
  input: unknown,
  options: ReadCollaborationStatusOptions = {},
): Promise<WorkspaceOperationResult> {
  const publication = await resolveProjectPublication(projectDir);
  const design = validateDesign(await readJson(getProjectPaths(publication.objectDir).design));
  if (design.surface !== "web/app") {
    throw new CodexDesignError("unsupported_surface", `Workspace operation cannot target ${design.surface}`);
  }
  const operation = validateWorkspaceOperation(input);
  if (operation.op === "resolveComment" && operation.value.claimId === undefined) {
    throw new CodexDesignError("revision_conflict", "Codex resolution requires a live watcher claimId");
  }
  const claimId = lifecycleClaimId(operation);
  return applyWorkspaceOperation(projectDir, operation, {
    actor: "codex",
    ...(options.now === undefined ? {} : { now: options.now }),
    activeWatcherIds: async (now) => {
      const active = watcherIds(await readActiveWatcherLeases(projectDir, {
        now: () => now,
        ...(options.isProcessAlive === undefined ? {} : { isProcessAlive: options.isProcessAlive }),
      }));
      if (claimId !== undefined && !active.has(claimId)) {
        throw new CodexDesignError("revision_conflict", `Feedback claim watcher is not active: ${claimId}`);
      }
      return active;
    },
  });
}

function validateWatchOptions(options: WatchCollaborationOptions): void {
  if (!Number.isInteger(options.afterRevision) || options.afterRevision < 0) {
    throw collaborationError("Watch afterRevision must be a non-negative integer");
  }
  if (!Number.isInteger(options.timeoutMs) || options.timeoutMs < 100 || options.timeoutMs > 60_000) {
    throw collaborationError("Watch timeout must be from 100 to 60000 milliseconds");
  }
}

async function pollDelay(signal: AbortSignal | undefined): Promise<void> {
  if (signal?.aborted) return;
  await new Promise<void>((resolve) => {
    const timeout = setTimeout(finish, 100);
    function finish() {
      clearTimeout(timeout);
      signal?.removeEventListener("abort", finish);
      resolve();
    }
    signal?.addEventListener("abort", finish, { once: true });
  });
}

export async function* watchCollaborationStatus(
  projectDir: string,
  options: WatchCollaborationOptions,
): AsyncGenerator<WatchEvent> {
  validateWatchOptions(options);
  const queue: WatchEvent[] = [];
  let wake: (() => void) | undefined;
  let failure: unknown;
  let complete = false;
  let consumerClosed = false;
  const internalController = new AbortController();
  const relayCallerAbort = () => internalController.abort(options.signal?.reason);
  let callerAbortListenerAttached = false;
  const detachCallerAbort = () => {
    if (!callerAbortListenerAttached) return;
    options.signal?.removeEventListener("abort", relayCallerAbort);
    callerAbortListenerAttached = false;
  };
  if (options.signal?.aborted) relayCallerAbort();
  else if (options.signal !== undefined) {
    options.signal.addEventListener("abort", relayCallerAbort, { once: true });
    callerAbortListenerAttached = true;
    if (options.signal.aborted) relayCallerAbort();
  }
  const watchSignal = internalController.signal;
  const push = (event: WatchEvent) => {
    if (consumerClosed) return;
    queue.push(event);
    wake?.();
    wake = undefined;
  };
  const task = withWatcherLease(projectDir, {
    purpose: "collaboration",
    timeoutMs: options.timeoutMs,
    ...(options.now === undefined ? {} : { now: options.now }),
    ...(options.isProcessAlive === undefined ? {} : { isProcessAlive: options.isProcessAlive }),
  }, async (lease) => {
    const deadline = Date.now() + options.timeoutMs;
    const readStatus = () => readCollaborationStatus(projectDir, options);
    const connected = await readStatus();
    let digest = canonicalHash(connected);
    push({ event: "connected", watcherId: lease.id, expiresAt: lease.expiresAt, status: connected });
    if (connected.revision > options.afterRevision) {
      push({ event: "change", watcherId: lease.id, status: connected });
    }
    while (!watchSignal.aborted && Date.now() < deadline) {
      await pollDelay(watchSignal);
      if (watchSignal.aborted || Date.now() >= deadline) break;
      const status = await readStatus();
      const nextDigest = canonicalHash(status);
      if (nextDigest !== digest) {
        digest = nextDigest;
        push({ event: "change", watcherId: lease.id, status });
      }
    }
    const timedOut = !watchSignal.aborted && Date.now() >= deadline;
    push({ event: "complete", watcherId: lease.id, timedOut, status: await readStatus() });
  }).catch((error) => {
    failure = error;
  }).finally(() => {
    detachCallerAbort();
    complete = true;
    wake?.();
  });

  try {
    while (!complete || queue.length > 0) {
      if (queue.length === 0) {
        await new Promise<void>((resolve) => {
          wake = resolve;
        });
        continue;
      }
      yield queue.shift()!;
    }
    await task;
    if (failure !== undefined) throw failure;
  } finally {
    consumerClosed = true;
    internalController.abort(new Error("Watch consumer closed"));
    if (!complete) {
      await task;
    }
    detachCallerAbort();
  }
}

import { randomUUID } from "node:crypto";
import {
  copyFile,
  lstat,
  mkdir,
  readFile,
  readdir,
  realpath,
  rm,
} from "node:fs/promises";
import path from "node:path";
import { CodexDesignError } from "./errors.js";
import {
  canonicalHash,
  readJson,
  removeFileIfPresent,
  sha256,
  writeJsonAtomic,
  writeTextAtomic,
} from "./fs.js";
import { assertDesignGateReady, isDesignGateCurrent } from "./design-gate.js";
import { importDesignSystem } from "./importer.js";
import {
  assertProjectReady,
  acquireProjectOperationLock,
  clonePublicationObject,
  compareAndSwapPublicationPointer,
  getProjectPaths,
  publishInitialProject,
  readVerificationIntentRecord,
  resolveProjectPublication,
  validatePublicationObject,
  writePublicationManifest,
  type ProjectPaths,
} from "./project.js";
import { validateDesign, validateDesignGate, validateVerificationReport } from "./schema.js";
import { validateSourceManifest } from "./source-validator.js";
import type { AppliedOperationRecord, DesignCxd, VerificationReport } from "./types.js";
import { migrateWorkspaceForMutation } from "./workspace-migration.js";
import {
  validateGenerateRequest,
  validateWorkspace,
  validateWorkspaceOperation,
} from "./workspace-schema.js";
import type {
  DirectionDefinition,
  GenerateRequest,
  OperationActor,
  WorkspaceOperation,
  WorkspaceOperationEvidence,
} from "./workspace-types.js";
import { CURRENT_WORKSPACE_VERSION } from "./workspace-types.js";
import { CODEX_DESIGN_VERSION } from "./version.js";

const DIRECTION_ID = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
const SKIP_DIRECTORIES = new Set([".codex-design", ".git", "node_modules"]);

export interface DirectionInput {
  id: string;
  name: string;
  sourceDir: string;
}

export interface InitializeWebWorkspaceOptions {
  sourceDir: string;
  project: string;
  request: string;
  directions: DirectionInput[];
  now?: () => Date;
}

export interface DirectionPaths {
  root: string;
  sourceRoot: string;
  sourceIndex: string;
  canvas: string;
}

export interface TargetBaseline {
  schema: "codex-design.target-baseline";
  schemaVersion: typeof CODEX_DESIGN_VERSION;
  targetPath: string;
  baselineHash: string;
  capturedAt: string;
}

interface SourceEntry {
  relativePath: string;
  absolutePath: string;
  hash: string;
  bytes: Buffer;
}

interface CollectedDirection {
  input: DirectionInput;
  root: string;
  rootIdentity: {
    requestedRoot: string;
    canonicalRoot: string;
    dev: number;
    ino: number;
  };
  entries: SourceEntry[];
  sourceHash: string;
  nodeIds: string[];
}

interface DirectionIntegrity {
  sourceBytesHash: string;
  canvasBytesHash: string;
  sourceHash: string;
  artifactHash: string;
}

export function getDirectionPaths(projectRoot: string, directionId: string): DirectionPaths {
  if (!DIRECTION_ID.test(directionId)) {
    throw new CodexDesignError("schema_invalid", `Invalid direction id: ${directionId}`);
  }
  const root = path.join(projectRoot, "directions", directionId);
  const sourceRoot = path.join(root, "source");
  return {
    root,
    sourceRoot,
    sourceIndex: path.join(sourceRoot, "index.html"),
    canvas: path.join(root, "canvas.html"),
  };
}

function toPosix(value: string): string {
  return value.split(path.sep).join("/");
}

function validateTargetBaseline(input: unknown): TargetBaseline {
  if (typeof input !== "object" || input === null || Array.isArray(input)) {
    throw new CodexDesignError("schema_invalid", "Target baseline must be an object");
  }
  const candidate = input as Record<string, unknown>;
  const keys = Object.keys(candidate).sort();
  if (keys.join(",") !== "baselineHash,capturedAt,schema,schemaVersion,targetPath") {
    throw new CodexDesignError("schema_invalid", "Target baseline has unsupported fields");
  }
  if (
    candidate.schema !== "codex-design.target-baseline"
    || candidate.schemaVersion !== CODEX_DESIGN_VERSION
    || typeof candidate.targetPath !== "string"
    || !path.isAbsolute(candidate.targetPath)
    || typeof candidate.baselineHash !== "string"
    || !/^[a-f0-9]{64}$/.test(candidate.baselineHash)
    || typeof candidate.capturedAt !== "string"
  ) {
    throw new CodexDesignError("schema_invalid", "Target baseline is invalid");
  }
  return candidate as unknown as TargetBaseline;
}

export async function readTargetBaseline(projectDir: string): Promise<TargetBaseline> {
  const paths = await assertProjectReady(projectDir);
  return validateTargetBaseline(JSON.parse(await readFile(paths.targetBaseline, "utf8")));
}

async function collectRegularFiles(
  canonicalRoot: string,
  current = canonicalRoot,
): Promise<SourceEntry[]> {
  const output: SourceEntry[] = [];
  for (const entry of (await readdir(current, { withFileTypes: true }))
    .sort((left, right) => left.name.localeCompare(right.name))) {
    if (entry.isDirectory() && SKIP_DIRECTORIES.has(entry.name)) continue;
    const absolutePath = path.join(current, entry.name);
    const relativePath = toPosix(path.relative(canonicalRoot, absolutePath));
    if (entry.isSymbolicLink()) {
      throw new CodexDesignError("unsafe_source", `Direction source contains a symlink: ${relativePath}`);
    }
    if (entry.isDirectory()) {
      output.push(...await collectRegularFiles(canonicalRoot, absolutePath));
      continue;
    }
    if (!entry.isFile()) {
      throw new CodexDesignError("unsafe_source", `Direction source contains an unsupported entry: ${relativePath}`);
    }
    const stats = await lstat(absolutePath);
    const canonicalFile = await realpath(absolutePath);
    if (
      stats.isSymbolicLink()
      || !stats.isFile()
      || !canonicalFile.startsWith(`${canonicalRoot}${path.sep}`)
    ) {
      throw new CodexDesignError("unsafe_source", `Direction source escapes its root: ${relativePath}`);
    }
    const bytes = await readFile(canonicalFile);
    output.push({
      relativePath,
      absolutePath: canonicalFile,
      hash: sha256(bytes),
      bytes,
    });
  }
  return output;
}

async function collectDirection(input: DirectionInput): Promise<CollectedDirection> {
  const requestedRoot = path.resolve(input.sourceDir);
  let root: string;
  let rootIdentity: CollectedDirection["rootIdentity"];
  try {
    const unresolvedStats = await lstat(requestedRoot);
    if (unresolvedStats.isSymbolicLink()) {
      throw new CodexDesignError("unsafe_source", `Direction source root cannot be a symlink: ${input.sourceDir}`);
    }
    if (!unresolvedStats.isDirectory()) throw new Error("not a directory");
    root = await realpath(requestedRoot);
    const resolvedRootStats = await lstat(requestedRoot);
    if (
      resolvedRootStats.isSymbolicLink()
      || !resolvedRootStats.isDirectory()
      || resolvedRootStats.dev !== unresolvedStats.dev
      || resolvedRootStats.ino !== unresolvedStats.ino
    ) {
      throw new CodexDesignError("unsafe_source", `Direction source root changed while resolving: ${input.sourceDir}`);
    }
    const stats = await lstat(root);
    if (stats.isSymbolicLink() || !stats.isDirectory()) throw new Error("not a directory");
    if (stats.dev !== unresolvedStats.dev || stats.ino !== unresolvedStats.ino) {
      throw new CodexDesignError("unsafe_source", `Direction source root identity is inconsistent: ${input.sourceDir}`);
    }
    rootIdentity = {
      requestedRoot,
      canonicalRoot: root,
      dev: stats.dev,
      ino: stats.ino,
    };
  } catch (error) {
    if (error instanceof CodexDesignError) throw error;
    throw new CodexDesignError("unsupported_source", `Direction source is not a real directory: ${input.sourceDir}`);
  }
  const entries = await collectRegularFiles(root);
  const index = entries.find(({ relativePath }) => relativePath === "index.html");
  if (!index) {
    throw new CodexDesignError("unsupported_source", `Direction source is missing index.html: ${input.sourceDir}`);
  }
  const validation = validateSourceManifest(entries);
  const nodeIds = validation.documents["index.html"]?.nodeIds ?? [];
  if (nodeIds.length === 0) {
    throw new CodexDesignError(
      "unsupported_source",
      "Direction index.html must contain valid data-cxd-node attributes",
    );
  }
  return {
    input,
    root,
    rootIdentity,
    entries,
    sourceHash: canonicalHash(entries.map(({ relativePath, hash }) => ({ relativePath, hash }))),
    nodeIds,
  };
}

async function assertCollectedRootIdentity(direction: CollectedDirection, phase: string): Promise<void> {
  try {
    const requestedStats = await lstat(direction.rootIdentity.requestedRoot);
    const canonicalRoot = await realpath(direction.rootIdentity.requestedRoot);
    const canonicalStats = await lstat(canonicalRoot);
    if (
      requestedStats.isSymbolicLink()
      || !requestedStats.isDirectory()
      || canonicalStats.isSymbolicLink()
      || !canonicalStats.isDirectory()
      || canonicalRoot !== direction.rootIdentity.canonicalRoot
      || requestedStats.dev !== direction.rootIdentity.dev
      || requestedStats.ino !== direction.rootIdentity.ino
      || canonicalStats.dev !== direction.rootIdentity.dev
      || canonicalStats.ino !== direction.rootIdentity.ino
    ) {
      throw new Error("identity changed");
    }
  } catch (error) {
    throw new CodexDesignError(
      "unsafe_source",
      `Direction source root changed during ${phase}: ${direction.input.id}`,
      error,
    );
  }
}

function validateDirectionInputs(inputs: DirectionInput[]): void {
  if (inputs.length < 1 || inputs.length > 3) {
    throw new CodexDesignError("schema_invalid", "Web workspace requires one to three directions");
  }
  const ids = new Set<string>();
  for (const input of inputs) {
    if (!DIRECTION_ID.test(input.id) || input.name.trim().length === 0 || input.name !== input.name.trim()) {
      throw new CodexDesignError("schema_invalid", `Invalid direction input: ${input.id}`);
    }
    if (ids.has(input.id)) {
      throw new CodexDesignError("schema_invalid", `Duplicate direction id: ${input.id}`);
    }
    ids.add(input.id);
  }
}

function initialWebDesign(
  project: string,
  request: string,
  now: string,
  collected: CollectedDirection[],
): DesignCxd {
  const directions: DirectionDefinition[] = collected.map((direction, index) => ({
    id: direction.input.id,
    name: direction.input.name,
    status: index === 0 ? "selected" : "draft",
    sourcePath: `directions/${direction.input.id}/source/index.html`,
    sourceHash: direction.sourceHash,
    artifactPath: `directions/${direction.input.id}/canvas.html`,
    artifactHash: "0".repeat(64),
    revision: 0,
    adjustments: {},
  }));
  return {
    meta: {
      schema: "codex-design.cxd",
      schemaVersion: CODEX_DESIGN_VERSION,
      project,
      createdAt: now,
      updatedAt: now,
      revision: 0,
      appliedOperations: {},
    },
    surface: "web/app",
    contract: {
      primarySubject: "selected web direction",
      compositionIntent: request,
      referenceRole: "none",
      handoffTarget: "self-contained-html",
    },
    tokens: { manifest: "tokens.json" },
    frames: [{ id: "stage.main", type: "stage", aspectRatio: "responsive" }],
    nodes: collected[0]!.nodeIds.map((id) => ({
      id,
      type: /(?:title|body|eyebrow|label|copy)$/.test(id) ? "text" : "component",
      frame: "stage.main",
      role: "editable-node",
      dom: { selector: `[data-cxd-node='${id}']` },
    })),
    references: [],
    verification: { status: "not-run", report: "verification/report.json" },
    workspace: {
      workspaceVersion: CURRENT_WORKSPACE_VERSION,
      selectedDirectionId: directions[0]!.id,
      directions,
      comments: [],
      snapshots: [],
      generation: { status: "idle" },
    },
  };
}

function initialWebReport(directionId: string): VerificationReport {
  return {
    schemaVersion: CODEX_DESIGN_VERSION,
    surface: "web/app",
    projectRevision: 0,
    artifactHash: "0".repeat(64),
    status: "not-run",
    blocking: [],
    warnings: [],
    evidence: {
      artifact: `directions/${directionId}/canvas.html`,
      viewports: [],
      statesOrBeats: [],
      regions: [],
      screenshots: [],
      console: "not-checked",
      lint: "not-checked",
      referenceRole: "none",
    },
    nextAction: "patch",
  };
}

async function copyDirectionSources(objectDir: string, collected: CollectedDirection[]): Promise<void> {
  for (const direction of collected) {
    await assertCollectedRootIdentity(direction, "pre-copy validation");
    const paths = getDirectionPaths(objectDir, direction.input.id);
    await mkdir(paths.sourceRoot, { recursive: true });
    for (const entry of direction.entries) {
      const destination = path.join(paths.sourceRoot, ...entry.relativePath.split("/"));
      await mkdir(path.dirname(destination), { recursive: true });
      await copyFile(entry.absolutePath, destination);
    }
    const copiedEntries = await collectRegularFiles(await realpath(paths.sourceRoot));
    const copiedHash = canonicalHash(
      copiedEntries.map(({ relativePath, hash }) => ({ relativePath, hash })),
    );
    if (copiedHash !== direction.sourceHash) {
      throw new CodexDesignError(
        "unsafe_source",
        `Direction source changed during publication: ${direction.input.id}`,
      );
    }
    let refreshed: SourceEntry[];
    try {
      refreshed = await collectRegularFiles(direction.root);
    } catch (error) {
      if (error instanceof CodexDesignError) throw error;
      throw new CodexDesignError(
        "unsafe_source",
        `Direction source changed after copy: ${direction.input.id}`,
        error,
      );
    }
    const initialManifest = direction.entries.map(({ relativePath, hash }) => ({ relativePath, hash }));
    const refreshedManifest = refreshed.map(({ relativePath, hash }) => ({ relativePath, hash }));
    if (JSON.stringify(refreshedManifest) !== JSON.stringify(initialManifest)) {
      throw new CodexDesignError(
        "unsafe_source",
        `Direction source changed after copy: ${direction.input.id}`,
      );
    }
    await assertCollectedRootIdentity(direction, "post-copy validation");
  }
}

async function directionIntegrity(
  objectDir: string,
  direction: DirectionDefinition,
): Promise<DirectionIntegrity> {
  const paths = getDirectionPaths(objectDir, direction.id);
  let sourceEntries: SourceEntry[];
  let canvasBytes: Buffer;
  try {
    sourceEntries = await collectRegularFiles(await realpath(paths.sourceRoot));
    canvasBytes = await readFile(paths.canvas);
  } catch (error) {
    throw new CodexDesignError(
      "render_failed",
      `Existing direction must be rendered before adding an alternative: ${direction.id}`,
      error,
    );
  }
  const sourceBytesHash = canonicalHash(
    sourceEntries.map(({ relativePath, hash }) => ({ relativePath, hash })),
  );
  const canvasBytesHash = sha256(canvasBytes);
  if (sourceBytesHash !== direction.sourceHash || canvasBytesHash !== direction.artifactHash) {
    throw new CodexDesignError(
      "schema_invalid",
      `Existing direction hashes do not match authoritative state: ${direction.id}`,
    );
  }
  return {
    sourceBytesHash,
    canvasBytesHash,
    sourceHash: direction.sourceHash,
    artifactHash: direction.artifactHash,
  };
}

function addDirectionDiffRelativePath(operationId: string, revision: number): string {
  return path.posix.join(
    "operations",
    `r${String(revision).padStart(4, "0")}-${operationId}.json`,
  );
}

export interface AddWebDirectionInput extends DirectionInput {
  baseRevision: number;
}

export interface AddWebDirectionOptions {
  actor: OperationActor;
  now?: () => Date;
}

export interface AddWebDirectionResult {
  revision: number;
  directionId: string;
  sourceHash: string;
  artifactHash: string;
  diffPath: string;
  evidence: WorkspaceOperationEvidence;
}

export interface AddWebDirectionInternalDependencies {
  materializeWebProject?: typeof import("./web-renderer.js").materializeWebProject;
}

/** @internal Test seam for failures after the immutable publication clone exists. */
export async function addWebDirectionInternal(
  projectDir: string,
  input: AddWebDirectionInput,
  options: AddWebDirectionOptions,
  dependencies: AddWebDirectionInternalDependencies = {},
): Promise<AddWebDirectionResult> {
  if (!Number.isInteger(input.baseRevision) || input.baseRevision < 0) {
    throw new CodexDesignError("schema_invalid", "Direction baseRevision must be non-negative");
  }
  if (!(["user", "codex", "system"] as const).includes(options.actor)) {
    throw new CodexDesignError("schema_invalid", "Direction import actor is invalid");
  }
  validateDirectionInputs([input]);
  const owner = `addWebDirection-${process.pid}-${randomUUID()}`;
  const lock = await acquireProjectOperationLock(projectDir, owner);
  let newObjectDir: string | undefined;
  try {
    const beforePaths = await assertProjectReady(projectDir);
    const publication = await resolveProjectPublication(projectDir);
    const current = validateDesign(await readJson(beforePaths.design));
    if (current.surface !== "web/app") {
      throw new CodexDesignError("unsupported_surface", `Direction import cannot target ${current.surface}`);
    }
    const collected = await collectDirection(input);
    const resultRevision = input.baseRevision + 1;
    const operation = validateWorkspaceOperation({
      id: `add-direction-${input.id}-r${resultRevision}`,
      op: "addDirection",
      target: input.id,
      value: { name: input.name, sourceHash: collected.sourceHash },
      baseRevision: input.baseRevision,
      expectedChange: `Add isolated direction ${input.name}`,
      verification: { regions: ["full-stage"], viewports: ["desktop", "mobile"] },
    }) as Extract<WorkspaceOperation, { op: "addDirection" }>;
    const payloadHash = canonicalHash(operation);
    const { readValidatedWorkspaceOperationRetry } = await import("./workspace-operations.js");
    const retry = await readValidatedWorkspaceOperationRetry(
      beforePaths.root,
      current,
      operation,
      payloadHash,
    );
    if (retry) {
      const after = retry.diff.after;
      if (
        typeof after !== "object"
        || after === null
        || Array.isArray(after)
        || (after as Record<string, unknown>).id !== input.id
        || (after as Record<string, unknown>).name !== input.name
        || (after as Record<string, unknown>).sourceHash !== collected.sourceHash
        || typeof (after as Record<string, unknown>).artifactHash !== "string"
        || !/^[a-f0-9]{64}$/.test((after as Record<string, unknown>).artifactHash as string)
        || retry.diff.evidence === undefined
      ) {
        throw new CodexDesignError("schema_invalid", `Direction retry evidence is invalid: ${operation.id}`);
      }
      return {
        revision: retry.record.resultRevision,
        directionId: input.id,
        sourceHash: collected.sourceHash,
        artifactHash: (after as Record<string, unknown>).artifactHash as string,
        diffPath: retry.diffPath,
        evidence: retry.diff.evidence,
      };
    }
    if (current.meta.revision !== input.baseRevision) {
      throw new CodexDesignError(
        "revision_conflict",
        `Expected revision ${input.baseRevision}; current revision is ${current.meta.revision}`,
      );
    }
    if (current.workspace.directions.length >= 3) {
      throw new CodexDesignError("schema_invalid", "Web workspace cannot contain more than three directions");
    }
    if (current.workspace.directions.some(({ id }) => id === input.id)) {
      throw new CodexDesignError("schema_invalid", `Duplicate direction id: ${input.id}`);
    }

    const requiredNodeIds = current.nodes.map(({ id }) => id);
    const collectedNodeIds = new Set(collected.nodeIds);
    const missingNode = requiredNodeIds.find((id) => !collectedNodeIds.has(id));
    if (missingNode !== undefined) {
      throw new CodexDesignError(
        "unsupported_source",
        `Direction source is missing required stable node: ${missingNode}`,
      );
    }
    const beforeIntegrity = new Map<string, DirectionIntegrity>();
    for (const direction of current.workspace.directions) {
      beforeIntegrity.set(direction.id, await directionIntegrity(publication.objectDir, direction));
    }
    const nowDate = options.now?.() ?? new Date();
    if (!(nowDate instanceof Date) || !Number.isFinite(nowDate.getTime())) {
      throw new CodexDesignError("schema_invalid", "Direction import time is invalid");
    }
    const migratedWorkspace = migrateWorkspaceForMutation(current.workspace, input.baseRevision);
    const clone = await clonePublicationObject(
      publication.objectDir,
      publication.controlDir,
      publication.project,
    );
    newObjectDir = clone.objectDir;
    const stagingPaths = getProjectPaths(clone.objectDir);
    await copyDirectionSources(clone.objectDir, [collected]);

    const next = structuredClone(current);
    next.workspace = migratedWorkspace;
    const direction: DirectionDefinition = {
      id: input.id,
      name: input.name,
      status: "draft",
      sourcePath: `directions/${input.id}/source/index.html`,
      sourceHash: collected.sourceHash,
      artifactPath: `directions/${input.id}/canvas.html`,
      artifactHash: "0".repeat(64),
      revision: 0,
      adjustments: {},
    };
    next.workspace.directions.push(direction);
    const previousRequestPath = next.workspace.generation.status === "requested"
      ? next.workspace.generation.requestPath
      : undefined;
    next.workspace.generation = { status: "idle" };
    if (previousRequestPath !== undefined) {
      await removeFileIfPresent(path.join(stagingPaths.root, ...previousRequestPath.split("/")));
    }
    const now = nowDate.toISOString();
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

    const materializeWebProject = dependencies.materializeWebProject
      ?? (await import("./web-renderer.js")).materializeWebProject;
    const materialized = await materializeWebProject(clone.objectDir, next);
    const rendered = materialized.design;
    for (const existing of current.workspace.directions) {
      const expected = beforeIntegrity.get(existing.id)!;
      const actualDirection = rendered.workspace.directions.find(({ id }) => id === existing.id);
      const actual = actualDirection === undefined
        ? undefined
        : await directionIntegrity(clone.objectDir, actualDirection);
      if (actual === undefined || JSON.stringify(actual) !== JSON.stringify(expected)) {
        throw new CodexDesignError(
          "render_failed",
          `Adding ${input.id} changed existing direction bytes or hashes: ${existing.id}`,
        );
      }
    }
    const added = rendered.workspace.directions.find(({ id }) => id === input.id);
    if (!added) throw new CodexDesignError("render_failed", `Added direction did not render: ${input.id}`);

    const relativeDiffPath = addDirectionDiffRelativePath(operation.id, resultRevision);
    const evidence: WorkspaceOperationEvidence = {
      actor: options.actor,
      createdAt: now,
      resultRevision,
    };
    const diff = {
      operation,
      payloadHash,
      fromRevision: current.meta.revision,
      toRevision: resultRevision,
      directionRevision: added.revision,
      before: null,
      after: structuredClone(added),
      artifactHash: materialized.artifactHash,
      evidence,
    };
    const record: AppliedOperationRecord = {
      payloadHash,
      resultRevision,
      diffPath: relativeDiffPath,
      artifactHash: materialized.artifactHash,
      diffHash: canonicalHash(diff),
    };
    rendered.meta.appliedOperations[operation.id] = record;
    validateDesign(rendered);
    await writeJsonAtomic(stagingPaths.design, rendered);
    const stagingDiffPath = path.join(clone.objectDir, ...relativeDiffPath.split("/"));
    await writeJsonAtomic(stagingDiffPath, diff);
    await writePublicationManifest(clone.objectDir, publication.project, clone.publicationId);
    await validatePublicationObject(clone.objectDir, publication.project);
    await assertCollectedRootIdentity(collected, "final publication validation");
    await compareAndSwapPublicationPointer(projectDir, publication.target, clone.objectDir, lock);
    newObjectDir = undefined;
    return {
      revision: resultRevision,
      directionId: added.id,
      sourceHash: added.sourceHash,
      artifactHash: added.artifactHash,
      diffPath: path.join(path.resolve(projectDir), ...relativeDiffPath.split("/")),
      evidence,
    };
  } catch (error) {
    if (newObjectDir) await rm(newObjectDir, { recursive: true, force: true }).catch(() => undefined);
    throw error;
  } finally {
    await lock.release().catch(() => undefined);
  }
}

export async function addWebDirection(
  projectDir: string,
  input: AddWebDirectionInput,
  options: AddWebDirectionOptions,
): Promise<AddWebDirectionResult> {
  return addWebDirectionInternal(projectDir, input, options);
}

export interface ReviseWebDirectionInput {
  directionId: string;
  sourceDir: string;
  baseRevision: number;
}

export interface ReviseWebDirectionResult {
  revision: number;
  directionId: string;
  sourceHash: string;
  artifactHash: string;
  diffPath: string;
  evidence: WorkspaceOperationEvidence;
}

/**
 * Replace one direction's canonical source inside a new immutable publication.
 * The filesystem source is deliberately accepted only here, never in a generic
 * workspace operation, so the same confined import checks as add-direction apply.
 */
export async function reviseWebDirection(
  projectDir: string,
  input: ReviseWebDirectionInput,
  options: AddWebDirectionOptions,
): Promise<ReviseWebDirectionResult> {
  if (!DIRECTION_ID.test(input.directionId) || !Number.isInteger(input.baseRevision) || input.baseRevision < 0) {
    throw new CodexDesignError("schema_invalid", "Direction revision input is invalid");
  }
  if (!(["user", "codex", "system"] as const).includes(options.actor)) {
    throw new CodexDesignError("schema_invalid", "Direction revision actor is invalid");
  }
  const owner = `reviseWebDirection-${process.pid}-${randomUUID()}`;
  const lock = await acquireProjectOperationLock(projectDir, owner);
  let newObjectDir: string | undefined;
  try {
    const beforePaths = await assertProjectReady(projectDir);
    const publication = await resolveProjectPublication(projectDir);
    const current = validateDesign(await readJson(beforePaths.design));
    if (current.surface !== "web/app") {
      throw new CodexDesignError("unsupported_surface", `Direction revision cannot target ${current.surface}`);
    }
    if (current.meta.revision !== input.baseRevision) {
      throw new CodexDesignError(
        "revision_conflict",
        `Expected revision ${input.baseRevision}; current revision is ${current.meta.revision}`,
      );
    }
    const existing = current.workspace.directions.find(({ id }) => id === input.directionId);
    if (!existing) throw new CodexDesignError("unknown_target", `Unknown direction: ${input.directionId}`);
    if (existing.id !== current.workspace.selectedDirectionId) {
      throw new CodexDesignError("schema_invalid", "Only the selected direction can be revised");
    }
    const collected = await collectDirection({
      id: existing.id,
      name: existing.name,
      sourceDir: input.sourceDir,
    });
    const requiredNodeIds = current.nodes.map(({ id }) => id);
    const collectedNodeIds = new Set(collected.nodeIds);
    const missingNode = requiredNodeIds.find((id) => !collectedNodeIds.has(id));
    if (missingNode !== undefined) {
      throw new CodexDesignError(
        "unsupported_source",
        `Direction source is missing required stable node: ${missingNode}`,
      );
    }
    const resultRevision = input.baseRevision + 1;
    const operation = validateWorkspaceOperation({
      id: `revise-direction-${input.directionId}-r${resultRevision}`,
      op: "reviseDirection",
      target: input.directionId,
      value: { sourceHash: collected.sourceHash },
      baseRevision: input.baseRevision,
      expectedChange: `Revise canonical source for ${existing.name}`,
      verification: { regions: ["full-stage"], viewports: ["desktop", "mobile"] },
    }) as Extract<WorkspaceOperation, { op: "reviseDirection" }>;
    const payloadHash = canonicalHash(operation);
    const { readValidatedWorkspaceOperationRetry } = await import("./workspace-operations.js");
    const retry = await readValidatedWorkspaceOperationRetry(
      beforePaths.root,
      current,
      operation,
      payloadHash,
    );
    if (retry) {
      const after = retry.diff.after as Record<string, unknown> | null;
      if (
        after === null
        || after.id !== input.directionId
        || after.sourceHash !== collected.sourceHash
        || typeof after.artifactHash !== "string"
        || retry.diff.evidence === undefined
      ) {
        throw new CodexDesignError("schema_invalid", `Direction revision retry evidence is invalid: ${operation.id}`);
      }
      return {
        revision: retry.record.resultRevision,
        directionId: input.directionId,
        sourceHash: collected.sourceHash,
        artifactHash: after.artifactHash,
        diffPath: retry.diffPath,
        evidence: retry.diff.evidence,
      };
    }
    const beforeIntegrity = new Map<string, DirectionIntegrity>();
    for (const direction of current.workspace.directions) {
      beforeIntegrity.set(direction.id, await directionIntegrity(publication.objectDir, direction));
    }
    const nowDate = options.now?.() ?? new Date();
    if (!(nowDate instanceof Date) || !Number.isFinite(nowDate.getTime())) {
      throw new CodexDesignError("schema_invalid", "Direction revision time is invalid");
    }
    const migratedWorkspace = migrateWorkspaceForMutation(current.workspace, input.baseRevision);
    const clone = await clonePublicationObject(
      publication.objectDir,
      publication.controlDir,
      publication.project,
    );
    newObjectDir = clone.objectDir;
    const stagingPaths = getProjectPaths(clone.objectDir);
    const directionPaths = getDirectionPaths(clone.objectDir, input.directionId);
    await rm(directionPaths.sourceRoot, { recursive: true, force: true });
    await copyDirectionSources(clone.objectDir, [collected]);

    const next = structuredClone(current);
    next.workspace = migratedWorkspace;
    const revised = next.workspace.directions.find(({ id }) => id === input.directionId)!;
    const before = structuredClone(revised);
    revised.sourceHash = collected.sourceHash;
    revised.artifactHash = "0".repeat(64);
    revised.revision += 1;
    const previousRequestPath = next.workspace.generation.status === "requested"
      ? next.workspace.generation.requestPath
      : undefined;
    next.workspace.generation = { status: "idle" };
    if (previousRequestPath !== undefined) {
      await removeFileIfPresent(path.join(stagingPaths.root, ...previousRequestPath.split("/")));
    }
    const now = nowDate.toISOString();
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

    const { materializeWebProject } = await import("./web-renderer.js");
    const materialized = await materializeWebProject(clone.objectDir, next);
    const rendered = materialized.design;
    for (const direction of current.workspace.directions) {
      if (direction.id === input.directionId) continue;
      const expected = beforeIntegrity.get(direction.id)!;
      const actualDirection = rendered.workspace.directions.find(({ id }) => id === direction.id);
      const actual = actualDirection === undefined
        ? undefined
        : await directionIntegrity(clone.objectDir, actualDirection);
      if (actual === undefined || JSON.stringify(actual) !== JSON.stringify(expected)) {
        throw new CodexDesignError(
          "render_failed",
          `Revising ${input.directionId} changed another direction: ${direction.id}`,
        );
      }
    }
    const after = rendered.workspace.directions.find(({ id }) => id === input.directionId);
    if (!after) throw new CodexDesignError("render_failed", `Revised direction did not render: ${input.directionId}`);
    const relativeDiffPath = addDirectionDiffRelativePath(operation.id, resultRevision);
    const evidence: WorkspaceOperationEvidence = {
      actor: options.actor,
      createdAt: now,
      resultRevision,
    };
    const diff = {
      operation,
      payloadHash,
      fromRevision: current.meta.revision,
      toRevision: resultRevision,
      directionRevision: after.revision,
      before,
      after: structuredClone(after),
      artifactHash: materialized.artifactHash,
      evidence,
    };
    rendered.meta.appliedOperations[operation.id] = {
      payloadHash,
      resultRevision,
      diffPath: relativeDiffPath,
      artifactHash: materialized.artifactHash,
      diffHash: canonicalHash(diff),
    };
    validateDesign(rendered);
    await writeJsonAtomic(stagingPaths.design, rendered);
    await writeJsonAtomic(path.join(clone.objectDir, ...relativeDiffPath.split("/")), diff);
    await writePublicationManifest(clone.objectDir, publication.project, clone.publicationId);
    await validatePublicationObject(clone.objectDir, publication.project);
    await assertCollectedRootIdentity(collected, "final revision validation");
    await compareAndSwapPublicationPointer(projectDir, publication.target, clone.objectDir, lock);
    newObjectDir = undefined;
    return {
      revision: resultRevision,
      directionId: after.id,
      sourceHash: after.sourceHash,
      artifactHash: after.artifactHash,
      diffPath: path.join(path.resolve(projectDir), ...relativeDiffPath.split("/")),
      evidence,
    };
  } catch (error) {
    if (newObjectDir) await rm(newObjectDir, { recursive: true, force: true }).catch(() => undefined);
    throw error;
  } finally {
    await lock.release().catch(() => undefined);
  }
}

export async function initializeWebWorkspace(
  options: InitializeWebWorkspaceOptions,
): Promise<ProjectPaths> {
  validateDirectionInputs(options.directions);
  const canonicalSource = await realpath(path.resolve(options.sourceDir));
  const [imported, collected] = await Promise.all([
    importDesignSystem(canonicalSource),
    Promise.all(options.directions.map(collectDirection)),
  ]);
  const timestamp = (options.now ?? (() => new Date()))().toISOString();
  const targetPath = path.join(canonicalSource, "index.html");
  const targetBaseline: TargetBaseline = {
    schema: "codex-design.target-baseline",
    schemaVersion: CODEX_DESIGN_VERSION,
    targetPath,
    baselineHash: sha256(await readFile(targetPath)),
    capturedAt: timestamp,
  };
  const design = validateDesign(initialWebDesign(options.project, options.request, timestamp, collected));
  if (design.surface !== "web/app") {
    throw new CodexDesignError("schema_invalid", "Web workspace initializer produced the wrong surface");
  }
  const report = validateVerificationReport(initialWebReport(design.workspace.selectedDirectionId));

  return publishInitialProject(canonicalSource, options.project, async ({ objectDir, paths }) => {
    await Promise.all([
      mkdir(paths.operations, { recursive: true }),
      mkdir(paths.screenshots, { recursive: true }),
      mkdir(paths.assets, { recursive: true }),
      mkdir(paths.directions, { recursive: true }),
      mkdir(paths.comments, { recursive: true }),
      mkdir(paths.snapshots, { recursive: true }),
      mkdir(paths.handoff, { recursive: true }),
    ]);
    for (const asset of imported.tokens.assets) {
      const destination = path.join(objectDir, asset.outputPath);
      await mkdir(path.dirname(destination), { recursive: true });
      await copyFile(path.join(canonicalSource, asset.sourcePath), destination);
    }
    await copyDirectionSources(objectDir, collected);
    await writeJsonAtomic(paths.design, design);
    await writeJsonAtomic(paths.tokens, imported.tokens);
    await writeJsonAtomic(paths.components, imported.components);
    await writeJsonAtomic(paths.report, report);
    await writeJsonAtomic(paths.targetBaseline, targetBaseline);
    await writeTextAtomic(paths.request, `# Design Request\n\n${options.request}\n`);
    await Promise.all(collected.map((direction) => (
      assertCollectedRootIdentity(direction, "final initial publication validation")
    )));
  });
}

export interface GenerateReadiness {
  selected: boolean;
  feedbackReady: boolean;
  intentReady: boolean;
  gateReady: boolean;
  drifted: boolean;
  canGenerate: boolean;
  targetPath: string;
  baselineHash: string;
  currentHash: string | null;
  requestPath?: string;
  reason:
    | "ready"
    | "direction-not-selected"
    | "feedback-not-ready"
    | "intent-not-ready"
    | "gate-not-ready"
    | "target-drift"
    | "requested";
}

export interface CreateGenerateRequestOptions {
  targetPath: string;
  baseRevision: number;
  now?: () => Date;
}

export interface CreateGenerateRequestResult {
  idempotent: boolean;
  revision: number;
  requestPath: string;
  requestHash: string;
}

async function targetCurrentHash(baseline: TargetBaseline): Promise<string | null> {
  try {
    const stats = await lstat(baseline.targetPath);
    if (stats.isSymbolicLink() || !stats.isFile()) return null;
    if (await realpath(baseline.targetPath) !== baseline.targetPath) return null;
    return sha256(await readFile(baseline.targetPath));
  } catch {
    return null;
  }
}

function selectedWebDirection(design: Extract<DesignCxd, { surface: "web/app" }>) {
  const direction = design.workspace.directions.find(
    ({ id }) => id === design.workspace.selectedDirectionId,
  );
  if (!direction) throw new CodexDesignError("schema_invalid", "Selected direction is missing");
  return direction;
}

export async function getGenerateReadiness(projectDir: string): Promise<GenerateReadiness> {
  const paths = await assertProjectReady(projectDir);
  const design = validateDesign(await readJson(paths.design));
  if (design.surface !== "web/app") {
    throw new CodexDesignError("unsupported_surface", `Generate readiness cannot inspect ${design.surface}`);
  }
  const baseline = validateTargetBaseline(await readJson(paths.targetBaseline));
  const direction = selectedWebDirection(design);
  const selected = direction.status === "selected";
  const feedbackReady = design.workspace.comments.every(({ status }) => status === "resolved");
  const [gateReady, currentHash, intentRecord] = await Promise.all([
    isDesignGateCurrent(paths),
    targetCurrentHash(baseline),
    readVerificationIntentRecord(paths, design.meta.revision),
  ]);
  const intent = intentRecord?.intent;
  const intentReady = intent !== undefined
    && intent.project === design.meta.project
    && intent.projectRevision === design.meta.revision
    && intent.directionId === direction.id
    && intent.directionRevision === direction.revision
    && intent.sourceHash === direction.sourceHash
    && intent.artifactHash === direction.artifactHash;
  const drifted = currentHash === null || currentHash !== baseline.baselineHash;
  const requestPath = design.workspace.generation.status === "requested"
    ? design.workspace.generation.requestPath
    : undefined;
  const reason = requestPath !== undefined
    ? "requested"
    : !selected
      ? "direction-not-selected"
      : !feedbackReady
        ? "feedback-not-ready"
        : !intentReady
          ? "intent-not-ready"
          : !gateReady
            ? "gate-not-ready"
            : drifted
              ? "target-drift"
              : "ready";
  return {
    selected,
    feedbackReady,
    intentReady,
    gateReady,
    drifted,
    canGenerate: reason === "ready",
    targetPath: baseline.targetPath,
    baselineHash: baseline.baselineHash,
    currentHash,
    ...(requestPath === undefined ? {} : { requestPath }),
    reason,
  };
}

function latestBoundSnapshot(
  design: Extract<DesignCxd, { surface: "web/app" }>,
  direction: DirectionDefinition,
) {
  const snapshot = [...design.workspace.snapshots]
    .reverse()
    .find((candidate) => (
      candidate.directionId === direction.id
      && candidate.directionRevision === direction.revision
      && candidate.sourceHash === direction.sourceHash
      && candidate.artifactHash === direction.artifactHash
    ));
  return snapshot;
}

async function acceptedOperations(
  paths: ProjectPaths,
  design: Extract<DesignCxd, { surface: "web/app" }>,
): Promise<GenerateRequest["operations"]> {
  const entries = Object.entries(design.meta.appliedOperations)
    .sort(([, left], [, right]) => left.resultRevision - right.resultRevision);
  const output: GenerateRequest["operations"] = [];
  for (const [id, record] of entries) {
    const diffPath = path.join(paths.root, ...record.diffPath.split("/"));
    const actualHash = canonicalHash(await readJson(diffPath));
    if (actualHash !== record.diffHash) {
      throw new CodexDesignError("schema_invalid", `Operation diff hash mismatch: ${id}`);
    }
    output.push({ id, diffPath: record.diffPath, diffHash: actualHash });
  }
  return output;
}

export async function createGenerateRequest(
  projectDir: string,
  options: CreateGenerateRequestOptions,
): Promise<CreateGenerateRequestResult> {
  if (!Number.isInteger(options.baseRevision) || options.baseRevision < 0) {
    throw new CodexDesignError("schema_invalid", "Generate request baseRevision must be non-negative");
  }
  const requestedTarget = path.resolve(options.targetPath);
  const owner = `createGenerateRequest-${process.pid}-${randomUUID()}`;
  const lock = await acquireProjectOperationLock(projectDir, owner);
  let newObjectDir: string | undefined;
  try {
    const beforePaths = await assertProjectReady(projectDir);
    const publication = await resolveProjectPublication(projectDir);
    const design = validateDesign(await readJson(beforePaths.design));
    if (design.surface !== "web/app") {
      throw new CodexDesignError("unsupported_surface", `Generate request cannot use ${design.surface}`);
    }
    if (design.meta.revision !== options.baseRevision) {
      throw new CodexDesignError(
        "revision_conflict",
        `Expected revision ${options.baseRevision}, found ${design.meta.revision}`,
      );
    }
    const baseline = validateTargetBaseline(await readJson(beforePaths.targetBaseline));
    if (requestedTarget !== baseline.targetPath) {
      throw new CodexDesignError("schema_invalid", "Generate request target does not match the captured baseline");
    }
    const direction = selectedWebDirection(design);
    if (direction.status !== "selected") {
      throw new CodexDesignError("verification_failed", "Current direction must be selected before handoff");
    }
    if (design.workspace.comments.some(({ status }) => status !== "resolved")) {
      throw new CodexDesignError("verification_failed", "Actionable feedback blocks the current handoff");
    }
    const intent = (await readVerificationIntentRecord(beforePaths, design.meta.revision))?.intent;
    if (
      intent === undefined
      || intent.project !== design.meta.project
      || intent.projectRevision !== design.meta.revision
      || intent.directionId !== direction.id
      || intent.directionRevision !== direction.revision
      || intent.sourceHash !== direction.sourceHash
      || intent.artifactHash !== direction.artifactHash
    ) {
      throw new CodexDesignError("verification_failed", "Current verification intent is missing or stale");
    }
    try {
      await assertDesignGateReady(projectDir);
    } catch (error) {
      if (
        error instanceof CodexDesignError
        && (error.code === "schema_invalid" || error.code === "verification_failed")
      ) {
        throw new CodexDesignError("verification_failed", "Current design gate is not ready", error);
      }
      throw error;
    }
    const currentHash = await targetCurrentHash(baseline);
    if (currentHash === null || currentHash !== baseline.baselineHash) {
      throw new CodexDesignError("target_drift", "Target drift prevents generation request");
    }

    if (design.workspace.generation.status === "requested") {
      const existingPath = design.workspace.generation.requestPath;
      const existingAbsolute = path.join(beforePaths.root, ...existingPath.split("/"));
      const existing = validateGenerateRequest(await readJson(existingAbsolute));
      if (existing.target.path !== baseline.targetPath || existing.target.currentHash !== currentHash) {
        throw new CodexDesignError("target_drift", "Existing generation request no longer matches the target");
      }
      return {
        idempotent: true,
        revision: design.meta.revision,
        requestPath: existingPath,
        requestHash: sha256(await readFile(existingAbsolute)),
      };
    }

    const snapshot = latestBoundSnapshot(design, direction);
    const clone = await clonePublicationObject(
      publication.objectDir,
      publication.controlDir,
      publication.project,
    );
    newObjectDir = clone.objectDir;
    const paths = getProjectPaths(clone.objectDir);
    const requestPath = `handoff/generate-request-r${String(design.meta.revision).padStart(4, "0")}.json`;
    design.workspace.generation = { status: "requested", requestPath };
    await writeJsonAtomic(paths.design, design);

    const gate = validateDesignGate(await readJson(paths.designGate));
    const report = validateVerificationReport(await readJson(paths.report));
    const request: GenerateRequest = {
      schema: "codex-design.generate-request",
      schemaVersion: CODEX_DESIGN_VERSION,
      project: design.meta.project,
      projectRevision: design.meta.revision,
      createdAt: (options.now ?? (() => new Date()))().toISOString(),
      design: { path: "design.cxd.json", hash: sha256(await readFile(paths.design)) },
      target: {
        path: baseline.targetPath,
        baselineHash: baseline.baselineHash,
        currentHash,
      },
      direction: {
        id: direction.id,
        sourcePath: direction.sourcePath,
        sourceHash: direction.sourceHash,
        artifactPath: direction.artifactPath,
        artifactHash: direction.artifactHash,
      },
      gate: {
        status: "pass",
        path: "verification/design-gate.json",
        hash: sha256(await readFile(paths.designGate)),
      },
      report: {
        path: "verification/report.json",
        hash: sha256(await readFile(paths.report)),
      },
      ...(snapshot === undefined
        ? {}
        : {
            snapshot: {
              id: snapshot.id,
              path: snapshot.statePath,
              hash: snapshot.stateHash,
            },
          }),
      operations: await acceptedOperations(paths, design),
    };
    if (gate.status !== "pass" || report.status !== "pass") {
      throw new CodexDesignError("verification_failed", "Current gate or report is not passing");
    }
    validateGenerateRequest(request);
    const requestAbsolute = path.join(paths.root, ...requestPath.split("/"));
    await writeJsonAtomic(requestAbsolute, request);
    await writePublicationManifest(clone.objectDir, publication.project, clone.publicationId);
    await validatePublicationObject(clone.objectDir, publication.project);
    await compareAndSwapPublicationPointer(projectDir, publication.target, clone.objectDir, lock);
    newObjectDir = undefined;
    return {
      idempotent: false,
      revision: design.meta.revision,
      requestPath,
      requestHash: sha256(await readFile(requestAbsolute)),
    };
  } catch (error) {
    if (newObjectDir) await rm(newObjectDir, { recursive: true, force: true }).catch(() => undefined);
    throw error;
  } finally {
    await lock.release().catch(() => undefined);
  }
}

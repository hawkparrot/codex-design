import { randomUUID } from "node:crypto";
import {
  copyFile,
  lstat,
  mkdir,
  readFile,
  readdir,
  readlink,
  realpath,
  rename,
  rm,
  symlink,
} from "node:fs/promises";
import path from "node:path";
import { classifySurface } from "./classifier.js";
import { CodexDesignError } from "./errors.js";
import { sha256, writeJsonAtomic, writeTextAtomic } from "./fs.js";
import { importDesignSystem } from "./importer.js";
import { validateDesign, validateVerificationReport } from "./schema.js";
import type { DesignCxd, Surface, VerificationReport } from "./types.js";
import { CODEX_DESIGN_VERSION } from "./version.js";
import {
  validateGenerateRequest,
  validateVerificationIntent,
  validateWorkspaceSnapshot,
} from "./workspace-schema.js";
import type { VerificationIntent } from "./workspace-types.js";

export interface ProjectPaths {
  root: string;
  design: string;
  canvas: string;
  tokens: string;
  components: string;
  request: string;
  operations: string;
  verification: string;
  report: string;
  screenshots: string;
  assets: string;
  designGate: string;
  directions: string;
  comments: string;
  snapshots: string;
  handoff: string;
  targetBaseline: string;
}

export interface InitializeOptions {
  sourceDir: string;
  project: string;
  request: string;
  surface?: Surface;
  now?: () => Date;
}

interface PublicationEntry {
  path: string;
  type: "directory" | "file";
  hash?: string;
}

interface PublicationManifest {
  schema: "codex-design.publication";
  schemaVersion: typeof CODEX_DESIGN_VERSION;
  status: "complete";
  project: string;
  publicationId: string;
  inputDigest: string;
  entries: PublicationEntry[];
}

const COMPLETE_MANIFEST = ".codex-design-complete.json";

export function getProjectPaths(projectDir: string): ProjectPaths {
  return {
    root: projectDir,
    design: path.join(projectDir, "design.cxd.json"),
    canvas: path.join(projectDir, "canvas.html"),
    tokens: path.join(projectDir, "tokens.json"),
    components: path.join(projectDir, "components.json"),
    request: path.join(projectDir, "request.md"),
    operations: path.join(projectDir, "operations"),
    verification: path.join(projectDir, "verification"),
    report: path.join(projectDir, "verification", "report.json"),
    screenshots: path.join(projectDir, "verification", "screenshots"),
    assets: path.join(projectDir, "assets"),
    designGate: path.join(projectDir, "verification", "design-gate.json"),
    directions: path.join(projectDir, "directions"),
    comments: path.join(projectDir, "comments"),
    snapshots: path.join(projectDir, "snapshots"),
    handoff: path.join(projectDir, "handoff"),
    targetBaseline: path.join(projectDir, "target-baseline.json"),
  };
}

export function verificationIntentRelativePath(revision: number): string {
  if (!Number.isInteger(revision) || revision < 0) {
    throw invalidPublication(`Invalid verification intent revision: ${revision}`);
  }
  return `verification/intent-r${String(revision).padStart(4, "0")}.json`;
}

export async function readVerificationIntentRecord(
  paths: ProjectPaths,
  revision: number,
): Promise<{ path: string; intent: VerificationIntent } | undefined> {
  const relative = verificationIntentRelativePath(revision);
  const pathname = path.join(paths.root, ...relative.split("/"));
  try {
    const stats = await lstat(pathname);
    if (stats.isSymbolicLink() || !stats.isFile()) {
      throw invalidPublication(`Verification intent must be a regular file: ${relative}`);
    }
  } catch (error) {
    if (isErrno(error, "ENOENT")) return undefined;
    throw error;
  }
  try {
    return {
      path: relative,
      intent: validateVerificationIntent(JSON.parse(await readFile(pathname, "utf8"))),
    };
  } catch (error) {
    if (error instanceof SyntaxError) {
      throw invalidPublication(`Verification intent is not valid JSON: ${relative}`);
    }
    throw error;
  }
}

function invalidPublication(message: string): CodexDesignError {
  return new CodexDesignError("schema_invalid", message);
}

export function publicationObjectName(project: string, publicationId: string): string {
  return `.${project}.${publicationId}.object`;
}

function isPublicationId(value: string): boolean {
  return /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(
    value,
  );
}

function isPublicationObjectName(project: string, value: string): boolean {
  const prefix = `.${project}.`;
  if (!value.startsWith(prefix) || !value.endsWith(".object")) return false;
  const publicationId = value.slice(prefix.length, -".object".length);
  return isPublicationId(publicationId);
}

function publicationPath(root: string, relative: string): string {
  const segments = relative.split("/");
  if (
    relative.length === 0
    || path.posix.isAbsolute(relative)
    || segments.some((segment) => segment.length === 0 || segment === "." || segment === "..")
  ) {
    throw invalidPublication(`Invalid publication path: ${relative}`);
  }
  return path.join(root, ...segments);
}

async function collectPublicationEntries(
  root: string,
  relative = "",
): Promise<PublicationEntry[]> {
  const directory = relative ? publicationPath(root, relative) : root;
  const entries: PublicationEntry[] = [];
  for (const name of (await readdir(directory)).sort()) {
    if (!relative && name === COMPLETE_MANIFEST) continue;
    const childRelative = relative ? path.posix.join(relative, name) : name;
    const child = publicationPath(root, childRelative);
    const stats = await lstat(child);
    if (stats.isSymbolicLink()) {
      throw invalidPublication(`Publication object contains a symlink: ${childRelative}`);
    }
    if (stats.isDirectory()) {
      entries.push({ path: childRelative, type: "directory" });
      entries.push(...await collectPublicationEntries(root, childRelative));
      continue;
    }
    if (stats.isFile()) {
      entries.push({ path: childRelative, type: "file", hash: sha256(await readFile(child)) });
      continue;
    }
    throw invalidPublication(`Publication object contains an unsupported entry: ${childRelative}`);
  }
  return entries;
}

function parsePublicationManifest(value: unknown, project: string): PublicationManifest {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw invalidPublication("Missing complete publication manifest");
  }
  const candidate = value as Record<string, unknown>;
  if (
    candidate.schema !== "codex-design.publication"
    || candidate.schemaVersion !== CODEX_DESIGN_VERSION
    || candidate.status !== "complete"
    || candidate.project !== project
    || typeof candidate.publicationId !== "string"
    || !isPublicationId(candidate.publicationId)
    || typeof candidate.inputDigest !== "string"
    || !Array.isArray(candidate.entries)
  ) {
    throw invalidPublication("Invalid complete publication manifest");
  }
  const entries: PublicationEntry[] = candidate.entries.map((entry) => {
    if (typeof entry !== "object" || entry === null || Array.isArray(entry)) {
      throw invalidPublication("Invalid publication manifest entry");
    }
    const item = entry as Record<string, unknown>;
    if (
      typeof item.path !== "string"
      || (item.type !== "directory" && item.type !== "file")
      || (item.type === "file" && (typeof item.hash !== "string" || !/^[0-9a-f]{64}$/.test(item.hash)))
      || (item.type === "directory" && item.hash !== undefined)
    ) {
      throw invalidPublication("Invalid publication manifest entry");
    }
    publicationPath("/publication-root", item.path);
    return item.type === "file"
      ? { path: item.path, type: "file", hash: item.hash as string }
      : { path: item.path, type: "directory" };
  });
  if (new Set(entries.map((entry) => entry.path)).size !== entries.length) {
    throw invalidPublication("Duplicate publication manifest path");
  }
  if (!/^[0-9a-f]{64}$/.test(candidate.inputDigest)) {
    throw invalidPublication("Invalid publication input digest");
  }
  if (candidate.inputDigest !== sha256(JSON.stringify(entries))) {
    throw invalidPublication("Publication input digest mismatch");
  }
  return {
    schema: "codex-design.publication",
    schemaVersion: CODEX_DESIGN_VERSION,
    status: "complete",
    project,
    publicationId: candidate.publicationId,
    inputDigest: candidate.inputDigest,
    entries,
  };
}

async function requireRegularFile(pathname: string, label: string): Promise<void> {
  const stats = await lstat(pathname);
  if (stats.isSymbolicLink() || !stats.isFile()) {
    throw invalidPublication(`Project ${label} must be a regular file: ${pathname}`);
  }
}

async function requireRealDirectory(pathname: string, label: string): Promise<void> {
  const stats = await lstat(pathname);
  if (stats.isSymbolicLink() || !stats.isDirectory()) {
    throw invalidPublication(`Project ${label} must be a real directory: ${pathname}`);
  }
}

async function validateProjectContract(objectDir: string, project: string): Promise<void> {
  const paths = getProjectPaths(objectDir);
  await Promise.all([
    requireRegularFile(paths.design, "design"),
    requireRegularFile(paths.tokens, "tokens"),
    requireRegularFile(paths.components, "components"),
    requireRegularFile(paths.request, "request"),
    requireRegularFile(paths.report, "verification report"),
    requireRealDirectory(paths.operations, "operations"),
    requireRealDirectory(paths.verification, "verification"),
    requireRealDirectory(paths.screenshots, "screenshot evidence"),
    requireRealDirectory(paths.assets, "assets"),
  ]);

  try {
    const design = validateDesign(JSON.parse(await readFile(paths.design, "utf8")));
    if (design.meta.project !== project) {
      throw invalidPublication(`Design project does not match publication: ${project}`);
    }
    const report = validateVerificationReport(JSON.parse(await readFile(paths.report, "utf8")));
    if (report.surface !== design.surface) {
      throw invalidPublication(`Verification surface does not match design: ${report.surface}`);
    }
    if (design.surface === "web/app") {
      await Promise.all([
        requireRealDirectory(paths.directions, "directions"),
        requireRealDirectory(paths.comments, "comments"),
        requireRealDirectory(paths.snapshots, "snapshots"),
        requireRealDirectory(paths.handoff, "handoff"),
        requireRegularFile(paths.targetBaseline, "target baseline"),
      ]);
      const baseline = JSON.parse(await readFile(paths.targetBaseline, "utf8")) as Record<string, unknown>;
      if (
        baseline.schema !== "codex-design.target-baseline"
        || baseline.schemaVersion !== CODEX_DESIGN_VERSION
        || typeof baseline.targetPath !== "string"
        || !path.isAbsolute(baseline.targetPath)
        || typeof baseline.baselineHash !== "string"
        || !/^[a-f0-9]{64}$/.test(baseline.baselineHash)
        || typeof baseline.capturedAt !== "string"
      ) {
        throw invalidPublication("Project target baseline is invalid");
      }
      for (const direction of design.workspace.directions) {
        const directionRoot = path.join(paths.root, "directions", direction.id);
        await requireRealDirectory(directionRoot, `direction ${direction.id}`);
        await requireRealDirectory(path.join(directionRoot, "source"), `direction ${direction.id} source`);
        await requireRegularFile(
          path.join(paths.root, ...direction.sourcePath.split("/")),
          `direction ${direction.id} source index`,
        );
      }
      for (const snapshot of design.workspace.snapshots) {
        const snapshotPath = path.join(paths.root, ...snapshot.statePath.split("/"));
        await requireRegularFile(snapshotPath, `snapshot ${snapshot.id}`);
        const bytes = await readFile(snapshotPath);
        if (sha256(bytes) !== snapshot.stateHash) {
          throw invalidPublication(`Snapshot hash does not match record: ${snapshot.id}`);
        }
        const state = validateWorkspaceSnapshot(JSON.parse(bytes.toString("utf8")));
        if (
          state.id !== snapshot.id
          || state.project !== design.meta.project
          || state.projectRevision !== snapshot.projectRevision
          || state.directionId !== snapshot.directionId
          || state.directionRevision !== snapshot.directionRevision
          || state.direction.sourceHash !== snapshot.sourceHash
          || state.direction.artifactHash !== snapshot.artifactHash
        ) {
          throw invalidPublication(`Snapshot state does not match record: ${snapshot.id}`);
        }
      }
      if (design.workspace.generation.status === "requested") {
        const expectedRequestPath = `handoff/generate-request-r${String(design.meta.revision).padStart(4, "0")}.json`;
        if (design.workspace.generation.requestPath !== expectedRequestPath) {
          throw invalidPublication("Generate request path does not match the current revision");
        }
        const requestPath = path.join(paths.root, ...expectedRequestPath.split("/"));
        await requireRegularFile(requestPath, "generate request");
        const request = validateGenerateRequest(JSON.parse(await readFile(requestPath, "utf8")));
        const selected = design.workspace.directions.find(
          ({ id }) => id === design.workspace.selectedDirectionId,
        );
        const snapshot = request.snapshot === undefined
          ? undefined
          : design.workspace.snapshots.find(({ id }) => id === request.snapshot?.id);
        if (
          !selected
          || request.project !== design.meta.project
          || request.projectRevision !== design.meta.revision
          || request.design.hash !== sha256(await readFile(paths.design))
          || request.target.path !== baseline.targetPath
          || request.target.baselineHash !== baseline.baselineHash
          || request.direction.id !== selected.id
          || request.direction.sourcePath !== selected.sourcePath
          || request.direction.sourceHash !== selected.sourceHash
          || request.direction.artifactPath !== selected.artifactPath
          || request.direction.artifactHash !== selected.artifactHash
          || request.gate.hash !== sha256(await readFile(paths.designGate))
          || request.report.hash !== sha256(await readFile(paths.report))
          || (request.snapshot !== undefined && (
            !snapshot
            || request.snapshot.path !== snapshot.statePath
            || request.snapshot.hash !== snapshot.stateHash
          ))
          || request.operations.length !== Object.keys(design.meta.appliedOperations).length
          || request.operations.some((operation) => {
            const record = design.meta.appliedOperations[operation.id];
            return !record
              || operation.diffPath !== record.diffPath
              || operation.diffHash !== record.diffHash;
          })
        ) {
          throw invalidPublication("Generate request does not bind the current selected project state");
        }
      }
    }
    for (const [pathname, label] of [
      [paths.tokens, "tokens"],
      [paths.components, "components"],
    ] as const) {
      const parsed = JSON.parse(await readFile(pathname, "utf8")) as unknown;
      if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
        throw invalidPublication(`Project ${label} manifest must be an object: ${pathname}`);
      }
      const candidate = parsed as Record<string, unknown>;
      if (candidate.schemaVersion !== CODEX_DESIGN_VERSION) {
        throw invalidPublication(`Project ${label} schema version is unsupported: ${pathname}`);
      }
    }
  } catch (error) {
    if (error instanceof CodexDesignError) throw error;
    throw invalidPublication(`Project protocol files are invalid: ${objectDir}`);
  }
}

async function readPublicationManifestFile(
  objectDir: string,
  project: string,
): Promise<PublicationManifest> {
  const pathname = path.join(objectDir, COMPLETE_MANIFEST);
  await requireRegularFile(pathname, "complete manifest");
  try {
    return parsePublicationManifest(JSON.parse(await readFile(pathname, "utf8")), project);
  } catch (error) {
    if (error instanceof CodexDesignError) throw error;
    throw invalidPublication(`Missing or unreadable complete manifest: ${objectDir}`);
  }
}

export async function validatePublicationObject(
  objectDir: string,
  project: string,
): Promise<PublicationManifest> {
  const stats = await lstat(objectDir);
  if (stats.isSymbolicLink() || !stats.isDirectory()) {
    throw invalidPublication(`Invalid publication object: ${objectDir}`);
  }
  const manifest = await readPublicationManifestFile(objectDir, project);
  const actual = await collectPublicationEntries(objectDir);
  if (JSON.stringify(actual) !== JSON.stringify(manifest.entries)) {
    throw invalidPublication(`Publication tree does not match its complete manifest: ${objectDir}`);
  }
  await validateProjectContract(objectDir, project);
  return manifest;
}

export async function writePublicationManifest(
  objectDir: string,
  project: string,
  publicationId: string,
): Promise<void> {
  await validateProjectContract(objectDir, project);
  const entries = await collectPublicationEntries(objectDir);
  const manifest: PublicationManifest = {
    schema: "codex-design.publication",
    schemaVersion: CODEX_DESIGN_VERSION,
    status: "complete",
    project,
    publicationId,
    inputDigest: sha256(JSON.stringify(entries)),
    entries,
  };
  await writeJsonAtomic(path.join(objectDir, COMPLETE_MANIFEST), manifest);
  await validatePublicationObject(objectDir, project);
}

interface ResolvedPublication {
  requested: string;
  project: string;
  target: string;
  objectDir: string;
}

async function resolvePublication(projectDir: string): Promise<ResolvedPublication> {
  const requested = path.resolve(projectDir);
  const project = path.basename(requested);
  const controlDir = path.dirname(requested);
  const controlStats = await lstat(controlDir);
  if (controlStats.isSymbolicLink() || !controlStats.isDirectory()) {
    throw invalidPublication(`Invalid project control directory: ${controlDir}`);
  }
  const finalStats = await lstat(requested);
  if (!finalStats.isSymbolicLink()) {
    throw invalidPublication(`Project is not an atomic publication pointer: ${requested}`);
  }
  const target = await readlink(requested);
  if (target !== path.basename(target) || !isPublicationObjectName(project, target)) {
    throw invalidPublication(`Project publication pointer escapes its control directory: ${requested}`);
  }
  const canonicalControl = await realpath(controlDir);
  const objectDir = await realpath(path.join(controlDir, target));
  if (path.dirname(objectDir) !== canonicalControl || path.basename(objectDir) !== target) {
    throw invalidPublication(`Project publication object escapes its control directory: ${requested}`);
  }
  return { requested, project, target, objectDir };
}

export async function assertProjectReady(projectDir: string): Promise<ProjectPaths> {
  try {
    const publication = await resolvePublication(projectDir);
    const manifest = await validatePublicationObject(publication.objectDir, publication.project);
    if (publication.target !== publicationObjectName(publication.project, manifest.publicationId)) {
      throw invalidPublication(`Project pointer and publication id disagree: ${publication.requested}`);
    }
    return getProjectPaths(publication.requested);
  } catch (error) {
    if (error instanceof CodexDesignError) throw error;
    throw invalidPublication(`Project is not ready: ${path.resolve(projectDir)}`);
  }
}

export async function commitProjectTree(projectDir: string): Promise<ProjectPaths> {
  try {
    const publication = await resolvePublication(projectDir);
    const previous = await readPublicationManifestFile(
      publication.objectDir,
      publication.project,
    );
    if (publication.target !== publicationObjectName(publication.project, previous.publicationId)) {
      throw invalidPublication(`Project pointer and publication id disagree: ${publication.requested}`);
    }
    await writePublicationManifest(
      publication.objectDir,
      publication.project,
      previous.publicationId,
    );
    return await assertProjectReady(publication.requested);
  } catch (error) {
    if (error instanceof CodexDesignError) throw error;
    throw invalidPublication(`Project tree could not be committed: ${path.resolve(projectDir)}`);
  }
}

function initialDesign(project: string, request: string, now: string): DesignCxd {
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
    surface: "animation-demo",
    contract: {
      primarySubject: "student learning report sheet",
      compositionIntent: "a tactile report remains the dominant subject across every beat",
      referenceRole: "none",
      handoffTarget: "self-contained-html",
    },
    tokens: { manifest: "tokens.json" },
    frames: [{ id: "stage.main", type: "stage", aspectRatio: "16:9" }],
    nodes: [
      {
        id: "hero.eyebrow",
        type: "text",
        frame: "stage.main",
        text: "CODEX DESIGN / FIELD NOTE 01",
        role: "eyebrow",
        bindings: { color: "color.accent" },
        dom: { selector: "[data-cxd-node='hero.eyebrow']" },
      },
      {
        id: "hero.title",
        type: "text",
        frame: "stage.main",
        text: request,
        role: "beat-headline",
        bindings: { color: "color.text", fontSize: "type.display" },
        dom: { selector: "[data-cxd-node='hero.title']" },
      },
      {
        id: "report.sheet",
        type: "beat-subject",
        frame: "stage.main",
        role: "persistent-subject",
        className: "report-sheet",
        dom: { selector: "[data-cxd-node='report.sheet']" },
      },
      {
        id: "report.summary",
        type: "text",
        frame: "stage.main",
        text: "Signals become priorities the teacher can act on.",
        role: "dense-copy",
        bindings: { color: "color.text", fontSize: "type.body" },
        dom: { selector: "[data-cxd-node='report.summary']" },
      },
    ],
    animation: {
      durationMs: 18_000,
      qaHooks: {
        setStep: "window.setDemoStep",
        play: "window.playDemo",
        pause: "window.pauseDemo",
        replay: "window.replayDemo",
      },
      beats: [
        {
          id: "beat.poster",
          timeMs: 0,
          durationMs: 4_500,
          label: "Poster",
          state: "blank report waits on the desk",
        },
        {
          id: "beat.evidence",
          timeMs: 4_500,
          durationMs: 4_500,
          label: "Evidence",
          state: "classroom signals enter the report",
        },
        {
          id: "beat.fold",
          timeMs: 9_000,
          durationMs: 4_500,
          label: "Diagnosis",
          state: "the report reveals grouped patterns",
        },
        {
          id: "beat.final",
          timeMs: 13_500,
          durationMs: 4_500,
          label: "Priority",
          state: "teacher priorities become visible",
        },
      ],
    },
    references: [],
    verification: { status: "not-run", report: "verification/report.json" },
  };
}

function initialReport(): VerificationReport {
  return {
    schemaVersion: CODEX_DESIGN_VERSION,
    surface: "animation-demo",
    projectRevision: 0,
    artifactHash: "0".repeat(64),
    status: "not-run",
    blocking: [],
    warnings: [],
    evidence: {
      artifact: "canvas.html",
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

function isErrno(error: unknown, code: string): boolean {
  return typeof error === "object"
    && error !== null
    && "code" in error
    && error.code === code;
}

function projectExists(projectDir: string): CodexDesignError {
  return new CodexDesignError("project_exists", `Project already exists: ${projectDir}`);
}

async function resolveControlDirectory(sourceDir: string): Promise<string | undefined> {
  const requested = path.join(sourceDir, ".codex-design");
  let stats;
  try {
    stats = await lstat(requested);
  } catch (error) {
    if (isErrno(error, "ENOENT")) return undefined;
    throw error;
  }

  if (stats.isSymbolicLink() || !stats.isDirectory()) {
    throw new CodexDesignError(
      "schema_invalid",
      `Invalid control directory: ${requested}`,
    );
  }

  const canonical = await realpath(requested);
  if (path.dirname(canonical) !== sourceDir || path.basename(canonical) !== ".codex-design") {
    throw new CodexDesignError(
      "schema_invalid",
      `Control directory escapes the source root: ${requested}`,
    );
  }
  return canonical;
}

async function ensureControlDirectory(sourceDir: string): Promise<string> {
  const existing = await resolveControlDirectory(sourceDir);
  if (existing) return existing;

  const requested = path.join(sourceDir, ".codex-design");
  try {
    await mkdir(requested);
  } catch (error) {
    if (!isErrno(error, "EEXIST")) throw error;
  }

  const created = await resolveControlDirectory(sourceDir);
  if (!created) {
    throw new CodexDesignError("schema_invalid", `Unable to create control directory: ${requested}`);
  }
  return created;
}

async function pathEntryExists(pathname: string): Promise<boolean> {
  try {
    await lstat(pathname);
    return true;
  } catch (error) {
    if (isErrno(error, "ENOENT")) return false;
    throw error;
  }
}

async function createOwnedObject(
  controlDir: string,
  project: string,
): Promise<{ objectDir: string; publicationId: string }> {
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const publicationId = randomUUID();
    const objectDir = path.join(controlDir, publicationObjectName(project, publicationId));
    try {
      await mkdir(objectDir);
      return { objectDir, publicationId };
    } catch (error) {
      if (!isErrno(error, "EEXIST")) throw error;
    }
  }
  throw new CodexDesignError("schema_invalid", `Unable to reserve publication object for ${project}`);
}

async function publishProject(objectDir: string, projectDir: string): Promise<void> {
  try {
    await symlink(path.basename(objectDir), projectDir, "dir");
  } catch (error) {
    if (isErrno(error, "EEXIST")) throw projectExists(projectDir);
    throw error;
  }
}

function assertProjectSlug(project: string): void {
  if (!/^[a-z0-9][a-z0-9-]*$/.test(project)) {
    throw new CodexDesignError("schema_invalid", `Invalid project slug: ${project}`);
  }
}

export interface InitialPublicationContext {
  sourceDir: string;
  objectDir: string;
  paths: ProjectPaths;
}

export async function publishInitialProject(
  requestedSourceDir: string,
  project: string,
  populate: (context: InitialPublicationContext) => Promise<void>,
): Promise<ProjectPaths> {
  const sourceDir = await realpath(path.resolve(requestedSourceDir));
  assertProjectSlug(project);
  await resolveControlDirectory(sourceDir);
  const controlDir = await ensureControlDirectory(sourceDir);
  const projectDir = path.join(controlDir, project);
  if (await pathEntryExists(projectDir)) throw projectExists(projectDir);
  const { objectDir, publicationId } = await createOwnedObject(controlDir, project);
  const paths = getProjectPaths(objectDir);
  let complete = false;
  try {
    await populate({ sourceDir, objectDir, paths });
    await resolveControlDirectory(sourceDir);
    await writePublicationManifest(objectDir, project, publicationId);
    complete = true;
    await publishProject(objectDir, projectDir);
    await assertProjectReady(projectDir);
  } finally {
    if (!complete) await rm(objectDir, { recursive: true, force: true });
  }
  return getProjectPaths(projectDir);
}

export async function initializeProject(options: InitializeOptions): Promise<ProjectPaths> {
  const sourceDir = await realpath(path.resolve(options.sourceDir));
  assertProjectSlug(options.project);

  const surface = options.surface ?? classifySurface(options.request).surface;
  if (surface !== "animation-demo") {
    throw new CodexDesignError("unsupported_surface", `This slice cannot initialize ${surface}`);
  }

  const imported = await importDesignSystem(sourceDir);
  const timestamp = (options.now ?? (() => new Date()))().toISOString();
  const design = validateDesign(initialDesign(options.project, options.request, timestamp));
  const report = validateVerificationReport(initialReport());

  return publishInitialProject(sourceDir, options.project, async ({ objectDir, paths: stagingPaths }) => {
    await mkdir(stagingPaths.operations, { recursive: true });
    await mkdir(stagingPaths.screenshots, { recursive: true });
    await mkdir(stagingPaths.assets, { recursive: true });
    for (const asset of imported.tokens.assets) {
      const destination = path.join(objectDir, asset.outputPath);
      await mkdir(path.dirname(destination), { recursive: true });
      await copyFile(path.join(sourceDir, asset.sourcePath), destination);
    }
    await writeJsonAtomic(stagingPaths.design, design);
    await writeJsonAtomic(stagingPaths.tokens, imported.tokens);
    await writeJsonAtomic(stagingPaths.components, imported.components);
    await writeJsonAtomic(stagingPaths.report, report);
    await writeTextAtomic(stagingPaths.request, `# Design Request\n\n${options.request}\n`);
  });
}

export interface ResolvedProjectPublication {
  requested: string;
  project: string;
  controlDir: string;
  target: string;
  objectDir: string;
}

export interface ProjectRuntimePaths {
  root: string;
  watchers: string;
}

export async function resolveProjectPublication(
  projectDir: string,
): Promise<ResolvedProjectPublication> {
  const publication = await resolvePublication(projectDir);
  return {
    requested: publication.requested,
    project: publication.project,
    controlDir: path.dirname(publication.requested),
    target: publication.target,
    objectDir: publication.objectDir,
  };
}

export async function resolveProjectRuntimePaths(
  projectDir: string,
): Promise<ProjectRuntimePaths> {
  const publication = await resolveProjectPublication(projectDir);
  if (!/^[a-z0-9][a-z0-9-]*$/.test(publication.project)) {
    throw invalidPublication(`Invalid project slug for runtime state: ${publication.project}`);
  }
  const controlDir = await realpath(publication.controlDir);
  const root = path.join(controlDir, `.${publication.project}.runtime`);
  if (path.dirname(root) !== controlDir) {
    throw invalidPublication(`Project runtime path escapes its control directory: ${root}`);
  }
  return { root, watchers: path.join(root, "watchers") };
}

export interface ProjectLockHandle {
  release(): Promise<void>;
}

const activeProjectLocks = new WeakMap<ProjectLockHandle, string>();

export async function acquireProjectOperationLock(
  projectDir: string,
  owner: string,
  options: { maxAttempts?: number; delayMs?: number } = {},
): Promise<ProjectLockHandle> {
  const publication = await resolveProjectPublication(projectDir);
  const lockDir = path.join(publication.controlDir, `.${publication.project}.operations.lock`);
  const maxAttempts = options.maxAttempts ?? 40;
  const delayMs = options.delayMs ?? 50;
  let lastError: unknown;
  for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
    try {
      await mkdir(lockDir, { recursive: false });
      try {
        await writeJsonAtomic(path.join(lockDir, "owner.json"), {
          owner,
          startedAt: new Date().toISOString(),
        });
      } catch (error) {
        await rm(lockDir, { recursive: true, force: true }).catch(() => undefined);
        throw error;
      }
      let released = false;
      const handle: ProjectLockHandle = {
        release: async () => {
          if (released) return;
          await rm(lockDir, { recursive: true, force: true });
          released = true;
          activeProjectLocks.delete(handle);
        },
      };
      activeProjectLocks.set(handle, publication.requested);
      return handle;
    } catch (error) {
      lastError = error;
      if (isErrno(error, "EEXIST")) {
        await new Promise((resolve) => setTimeout(resolve, delayMs));
        continue;
      }
      throw error;
    }
  }
  throw new CodexDesignError(
    "revision_conflict",
    `Unable to acquire project operation lock: ${lockDir}`,
    lastError,
  );
}

async function deepCopyRegularTree(source: string, destination: string): Promise<void> {
  for (const name of (await readdir(source)).sort()) {
    if (name === COMPLETE_MANIFEST) continue;
    const srcPath = path.join(source, name);
    const dstPath = path.join(destination, name);
    const stats = await lstat(srcPath);
    if (stats.isSymbolicLink()) {
      throw invalidPublication(`Source publication contains a symlink: ${name}`);
    }
    if (stats.isDirectory()) {
      await mkdir(dstPath, { recursive: true });
      await deepCopyRegularTree(srcPath, dstPath);
      continue;
    }
    if (stats.isFile()) {
      await copyFile(srcPath, dstPath);
      continue;
    }
    throw invalidPublication(`Source publication contains an unsupported entry: ${name}`);
  }
}

export async function clonePublicationObject(
  sourceObjectDir: string,
  controlDir: string,
  project: string,
): Promise<{ objectDir: string; publicationId: string }> {
  const { objectDir, publicationId } = await createOwnedObject(controlDir, project);
  let complete = false;
  try {
    await deepCopyRegularTree(sourceObjectDir, objectDir);
    complete = true;
    return { objectDir, publicationId };
  } finally {
    if (!complete) {
      await rm(objectDir, { recursive: true, force: true });
    }
  }
}

export async function compareAndSwapPublicationPointer(
  projectDir: string,
  expectedTarget: string,
  newObjectDir: string,
  lock: ProjectLockHandle,
  options: { beforePointerSwap?: () => Promise<void> } = {},
): Promise<void> {
  const requested = path.resolve(projectDir);
  const controlDir = path.dirname(requested);
  const project = path.basename(requested);
  if (activeProjectLocks.get(lock) !== requested) {
    throw invalidPublication(`Publication swap requires the active project lock: ${requested}`);
  }
  const currentStats = await lstat(requested);
  if (!currentStats.isSymbolicLink()) {
    throw invalidPublication(`Project publication pointer is not a symlink: ${requested}`);
  }
  const actualTarget = await readlink(requested);
  if (actualTarget !== expectedTarget) {
    throw new CodexDesignError(
      "revision_conflict",
      `Publication pointer changed during operation: expected ${expectedTarget}, found ${actualTarget}`,
    );
  }
  const newTarget = path.basename(newObjectDir);
  if (!isPublicationObjectName(project, newTarget)) {
    throw invalidPublication(`Invalid new publication object: ${newTarget}`);
  }
  let canonicalControl: string;
  let canonicalNewObject: string;
  try {
    canonicalControl = await realpath(controlDir);
    canonicalNewObject = await realpath(newObjectDir);
  } catch {
    throw invalidPublication(`New publication object does not exist: ${newObjectDir}`);
  }
  if (
    path.dirname(canonicalNewObject) !== canonicalControl
    || path.basename(canonicalNewObject) !== newTarget
  ) {
    throw invalidPublication(`New publication object is not a canonical sibling: ${newObjectDir}`);
  }
  const manifest = await validatePublicationObject(canonicalNewObject, project);
  if (newTarget !== publicationObjectName(project, manifest.publicationId)) {
    throw invalidPublication(`New publication object identity does not match: ${newObjectDir}`);
  }
  const tempLink = path.join(controlDir, `.${project}.${randomUUID()}.tmp`);
  try {
    await symlink(newTarget, tempLink, "dir");
    await options.beforePointerSwap?.();
    const finalTarget = await readlink(requested);
    if (finalTarget !== expectedTarget) {
      throw new CodexDesignError(
        "revision_conflict",
        `Publication pointer changed before swap: expected ${expectedTarget}, found ${finalTarget}`,
      );
    }
    await rename(tempLink, requested);
  } catch (error) {
    try {
      await rm(tempLink, { recursive: true, force: true });
    } catch {
      // Never mask the original publication error.
    }
    throw error;
  }
}

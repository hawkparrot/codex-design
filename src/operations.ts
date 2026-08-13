import { randomUUID } from "node:crypto";
import path from "node:path";
import { mkdir, rm } from "node:fs/promises";
import { CodexDesignError } from "./errors.js";
import {
  canonicalHash,
  readJson,
  removeFileIfPresent,
  sha256,
  writeJsonAtomic,
  writeTextAtomic,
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
import { renderHtml, validateLocalAssets, validateTokenManifest } from "./renderer.js";
import { assertAnimationContract } from "./render-template.js";
import { validateDesign, validateOperation, validateVerificationReport } from "./schema.js";
import {
  STYLE_BINDING_PROPERTIES,
  type AppliedOperationRecord,
  type DesignCxd,
  type Operation,
  type TokenManifest,
  type VerificationReport,
} from "./types.js";
import { CODEX_DESIGN_VERSION } from "./version.js";
import {
  applyWorkspaceOperation,
  type ApplyWorkspaceOperationOptions,
} from "./workspace-operations.js";

export interface PatchResult {
  applied: boolean;
  idempotent: boolean;
  revision: number;
  diffPath: string;
  artifactHash: string;
}

const WORKSPACE_OPERATION_NAMES = new Set([
  "selectDirection",
  "setDirectionStatus",
  "addComment",
  "claimComment",
  "releaseComment",
  "requestCommentInput",
  "reopenComment",
  "resolveComment",
  "adjustNode",
  "createSnapshot",
  "rollbackSnapshot",
  "requestGeneration",
]);

function isWorkspaceOperationInput(input: unknown): boolean {
  return typeof input === "object"
    && input !== null
    && !Array.isArray(input)
    && typeof (input as { op?: unknown }).op === "string"
    && WORKSPACE_OPERATION_NAMES.has((input as { op: string }).op);
}

const STYLE_PROPERTY_ALLOWLIST = new Set<string>(STYLE_BINDING_PROPERTIES);

const RENDERED_TEXT_TARGETS = new Set([
  "hero.eyebrow",
  "hero.title",
  "report.summary",
]);

const RENDERED_STYLE_TARGETS = new Set([
  "hero.eyebrow",
  "hero.title",
  "report.sheet",
  "report.summary",
]);

const CLASS_STRING_PATTERN = /^[A-Za-z0-9_-]+(?:\s+[A-Za-z0-9_-]+)*$/;
const MAX_CLASS_STRING_LENGTH = 255;
const MAX_CLASS_TOKEN_COUNT = 16;

function findNode(design: DesignCxd, target: string): DesignCxd["nodes"][number] {
  const node = design.nodes.find((entry) => entry.id === target);
  if (!node) throw new CodexDesignError("unknown_target", `Unknown node: ${target}`);
  return node;
}

function targetSnapshot(design: DesignCxd, operation: Operation): unknown {
  if (operation.op === "setTiming") {
    const beat = design.animation?.beats.find((entry) => entry.id === operation.target);
    return structuredClone(beat);
  }
  return structuredClone(findNode(design, operation.target));
}

function notRunReport(design: DesignCxd, artifactHash: string): VerificationReport {
  return validateVerificationReport({
    schemaVersion: CODEX_DESIGN_VERSION,
    surface: "animation-demo",
    projectRevision: design.meta.revision,
    artifactHash,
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
      referenceRole: design.contract.referenceRole,
    },
    nextAction: "patch",
  });
}

function mutateDesign(design: DesignCxd, operation: Operation, tokens: TokenManifest): void {
  if (operation.op === "setTiming") {
    const beat = design.animation?.beats.find((entry) => entry.id === operation.target);
    if (!beat) throw new CodexDesignError("unknown_target", `Unknown beat: ${operation.target}`);
    if (operation.path === "timeMs") beat.timeMs = operation.value;
    else if (operation.path === "durationMs") beat.durationMs = operation.value;
    assertAnimationContract(design);
    return;
  }

  const node = findNode(design, operation.target);
  if (operation.op === "setText") {
    if (node.type !== "text" || !RENDERED_TEXT_TARGETS.has(operation.target)) {
      throw new CodexDesignError(
        "schema_invalid",
        `setText cannot target unsupported node ${operation.target}`,
      );
    }
    node.text = operation.value;
  } else if (operation.op === "setClass") {
    const classTokens = operation.value.split(/\s+/);
    if (
      !RENDERED_STYLE_TARGETS.has(operation.target)
      || operation.value.length > MAX_CLASS_STRING_LENGTH
      || classTokens.length > MAX_CLASS_TOKEN_COUNT
      || !CLASS_STRING_PATTERN.test(operation.value)
    ) {
      throw new CodexDesignError("schema_invalid", `Invalid class string: ${operation.value}`);
    }
    node.className = operation.value;
  } else if (operation.op === "setStyleToken") {
    const property = operation.path;
    if (
      !RENDERED_STYLE_TARGETS.has(operation.target)
      || !STYLE_PROPERTY_ALLOWLIST.has(property)
    ) {
      throw new CodexDesignError("schema_invalid", `Forbidden style property: ${property}`);
    }
    const token = operation.value;
    if (!Object.hasOwn(tokens.values, token)) {
      throw new CodexDesignError("unknown_token", `Unknown token: ${token}`);
    }
    node.bindings = { ...(node.bindings ?? {}), [property]: token };
  }
}

function immutableDiffRelativePath(operationId: string, revision: number): string {
  return path.posix.join(
    "operations",
    `r${String(revision).padStart(4, "0")}-${operationId}.json`,
  );
}

function immutableDiffPath(
  projectRoot: string,
  operation: Operation,
  record: AppliedOperationRecord,
): string {
  const expected = immutableDiffRelativePath(operation.id, record.resultRevision);
  if (record.diffPath !== expected) {
    throw new CodexDesignError(
      "schema_invalid",
      `Immutable diff record has an unsafe or unexpected path: ${record.diffPath}`,
    );
  }
  return path.join(projectRoot, ...expected.split("/"));
}

async function validateDiffRecord(
  diffPath: string,
  operation: Operation,
  payloadHash: string,
  record: AppliedOperationRecord,
): Promise<void> {
  let diff: unknown;
  try {
    diff = await readJson(diffPath);
  } catch {
    throw new CodexDesignError(
      "schema_invalid",
      `Missing or unreadable immutable diff record: ${diffPath}`,
    );
  }
  if (typeof diff !== "object" || diff === null || Array.isArray(diff)) {
    throw new CodexDesignError(
      "schema_invalid",
      `Immutable diff record does not match operation payload: ${diffPath}`,
    );
  }
  const candidate = diff as Record<string, unknown>;
  const expectedKeys = [
    "after",
    "artifactHash",
    "before",
    "fromRevision",
    "operation",
    "payloadHash",
    "toRevision",
  ];
  const actualKeys = Object.keys(candidate).sort();
  let storedOperation: Operation;
  try {
    storedOperation = validateOperation(candidate.operation, { persistent: true });
  } catch {
    throw new CodexDesignError(
      "schema_invalid",
      `Immutable diff record contains an invalid operation: ${diffPath}`,
    );
  }
  if (
    JSON.stringify(actualKeys) !== JSON.stringify(expectedKeys)
    || candidate.payloadHash !== payloadHash
    || canonicalHash(storedOperation) !== payloadHash
    || canonicalHash(storedOperation) !== canonicalHash(operation)
    || candidate.fromRevision !== record.resultRevision - 1
    || candidate.toRevision !== record.resultRevision
    || candidate.artifactHash !== record.artifactHash
    || canonicalHash(candidate) !== record.diffHash
    || !Object.hasOwn(candidate, "before")
    || !Object.hasOwn(candidate, "after")
  ) {
    throw new CodexDesignError(
      "schema_invalid",
      `Immutable diff record does not match stored result evidence: ${diffPath}`,
    );
  }
}

export async function applyOperation(
  projectDir: string,
  input: unknown,
  options: Partial<ApplyWorkspaceOperationOptions> = {},
): Promise<PatchResult> {
  if (isWorkspaceOperationInput(input)) {
    if (options.actor === undefined) {
      throw new CodexDesignError(
        "schema_invalid",
        "Workspace operation requires an explicit trusted actor boundary",
      );
    }
    return applyWorkspaceOperation(projectDir, input, {
      actor: options.actor,
      ...(options.now === undefined ? {} : { now: options.now }),
    });
  }
  const operation = validateOperation(input, { persistent: true });
  const owner = `applyOperation-${process.pid}-${randomUUID()}`;
  const lock = await acquireProjectOperationLock(projectDir, owner);
  let newObjectDir: string | undefined;
  try {
    const beforePaths = await assertProjectReady(projectDir);
    const publication = await resolveProjectPublication(projectDir);
    const current = validateDesign(await readJson(beforePaths.design));
    const tokens = validateTokenManifest(await readJson(beforePaths.tokens));
    const payloadHash = canonicalHash(operation);

    const existing = current.meta.appliedOperations[operation.id];
    if (existing) {
      if (existing.payloadHash !== payloadHash) {
        throw new CodexDesignError(
          "op_id_conflict",
          `Operation id already used: ${operation.id}`,
        );
      }
      const diffPath = immutableDiffPath(beforePaths.root, operation, existing);
      await validateDiffRecord(diffPath, operation, payloadHash, existing);
      return {
        applied: false,
        idempotent: true,
        revision: existing.resultRevision,
        diffPath,
        artifactHash: existing.artifactHash,
      };
    }

    if (operation.baseRevision !== current.meta.revision) {
      throw new CodexDesignError(
        "revision_conflict",
        `Expected revision ${operation.baseRevision}; current revision is ${current.meta.revision}`,
      );
    }

    const clone = await clonePublicationObject(
      publication.objectDir,
      publication.controlDir,
      publication.project,
    );
    newObjectDir = clone.objectDir;
    const stagingPaths = getProjectPaths(clone.objectDir);
    await removeFileIfPresent(stagingPaths.designGate);
    await validateLocalAssets(tokens, clone.objectDir);

    const next = structuredClone(current);
    const before = targetSnapshot(current, operation);
    mutateDesign(next, operation, tokens);
    const after = targetSnapshot(next, operation);

    next.meta.revision += 1;
    next.meta.updatedAt = new Date().toISOString();
    const resultRevision = next.meta.revision;
    const relativeDiffPath = immutableDiffRelativePath(operation.id, resultRevision);
    const stagingDiffPath = path.join(clone.objectDir, ...relativeDiffPath.split("/"));

    const html = renderHtml(next, tokens);
    const artifactHash = sha256(html);
    const diff = {
      operation,
      payloadHash,
      fromRevision: current.meta.revision,
      toRevision: resultRevision,
      before,
      after,
      artifactHash,
    };
    next.meta.appliedOperations[operation.id] = {
      payloadHash,
      resultRevision,
      diffPath: relativeDiffPath,
      artifactHash,
      diffHash: canonicalHash(diff),
    };
    next.verification.status = "not-run";
    validateDesign(next);

    await writeJsonAtomic(stagingDiffPath, diff);
    await writeTextAtomic(stagingPaths.canvas, html);
    await rm(stagingPaths.screenshots, { recursive: true, force: true });
    await mkdir(stagingPaths.screenshots, { recursive: true });
    await writeJsonAtomic(stagingPaths.report, notRunReport(next, artifactHash));
    await writeJsonAtomic(stagingPaths.design, next);

    await validateDiffRecord(
      stagingDiffPath,
      operation,
      payloadHash,
      next.meta.appliedOperations[operation.id]!,
    );

    await writePublicationManifest(clone.objectDir, publication.project, clone.publicationId);
    await validatePublicationObject(clone.objectDir, publication.project);
    await compareAndSwapPublicationPointer(projectDir, publication.target, clone.objectDir, lock);

    return {
      applied: true,
      idempotent: false,
      revision: resultRevision,
      diffPath: path.join(beforePaths.root, ...relativeDiffPath.split("/")),
      artifactHash,
    };
  } catch (error) {
    if (newObjectDir) {
      await rm(newObjectDir, { recursive: true, force: true }).catch(() => undefined);
    }
    throw error;
  } finally {
    await lock.release().catch(() => undefined);
  }
}

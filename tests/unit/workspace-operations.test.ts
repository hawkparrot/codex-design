import {
  cp,
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  readlink,
  readdir,
  realpath,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { readCollaborationStatus } from "../../src/collaboration.js";
import { computeEvidenceDigest } from "../../src/design-gate.js";
import { canonicalHash, readJson, sha256 } from "../../src/fs.js";
import {
  acquireProjectOperationLock,
  assertProjectReady,
  commitProjectTree,
  getProjectPaths,
  writePublicationManifest,
} from "../../src/project.js";
import {
  validateDesign,
  validateDesignGate,
  validateVerificationReport,
} from "../../src/schema.js";
import {
  applyWorkspaceOperation as applyTrustedWorkspaceOperation,
  type ApplyWorkspaceOperationOptions,
  createWorkspaceSnapshot,
  effectiveFeedbackStatus,
  rollbackWorkspaceSnapshot,
} from "../../src/workspace-operations.js";
import { getDirectionPaths, initializeWebWorkspace, reviseWebDirection } from "../../src/workspace.js";
import { validateGenerateRequest } from "../../src/workspace-schema.js";

const fixture = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../fixtures/web-app-source",
);
const legacyFixture = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../fixtures/legacy-v2-publication/object",
);

const temporaryRoots: string[] = [];
let projectDir: string;
const fixedNow = () => new Date("2026-07-20T00:00:00.000Z");

function applyWorkspaceOperation(
  targetProjectDir: string,
  input: unknown,
  options: ApplyWorkspaceOperationOptions = { actor: "system" },
) {
  return applyTrustedWorkspaceOperation(targetProjectDir, input, options);
}

function baseOperation(id: string, baseRevision: number) {
  return {
    id,
    target: "comment-hero",
    expectedChange: "Update durable feedback state",
    verification: { regions: ["hero"], viewports: ["desktop" as const] },
    baseRevision,
  };
}

async function readComment(id = "comment-hero") {
  const design = await currentDesign();
  return design.workspace?.comments.find((comment) => comment.id === id);
}

async function createDirectionSource(replacement?: [string, string]): Promise<string> {
  const root = await mkdtemp(path.join(os.tmpdir(), "codex-design-workspace-op-source-"));
  temporaryRoots.push(root);
  await cp(fixture, root, { recursive: true });
  if (replacement) {
    const indexPath = path.join(root, "index.html");
    await writeFile(
      indexPath,
      (await readFile(indexPath, "utf8")).replace(replacement[0], replacement[1]),
      "utf8",
    );
  }
  return root;
}

async function currentDesign() {
  return validateDesign(await readJson(getProjectPaths(projectDir).design));
}

async function publicationEvidence(): Promise<{ target: string; manifestHash: string; objects: string[] }> {
  const target = await readlink(projectDir);
  const objectDir = await realpath(projectDir);
  const manifest = await readFile(path.join(objectDir, ".codex-design-complete.json"));
  const project = path.basename(projectDir);
  const objects = (await readdir(path.dirname(projectDir)))
    .filter((name) => name.startsWith(`.${project}.`) && name.endsWith(".object"))
    .sort();
  return { target, manifestHash: sha256(manifest), objects };
}

async function treeEvidence(root: string): Promise<string> {
  const entries: Array<{ path: string; hash?: string; type: string }> = [];
  async function visit(directory: string, prefix = ""): Promise<void> {
    for (const name of (await readdir(directory)).sort()) {
      const absolute = path.join(directory, name);
      const relative = prefix ? `${prefix}/${name}` : name;
      const stats = await lstat(absolute);
      if (stats.isDirectory()) {
        entries.push({ path: relative, type: "directory" });
        await visit(absolute, relative);
      } else if (stats.isFile()) {
        entries.push({ path: relative, type: "file", hash: sha256(await readFile(absolute)) });
      }
    }
  }
  await visit(root);
  return canonicalHash(entries);
}

async function materializeLegacyPublication(options: { withRequest?: boolean } = {}): Promise<string> {
  const controlDir = await mkdtemp(path.join(os.tmpdir(), "codex-design-legacy-feedback-"));
  temporaryRoots.push(controlDir);
  const publicationId = "6ad4ca22-449c-4b88-a883-f71ef1624e64";
  const objectName = `.legacy-v2.${publicationId}.object`;
  const objectDir = path.join(controlDir, objectName);
  await cp(legacyFixture, objectDir, { recursive: true });
  await Promise.all([
    "assets",
    "comments",
    "handoff",
    "operations",
    "verification/screenshots",
  ].map((relative) => mkdir(path.join(objectDir, ...relative.split("/")), { recursive: true })));
  if (options.withRequest) {
    const designPath = path.join(objectDir, "design.cxd.json");
    const design = await readJson(designPath) as {
      meta: { revision: number; project: string; appliedOperations: Record<string, unknown> };
      workspace: {
        generation: { status: string; requestPath?: string };
        directions: Array<{
          id: string;
          status: string;
          sourcePath: string;
          sourceHash: string;
          artifactPath: string;
          artifactHash: string;
        }>;
        snapshots: Array<{ id: string; statePath: string; stateHash: string }>;
      };
    };
    const requestRelativePath = "handoff/generate-request-r0005.json";
    design.workspace.generation = { status: "requested", requestPath: requestRelativePath };
    await writeFile(designPath, `${JSON.stringify(design, null, 2)}\n`, "utf8");

    const baseline = await readJson(path.join(objectDir, "target-baseline.json")) as {
      targetPath: string;
      baselineHash: string;
    };
    const selected = design.workspace.directions[0]!;
    const snapshot = design.workspace.snapshots.find(({ id }) => id === "snapshot-r0004-approve-direction")!;
    const reportPath = path.join(objectDir, "verification/report.json");
    const report = await readJson(reportPath) as {
      evidence: {
        artifact: string;
        viewports: string[];
        statesOrBeats: string[];
        regions: string[];
        screenshots: string[];
        console: string;
        lint: string;
        referenceRole: string;
      };
    };
    const gatePath = path.join(objectDir, "verification/design-gate.json");
    await writeFile(gatePath, `${JSON.stringify({
      schema_version: "0.1.0",
      project_revision: design.meta.revision,
      artifact_hash: selected.artifactHash,
      report_hash: sha256(await readFile(reportPath)),
      evidence_digest: await computeEvidenceDigest(
        getProjectPaths(objectDir),
        report.evidence.screenshots,
      ),
      status: "pass",
      blocking: [],
      warnings: [],
      evidence: {
        artifact: report.evidence.artifact,
        viewports: report.evidence.viewports,
        states_or_beats: report.evidence.statesOrBeats,
        regions: report.evidence.regions,
        screenshots: report.evidence.screenshots,
        console: report.evidence.console,
        lint: report.evidence.lint,
        reference_role: report.evidence.referenceRole,
      },
      next_action: "export",
    }, null, 2)}\n`, "utf8");
    const request = {
      schema: "codex-design.generate-request",
      schemaVersion: "0.1.0",
      project: design.meta.project,
      projectRevision: design.meta.revision,
      createdAt: "2026-07-20T03:12:09.000Z",
      design: { path: "design.cxd.json", hash: sha256(await readFile(designPath)) },
      target: {
        path: baseline.targetPath,
        baselineHash: baseline.baselineHash,
        currentHash: baseline.baselineHash,
      },
      direction: {
        id: selected.id,
        status: "approved",
        sourcePath: selected.sourcePath,
        sourceHash: selected.sourceHash,
        artifactPath: selected.artifactPath,
        artifactHash: selected.artifactHash,
      },
      gate: {
        status: "pass",
        path: "verification/design-gate.json",
        hash: sha256(await readFile(gatePath)),
      },
      report: {
        path: "verification/report.json",
        hash: sha256(await readFile(reportPath)),
      },
      snapshot: { id: snapshot.id, path: snapshot.statePath, hash: snapshot.stateHash },
      operations: [],
    };
    await writeFile(path.join(objectDir, requestRelativePath), `${JSON.stringify(request, null, 2)}\n`, "utf8");
  }
  await writePublicationManifest(objectDir, "legacy-v2", publicationId);
  const legacyProjectDir = path.join(controlDir, "legacy-v2");
  await symlink(objectName, legacyProjectDir, "dir");
  return legacyProjectDir;
}

function adjustOperation(
  id: string,
  baseRevision: number,
  value = 96,
  target = "hero.title",
) {
  return {
    id,
    op: "adjustNode" as const,
    target,
    directionId: "direction-a",
    value: [{ property: "fontSize" as const, value }],
    expectedChange: "Resize the hero title without changing its content",
    verification: { regions: ["hero"], viewports: ["desktop" as const, "mobile" as const] },
    baseRevision,
  };
}

beforeEach(async () => {
  const sourceDir = await createDirectionSource();
  const second = await createDirectionSource(["LIGHT HAS MASS.", "THE FIELD ANSWERS."]);
  const paths = await initializeWebWorkspace({
    sourceDir,
    project: `workspace-op-${Date.now()}-${Math.random().toString(16).slice(2)}`,
    request: "Make reversible local visual changes",
    directions: [
      { id: "direction-a", name: "Signal Chamber", sourceDir },
      { id: "direction-b", name: "Cold Reactor", sourceDir: second },
    ],
    now: () => new Date("2026-07-16T00:00:00.000Z"),
  });
  projectDir = paths.root;
});

afterEach(async () => {
  const controlDir = projectDir ? path.dirname(projectDir) : undefined;
  const project = projectDir ? path.basename(projectDir) : undefined;
  await Promise.all(temporaryRoots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
  if (controlDir && project) {
    const names = await readdir(controlDir).catch(() => []);
    await Promise.all(names
      .filter((name) => name === project || name.startsWith(`.${project}.`))
      .map((name) => rm(path.join(controlDir, name), { recursive: true, force: true })));
  }
});

describe("applyWorkspaceOperation", () => {
  it("rejects a workspace operation when no trusted actor boundary is supplied", async () => {
    const untrustedApply = applyTrustedWorkspaceOperation as unknown as (
      projectDir: string,
      input: unknown,
    ) => Promise<unknown>;
    await expect(untrustedApply(projectDir, adjustOperation("missing-actor", 0)))
      .rejects.toMatchObject({ code: "schema_invalid" });
    expect((await currentDesign()).meta).toMatchObject({
      revision: 0,
      appliedOperations: {},
    });
  });

  it("claims and resolves feedback with revision-bound actor evidence", async () => {
    await applyWorkspaceOperation(projectDir, {
      ...baseOperation("comment-hero", 0),
      op: "addComment",
      value: {
        directionId: "direction-a",
        target: {
          nodeId: "hero.title",
          bbox: { x: 0.1, y: 0.2, width: 0.5, height: 0.2 },
          viewport: "desktop",
        },
        text: "Delay the title until the field settles",
        proposedAdjustments: [],
      },
    }, { actor: "user", now: fixedNow });
    expect(await readComment()).toMatchObject({ status: "pending" });

    await applyWorkspaceOperation(projectDir, {
      ...baseOperation("claim-feedback", 1),
      op: "claimComment",
      value: { claimId: "watcher-1", leaseMs: 60_000 },
    }, { actor: "codex", now: fixedNow });
    expect(await readComment()).toMatchObject({
      status: "processing",
      claim: {
        id: "watcher-1",
        claimedAt: "2026-07-20T00:00:00.000Z",
        expiresAt: "2026-07-20T00:01:00.000Z",
      },
    });

    await expect(applyWorkspaceOperation(projectDir, {
      ...baseOperation("resolve-feedback", 2),
      op: "resolveComment",
      value: {
        claimId: "watcher-1",
        resolution: "  Applied the requested hierarchy  ",
      },
    }, { actor: "codex", now: fixedNow })).rejects.toMatchObject({ code: "schema_invalid" });

    await applyWorkspaceOperation(projectDir, {
      ...adjustOperation("adjust-feedback", 2, 82),
      expectedChange: "Apply the requested title hierarchy",
    }, { actor: "codex", now: fixedNow });

    const resolved = await applyWorkspaceOperation(projectDir, {
      ...baseOperation("resolve-feedback", 3),
      op: "resolveComment",
      value: {
        claimId: "watcher-1",
        resolution: "  Applied the requested hierarchy  ",
        operationIds: ["adjust-feedback"],
      },
    }, { actor: "codex", now: fixedNow });
    expect(await readComment()).toMatchObject({
      status: "resolved",
      resolution: "Applied the requested hierarchy",
      resolvedRevision: resolved.revision,
    });
    const diff = await readJson(resolved.diffPath) as Record<string, unknown>;
    expect(diff.evidence).toEqual({
      actor: "codex",
      createdAt: "2026-07-20T00:00:00.000Z",
      resultRevision: 4,
    });
  });

  it("rejects missing, pre-comment, and wrong-node Codex resolution evidence", async () => {
    await applyWorkspaceOperation(projectDir, adjustOperation("adjust-before-comment", 0, 72), {
      actor: "codex",
      now: fixedNow,
    });
    await applyWorkspaceOperation(projectDir, {
      ...baseOperation("comment-hero", 1),
      op: "addComment",
      value: {
        directionId: "direction-a",
        target: {
          nodeId: "hero.title",
          bbox: { x: 0.1, y: 0.2, width: 0.5, height: 0.2 },
          viewport: "desktop",
        },
        text: "Strengthen the title hierarchy",
        proposedAdjustments: [],
      },
    }, { actor: "user", now: fixedNow });
    await applyWorkspaceOperation(projectDir, {
      ...baseOperation("claim-feedback", 2),
      op: "claimComment",
      value: { claimId: "watcher-1", leaseMs: 60_000 },
    }, { actor: "codex", now: fixedNow });
    await applyWorkspaceOperation(projectDir, adjustOperation(
      "adjust-wrong-node",
      3,
      24,
      "hero.body",
    ), { actor: "codex", now: fixedNow });

    const resolution = (id: string, operationId: string) => ({
      ...baseOperation(id, 4),
      op: "resolveComment" as const,
      value: {
        claimId: "watcher-1",
        resolution: "Applied the requested hierarchy",
        operationIds: [operationId],
      },
    });
    await expect(applyWorkspaceOperation(
      projectDir,
      resolution("resolve-missing", "adjust-missing"),
      { actor: "codex", now: fixedNow },
    )).rejects.toThrow(/unknown comment resolution operation/i);
    await expect(applyWorkspaceOperation(
      projectDir,
      resolution("resolve-before", "adjust-before-comment"),
      { actor: "codex", now: fixedNow },
    )).rejects.toThrow(/after the comment/i);
    await expect(applyWorkspaceOperation(
      projectDir,
      resolution("resolve-wrong-node", "adjust-wrong-node"),
      { actor: "codex", now: fixedNow },
    )).rejects.toThrow(/comment node/i);
    expect((await currentDesign()).meta.revision).toBe(4);
  });

  it("protects live leases, replaces expired claims, and requires matching release ids", async () => {
    await applyWorkspaceOperation(projectDir, {
      ...baseOperation("comment-hero", 0),
      op: "addComment",
      value: {
        directionId: "direction-a",
        target: {
          bbox: { x: 0.1, y: 0.2, width: 0.5, height: 0.2 },
          viewport: "desktop",
        },
        text: "Check the type hierarchy",
        proposedAdjustments: [],
      },
    }, { actor: "user", now: fixedNow });
    await applyWorkspaceOperation(projectDir, {
      ...baseOperation("claim-feedback", 1),
      op: "claimComment",
      value: { claimId: "watcher-1", leaseMs: 1_000 },
    }, { actor: "codex", now: fixedNow });

    await expect(applyWorkspaceOperation(projectDir, {
      ...baseOperation("steal-feedback", 2),
      op: "claimComment",
      value: { claimId: "watcher-2", leaseMs: 60_000 },
    }, { actor: "codex", now: fixedNow })).rejects.toMatchObject({ code: "revision_conflict" });
    await expect(applyWorkspaceOperation(projectDir, {
      ...baseOperation("wrong-release", 2),
      op: "releaseComment",
      value: { claimId: "watcher-2" },
    }, { actor: "codex", now: fixedNow })).rejects.toMatchObject({ code: "revision_conflict" });

    const afterExpiry = () => new Date("2026-07-20T00:00:01.001Z");
    await applyWorkspaceOperation(projectDir, {
      ...baseOperation("replace-expired", 2),
      op: "claimComment",
      value: { claimId: "watcher-2", leaseMs: 300_000 },
    }, { actor: "codex", now: afterExpiry });
    await applyWorkspaceOperation(projectDir, {
      ...baseOperation("release-feedback", 3),
      op: "releaseComment",
      value: { claimId: "watcher-2" },
    }, { actor: "codex", now: afterExpiry });
    expect(await readComment()).toMatchObject({ status: "pending" });
    expect((await readComment())?.claim).toBeUndefined();
  });

  it("moves needs-input back to pending and lets a user resolve without change", async () => {
    await applyWorkspaceOperation(projectDir, {
      ...baseOperation("comment-hero", 0),
      op: "addComment",
      value: {
        directionId: "direction-a",
        target: {
          bbox: { x: 0.1, y: 0.2, width: 0.5, height: 0.2 },
          viewport: "desktop",
        },
        text: "Should this be more editorial?",
        proposedAdjustments: [],
      },
    }, { actor: "user", now: fixedNow });
    await applyWorkspaceOperation(projectDir, {
      ...baseOperation("claim-feedback", 1),
      op: "claimComment",
      value: { claimId: "watcher-1", leaseMs: 60_000 },
    }, { actor: "codex", now: fixedNow });
    await applyWorkspaceOperation(projectDir, {
      ...baseOperation("request-input", 2),
      op: "requestCommentInput",
      value: { claimId: "watcher-1", reason: "  Choose editorial or restrained  " },
    }, { actor: "codex", now: fixedNow });
    expect(await readComment()).toMatchObject({
      status: "needs-input",
      resolution: "Choose editorial or restrained",
    });

    await applyWorkspaceOperation(projectDir, {
      ...baseOperation("reopen-feedback", 3),
      op: "reopenComment",
    }, { actor: "user", now: fixedNow });
    expect(await readComment()).toMatchObject({ status: "pending" });
    expect((await readComment())?.resolution).toBeUndefined();

    const resolved = await applyWorkspaceOperation(projectDir, {
      ...baseOperation("resolve-without-change", 4),
      op: "resolveComment",
      value: { resolution: "  Resolve without change: current hierarchy is intentional.  " },
    }, { actor: "user", now: fixedNow });
    expect(await readComment()).toMatchObject({
      status: "resolved",
      resolution: "Resolve without change: current hierarchy is intentional.",
      resolvedRevision: resolved.revision,
    });
  });

  it("lets a user resolve an expired processing claim without a claim id", async () => {
    await applyWorkspaceOperation(projectDir, {
      ...baseOperation("comment-hero", 0),
      op: "addComment",
      value: {
        directionId: "direction-a",
        target: {
          bbox: { x: 0.1, y: 0.2, width: 0.5, height: 0.2 },
          viewport: "desktop",
        },
        text: "Check whether this needs a visual change",
        proposedAdjustments: [],
      },
    }, { actor: "user", now: fixedNow });
    await applyWorkspaceOperation(projectDir, {
      ...baseOperation("claim-feedback", 1),
      op: "claimComment",
      value: { claimId: "watcher-1", leaseMs: 1_000 },
    }, { actor: "codex", now: fixedNow });

    const resolved = await applyWorkspaceOperation(projectDir, {
      ...baseOperation("resolve-expired-without-change", 2),
      op: "resolveComment",
      value: { resolution: "No visual change is needed." },
    }, {
      actor: "user",
      now: () => new Date("2026-07-20T00:00:01.001Z"),
    });

    expect(await readComment()).toMatchObject({
      status: "resolved",
      resolution: "No visual change is needed.",
      resolvedRevision: resolved.revision,
    });
    expect((await readComment())?.claim).toBeUndefined();
  });

  it("samples one mutation clock only after the project operation lock is acquired", async () => {
    await applyWorkspaceOperation(projectDir, {
      ...baseOperation("comment-hero", 0),
      op: "addComment",
      value: {
        directionId: "direction-a",
        target: {
          bbox: { x: 0.1, y: 0.2, width: 0.5, height: 0.2 },
          viewport: "desktop",
        },
        text: "Check the lease timing",
        proposedAdjustments: [],
      },
    }, { actor: "user", now: fixedNow });
    const blocker = await acquireProjectOperationLock(projectDir, "task-2-clock-blocker");
    let samples = 0;
    const claim = applyWorkspaceOperation(projectDir, {
      ...baseOperation("claim-after-lock", 1),
      op: "claimComment",
      value: { claimId: "watcher-1", leaseMs: 1_000 },
    }, {
      actor: "codex",
      now: () => {
        samples += 1;
        return new Date("2026-07-20T00:10:00.000Z");
      },
    });
    let samplesWhileBlocked: number;
    try {
      await new Promise((resolve) => setTimeout(resolve, 75));
      samplesWhileBlocked = samples;
    } finally {
      await blocker.release();
    }
    const result = await claim;
    expect(samplesWhileBlocked!).toBe(0);
    expect(samples).toBe(1);
    expect(result.evidence).toEqual({
      actor: "codex",
      createdAt: "2026-07-20T00:10:00.000Z",
      resultRevision: 2,
    });
    expect(await readComment()).toMatchObject({
      status: "processing",
      claim: {
        id: "watcher-1",
        claimedAt: "2026-07-20T00:10:00.000Z",
        expiresAt: "2026-07-20T00:10:01.000Z",
      },
    });
  });

  it("validates lease and resolution bounds before publication", async () => {
    await applyWorkspaceOperation(projectDir, {
      ...baseOperation("comment-hero", 0),
      op: "addComment",
      value: {
        directionId: "direction-a",
        target: {
          bbox: { x: 0.1, y: 0.2, width: 0.5, height: 0.2 },
          viewport: "desktop",
        },
        text: "Check the title",
        proposedAdjustments: [],
      },
    }, { actor: "user", now: fixedNow });
    await expect(applyWorkspaceOperation(projectDir, {
      ...baseOperation("short-lease", 1),
      op: "claimComment",
      value: { claimId: "watcher-1", leaseMs: 999 },
    }, { actor: "codex", now: fixedNow })).rejects.toMatchObject({ code: "schema_invalid" });
    await expect(applyWorkspaceOperation(projectDir, {
      ...baseOperation("long-lease", 1),
      op: "claimComment",
      value: { claimId: "watcher-1", leaseMs: 300_001 },
    }, { actor: "codex", now: fixedNow })).rejects.toMatchObject({ code: "schema_invalid" });
    await expect(applyWorkspaceOperation(projectDir, {
      ...baseOperation("empty-resolution", 1),
      op: "resolveComment",
      value: { resolution: "   " },
    }, { actor: "user", now: fixedNow })).rejects.toMatchObject({ code: "schema_invalid" });
    await expect(applyWorkspaceOperation(projectDir, {
      ...baseOperation("long-resolution", 1),
      op: "resolveComment",
      value: { resolution: "x".repeat(501) },
    }, { actor: "user", now: fixedNow })).rejects.toMatchObject({ code: "schema_invalid" });
    expect((await currentDesign()).meta.revision).toBe(1);
  });

  it("projects expired and disconnected processing feedback as pending", () => {
    const comment = {
      id: "comment-hero",
      directionId: "direction-a",
      target: {
        bbox: { x: 0.1, y: 0.2, width: 0.5, height: 0.2 },
        viewport: "desktop" as const,
      },
      text: "Check the title",
      proposedAdjustments: [],
      status: "processing" as const,
      claim: {
        id: "watcher-1",
        claimedAt: "2026-07-20T00:00:00.000Z",
        expiresAt: "2026-07-20T00:01:00.000Z",
      },
      createdAt: "2026-07-20T00:00:00.000Z",
    };
    expect(effectiveFeedbackStatus(comment, fixedNow(), new Set(["watcher-1"]))).toBe("processing");
    expect(effectiveFeedbackStatus(comment, fixedNow(), new Set())).toBe("pending");
    expect(effectiveFeedbackStatus(
      comment,
      new Date("2026-07-20T00:01:00.000Z"),
      new Set(["watcher-1"]),
    )).toBe("pending");
  });

  it("keeps original actor evidence on an idempotent retry", async () => {
    const operation = adjustOperation("actor-retry", 0);
    const first = await applyWorkspaceOperation(projectDir, operation, {
      actor: "user",
      now: fixedNow,
    });
    let retryClockSamples = 0;
    const retry = await applyWorkspaceOperation(projectDir, operation, {
      actor: "codex",
      now: () => {
        retryClockSamples += 1;
        return new Date("2026-07-20T01:00:00.000Z");
      },
    });
    expect(retryClockSamples).toBe(0);
    expect(retry).toMatchObject({
      applied: false,
      idempotent: true,
      revision: first.revision,
      evidence: {
        actor: "user",
        createdAt: "2026-07-20T00:00:00.000Z",
        resultRevision: first.revision,
      },
    });
    expect((await readJson(first.diffPath) as Record<string, unknown>).evidence).toEqual(
      retry.evidence,
    );
  });

  it("keeps legacy workspace diffs without actor evidence readable", async () => {
    const operation = adjustOperation("legacy-evidence", 0);
    const first = await applyWorkspaceOperation(projectDir, operation, {
      actor: "system",
      now: fixedNow,
    });
    const diff = await readJson(first.diffPath) as Record<string, unknown>;
    delete diff.evidence;
    await writeFile(first.diffPath, `${JSON.stringify(diff, null, 2)}\n`, "utf8");
    const paths = getProjectPaths(projectDir);
    const design = await readJson(paths.design) as {
      meta: { appliedOperations: Record<string, { diffHash: string }> };
    };
    design.meta.appliedOperations[operation.id]!.diffHash = canonicalHash(diff);
    await writeFile(paths.design, `${JSON.stringify(design, null, 2)}\n`, "utf8");
    await commitProjectTree(projectDir);

    const retry = await applyWorkspaceOperation(projectDir, operation, {
      actor: "codex",
      now: () => new Date("2026-07-20T02:00:00.000Z"),
    });
    expect(retry).toMatchObject({ applied: false, idempotent: true, revision: 1 });
    expect(retry.evidence).toBeUndefined();
  });

  it("clears only staging readiness evidence and leaves historical publication bytes unchanged", async () => {
    const paths = getProjectPaths(projectDir);
    const intentPath = path.join(paths.verification, "intent-r0000.json");
    const screenshotPath = path.join(paths.screenshots, "stale.png");
    await writeFile(intentPath, "stale intent");
    await writeFile(paths.designGate, "stale gate");
    await writeFile(screenshotPath, "stale screenshot");
    await commitProjectTree(projectDir);
    const historicalRoot = await realpath(projectDir);
    const historicalHash = await treeEvidence(historicalRoot);

    await applyWorkspaceOperation(projectDir, adjustOperation("invalidate-evidence", 0), {
      actor: "user",
      now: fixedNow,
    });
    const currentPaths = getProjectPaths(projectDir);
    await expect(readFile(path.join(currentPaths.verification, "intent-r0000.json")))
      .rejects.toMatchObject({ code: "ENOENT" });
    await expect(readFile(currentPaths.designGate)).rejects.toMatchObject({ code: "ENOENT" });
    expect(await readdir(currentPaths.screenshots)).toEqual([]);
    expect(await treeEvidence(historicalRoot)).toBe(historicalHash);
  });

  it("migrates a legacy workspace only in the new mutation publication", async () => {
    const legacyProjectDir = await materializeLegacyPublication({ withRequest: true });
    const historicalRoot = await realpath(legacyProjectDir);
    const historicalHash = await treeEvidence(historicalRoot);
    const legacyReportPath = path.join(historicalRoot, "verification/report.json");
    const legacyGatePath = path.join(historicalRoot, "verification/design-gate.json");
    const legacyRequestPath = path.join(historicalRoot, "handoff/generate-request-r0005.json");
    const legacyReportHash = sha256(await readFile(legacyReportPath));
    const legacyGateHash = sha256(await readFile(legacyGatePath));
    const legacyRequestHash = sha256(await readFile(legacyRequestPath));
    const readablePaths = await assertProjectReady(legacyProjectDir);
    const readableDesign = validateDesign(await readJson(readablePaths.design));
    if (readableDesign.surface !== "web/app") throw new Error("expected legacy web/app fixture");
    const readableDirection = readableDesign.workspace.directions[0]!;
    const readableReport = validateVerificationReport(await readJson(legacyReportPath));
    const readableGate = validateDesignGate(await readJson(legacyGatePath));
    const readableRequest = validateGenerateRequest(await readJson(legacyRequestPath));
    expect(readableReport.evidence.screenshots).toHaveLength(12);
    for (const screenshot of readableReport.evidence.screenshots) {
      const absolute = path.join(readablePaths.root, ...screenshot.split("/"));
      expect((await lstat(absolute)).isFile()).toBe(true);
      expect((await readFile(absolute)).byteLength).toBeGreaterThan(0);
    }
    expect(readableGate.evidence_digest).toBe(await computeEvidenceDigest(
      readablePaths,
      readableGate.evidence.screenshots,
    ));
    expect(readableReport.artifactHash).toBe(readableDirection.artifactHash);
    expect(readableGate.artifact_hash).toBe(readableDirection.artifactHash);
    expect(readableGate.report_hash).toBe(sha256(await readFile(legacyReportPath)));
    expect(readableRequest.design.hash).toBe(sha256(await readFile(readablePaths.design)));
    expect(readableRequest.report.hash).toBe(sha256(await readFile(legacyReportPath)));
    expect(readableRequest.gate.hash).toBe(sha256(await readFile(legacyGatePath)));
    expect(readableRequest.direction).toMatchObject({ id: "direction-a", status: "approved" });
    expect(readableDesign.workspace).toMatchObject({
      selectedDirectionId: "direction-a",
      directions: [expect.objectContaining({ id: "direction-a", status: "selected" })],
      generation: { status: "requested", requestPath: "handoff/generate-request-r0005.json" },
    });
    expect(await readCollaborationStatus(legacyProjectDir, { now: fixedNow })).toMatchObject({
      revision: 5,
      verification: { reportStatus: "pass", gateReady: false },
      handoff: { ready: false },
      generation: { status: "requested", requestPath: "handoff/generate-request-r0005.json" },
    });

    const result = await applyWorkspaceOperation(legacyProjectDir, {
      id: "legacy-snapshot",
      op: "createSnapshot",
      target: "direction-a",
      label: "Migrate on next mutation",
      expectedChange: "Publish current feedback lifecycle fields",
      verification: { regions: ["full-stage"], viewports: ["desktop", "mobile"] },
      baseRevision: 5,
    }, { actor: "system", now: fixedNow });

    expect(result.revision).toBe(6);
    const design = validateDesign(await readJson(getProjectPaths(legacyProjectDir).design));
    expect(design.workspace).toMatchObject({ workspaceVersion: 2 });
    expect(design.workspace).not.toHaveProperty("approvedDirectionId");
    expect(design.workspace?.directions[0]).toMatchObject({ id: "direction-a", status: "selected" });
    expect(design.workspace?.generation).toEqual({ status: "idle" });
    expect(design.workspace?.comments).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: "comment-open", status: "pending" }),
      expect.objectContaining({
        id: "comment-resolved",
        status: "resolved",
        resolvedRevision: 5,
      }),
    ]));
    const currentPaths = getProjectPaths(legacyProjectDir);
    expect(await readJson(currentPaths.report)).toMatchObject({
      status: "not-run",
      evidence: { statesOrBeats: [], screenshots: [] },
    });
    await expect(readFile(currentPaths.designGate)).rejects.toMatchObject({ code: "ENOENT" });
    await expect(readFile(path.join(currentPaths.handoff, "generate-request-r0005.json")))
      .rejects.toMatchObject({ code: "ENOENT" });
    expect(sha256(await readFile(legacyReportPath))).toBe(legacyReportHash);
    expect(sha256(await readFile(legacyGatePath))).toBe(legacyGateHash);
    expect(sha256(await readFile(legacyRequestPath))).toBe(legacyRequestHash);
    expect(await treeEvidence(historicalRoot)).toBe(historicalHash);
  });

  it("saves an adjustment, increments both revisions, renders, snapshots, and retries idempotently", async () => {
    const operation = adjustOperation("adjust-title-1", 0);
    const result = await applyWorkspaceOperation(projectDir, operation);
    const design = await currentDesign();
    const direction = design.surface === "web/app"
      ? design.workspace.directions.find(({ id }) => id === "direction-a")
      : undefined;

    expect(result).toMatchObject({
      applied: true,
      idempotent: false,
      revision: 1,
      directionRevision: 1,
    });
    expect(result.snapshotPath).toMatch(/snapshots\/snapshot-r0001-adjust-title-1\.json$/);
    expect(direction?.adjustments["hero.title"]).toEqual([{ property: "fontSize", value: 96 }]);
    expect(direction?.artifactHash).toMatch(/^[a-f0-9]{64}$/);
    expect(await readFile(getDirectionPaths(projectDir, "direction-a").canvas, "utf8"))
      .toContain("font-size:96px");
    expect(await readJson(result.snapshotPath!)).toMatchObject({
      schema: "codex-design.workspace-snapshot",
      projectRevision: 1,
      directionRevision: 1,
    });

    const retry = await applyWorkspaceOperation(projectDir, operation);
    expect(retry).toMatchObject({ applied: false, idempotent: true, revision: 1 });
    expect((await currentDesign()).workspace?.snapshots).toHaveLength(1);
  });

  it("selects a direction and rejects approval-only current operations", async () => {
    await applyWorkspaceOperation(projectDir, {
      id: "select-b",
      op: "selectDirection",
      target: "direction-b",
      expectedChange: "Make Cold Reactor the active direction",
      verification: { regions: ["full-stage"], viewports: ["desktop"] },
      baseRevision: 0,
    });
    const selected = await currentDesign();
    expect(selected.workspace).toMatchObject({ selectedDirectionId: "direction-b" });
    expect(selected.workspace?.directions.map(({ id, status, revision }) => ({ id, status, revision })))
      .toEqual([
        { id: "direction-a", status: "draft", revision: 0 },
        { id: "direction-b", status: "selected", revision: 0 },
      ]);

    await expect(applyWorkspaceOperation(projectDir, {
      id: "approve-b",
      op: "setDirectionStatus",
      target: "direction-b",
      value: "approved",
      expectedChange: "Attempt an obsolete approval-only transition",
      verification: { regions: ["full-stage"], viewports: ["desktop", "mobile"] },
      baseRevision: 1,
    })).rejects.toMatchObject({ code: "schema_invalid" });
    const unchanged = await currentDesign();
    expect(unchanged.meta.revision).toBe(1);
    expect(unchanged.workspace).not.toHaveProperty("approvedDirectionId");
    expect(unchanged.workspace?.directions.find(({ id }) => id === "direction-b"))
      .toMatchObject({ status: "selected", revision: 0 });
    expect(unchanged.workspace?.snapshots).toHaveLength(0);
  });

  it("adds and resolves a component-aware comment with safe proposed adjustments", async () => {
    await applyWorkspaceOperation(projectDir, {
      id: "comment-hero",
      op: "addComment",
      target: "comment-hero",
      value: {
        directionId: "direction-a",
        target: {
          nodeId: "hero.title",
          bbox: { x: 0.1, y: 0.2, width: 0.5, height: 0.2 },
          viewport: "desktop",
        },
        text: "Delay the title until the field settles",
        proposedAdjustments: [{ property: "letterSpacing", value: -2 }],
      },
      expectedChange: "Record an anchored design comment",
      verification: { regions: ["hero"], viewports: ["desktop"] },
      baseRevision: 0,
    });
    expect((await currentDesign()).workspace?.comments[0]).toMatchObject({
      id: "comment-hero",
      status: "pending",
      target: { nodeId: "hero.title" },
    });

    await applyWorkspaceOperation(projectDir, {
      id: "resolve-comment-hero",
      op: "resolveComment",
      target: "comment-hero",
      value: { resolution: "Applied the anchored feedback" },
      expectedChange: "Resolve the anchored comment",
      verification: { regions: ["hero"], viewports: ["desktop"] },
      baseRevision: 1,
    }, { actor: "user" });
    expect((await currentDesign()).workspace?.comments[0]?.status).toBe("resolved");
  });

  it("rejects stale revisions, conflicting operation ids, unknown directions, and failed renders atomically", async () => {
    await applyWorkspaceOperation(projectDir, adjustOperation("first", 0));
    const before = await publicationEvidence();

    await expect(applyWorkspaceOperation(projectDir, adjustOperation("stale", 0, 88)))
      .rejects.toMatchObject({ code: "revision_conflict" });
    await expect(applyWorkspaceOperation(projectDir, adjustOperation("first", 1, 88)))
      .rejects.toMatchObject({ code: "op_id_conflict" });
    await expect(applyWorkspaceOperation(projectDir, {
      ...adjustOperation("wrong-direction", 1, 88),
      directionId: "direction-missing",
    })).rejects.toMatchObject({ code: "unknown_target" });
    await expect(applyWorkspaceOperation(projectDir, adjustOperation("missing-node", 1, 88, "hero.missing")))
      .rejects.toMatchObject({ code: "unknown_target" });

    expect(await publicationEvidence()).toEqual(before);
    expect((await currentDesign()).meta.revision).toBe(1);
  });

  it("allows only one concurrent operation from the same base revision", async () => {
    const outcomes = await Promise.allSettled([
      applyWorkspaceOperation(projectDir, adjustOperation("concurrent-a", 0, 80)),
      applyWorkspaceOperation(projectDir, adjustOperation("concurrent-b", 0, 120)),
    ]);
    expect(outcomes.filter(({ status }) => status === "fulfilled")).toHaveLength(1);
    expect(outcomes.filter(({ status }) => status === "rejected")).toHaveLength(1);
    expect((await currentDesign()).meta.revision).toBe(1);
  });

  it("rejects invented comment targets, raw CSS values, and duplicate adjustment properties", async () => {
    const before = await publicationEvidence();
    await expect(applyWorkspaceOperation(projectDir, {
      id: "comment-missing-node",
      op: "addComment",
      target: "comment-missing-node",
      value: {
        directionId: "direction-a",
        target: {
          nodeId: "hero.missing",
          bbox: { x: 0.1, y: 0.1, width: 0.2, height: 0.2 },
          viewport: "desktop",
        },
        text: "This target was not emitted by the bridge",
        proposedAdjustments: [],
      },
      expectedChange: "Reject invented node anchors",
      verification: { regions: ["hero"], viewports: ["desktop"] },
      baseRevision: 0,
    })).rejects.toMatchObject({ code: "unknown_target" });

    await expect(applyWorkspaceOperation(projectDir, {
      ...adjustOperation("raw-css", 0),
      value: [{ property: "fontSize", value: "96px;display:none" }],
    })).rejects.toMatchObject({ code: "schema_invalid" });
    await expect(applyWorkspaceOperation(projectDir, {
      ...adjustOperation("duplicate-property", 0),
      value: [
        { property: "fontSize", value: 96 },
        { property: "fontSize", value: 104 },
      ],
    })).rejects.toMatchObject({ code: "schema_invalid" });
    expect(await publicationEvidence()).toEqual(before);
  });
});

describe("source-level feedback resolution", () => {
  it("lets a later same-direction source revision resolve region feedback", async () => {
    await applyWorkspaceOperation(projectDir, {
      ...baseOperation("comment-region", 0),
      op: "addComment",
      target: "comment-region",
      value: {
        directionId: "direction-a",
        target: {
          kind: "region",
          documentRect: { x: 0.1, y: 0.65, width: 0.5, height: 0.2 },
          viewport: "desktop",
        },
        text: "Give the page a quieter lower rhythm.",
        proposedAdjustments: [],
      },
    }, { actor: "user", now: fixedNow });
    await applyWorkspaceOperation(projectDir, {
      ...baseOperation("claim-region", 1),
      op: "claimComment",
      target: "comment-region",
      value: { claimId: "watcher-1", leaseMs: 60_000 },
    }, { actor: "codex", now: fixedNow });
    const revisedSource = await createDirectionSource([
      "LIGHT HAS MASS.",
      "THE LOWER FIELD ANSWERS.",
    ]);
    const revised = await reviseWebDirection(projectDir, {
      directionId: "direction-a",
      sourceDir: revisedSource,
      baseRevision: 2,
    }, { actor: "codex", now: fixedNow });

    await applyWorkspaceOperation(projectDir, {
      ...baseOperation("resolve-region", 3),
      op: "resolveComment",
      target: "comment-region",
      value: {
        claimId: "watcher-1",
        resolution: "Rebalanced the lower page rhythm.",
        operationIds: ["revise-direction-direction-a-r3"],
      },
    }, { actor: "codex", now: fixedNow });

    expect(revised).toMatchObject({ revision: 3, directionId: "direction-a" });
    expect(await readComment("comment-region")).toMatchObject({
      status: "resolved",
      resolvedRevision: 4,
    });
  });
});

describe("workspace snapshots and rollback", () => {
  it("creates an explicit snapshot as a new revision", async () => {
    const result = await createWorkspaceSnapshot(projectDir, "Before motion pass");
    expect(result).toMatchObject({ applied: true, revision: 1, directionRevision: 0 });
    expect(await readJson(result.snapshotPath!)).toMatchObject({
      projectRevision: 1,
      label: "Before motion pass",
      direction: { id: "direction-a" },
    });
  });

  it("rolls back as a new revision without mutating the immutable snapshot", async () => {
    const first = await applyWorkspaceOperation(projectDir, adjustOperation("large-title", 0, 96));
    await applyWorkspaceOperation(projectDir, adjustOperation("small-title", 1, 40));
    const snapshotPath = first.snapshotPath!;
    const hashBefore = sha256(await readFile(snapshotPath));
    const snapshotId = path.basename(snapshotPath, ".json");

    const result = await rollbackWorkspaceSnapshot(projectDir, snapshotId);
    expect(result).toMatchObject({ applied: true, revision: 3, directionRevision: 3 });
    expect(sha256(await readFile(snapshotPath))).toBe(hashBefore);
    expect(await readFile(getDirectionPaths(projectDir, "direction-a").canvas, "utf8"))
      .toContain("font-size:96px");
    expect((await currentDesign()).workspace?.snapshots).toHaveLength(3);
  });

  it("rejects a corrupt snapshot without publishing a rollback", async () => {
    const first = await applyWorkspaceOperation(projectDir, adjustOperation("snapshot-source", 0, 96));
    await applyWorkspaceOperation(projectDir, adjustOperation("snapshot-later", 1, 40));
    const before = await publicationEvidence();
    const snapshot = await readJson(first.snapshotPath!) as Record<string, unknown>;
    await writeFile(first.snapshotPath!, `${JSON.stringify({ ...snapshot, projectRevision: 999 }, null, 2)}\n`);
    await expect(commitProjectTree(projectDir)).rejects.toMatchObject({ code: "schema_invalid" });

    await expect(rollbackWorkspaceSnapshot(projectDir, path.basename(first.snapshotPath!, ".json")))
      .rejects.toMatchObject({ code: "schema_invalid" });
    expect(await publicationEvidence()).toEqual(before);
    expect((await currentDesign()).meta.revision).toBe(2);
  });
});

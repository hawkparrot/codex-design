import {
  access,
  cp,
  lstat,
  mkdtemp,
  readFile,
  readdir,
  readlink,
  realpath,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import {
  applyCodexWorkspaceOperation,
  createVerificationIntent,
  diffWorkbenchEventDigests,
  readCollaborationStatus,
  readCurrentVerificationIntent,
  watchCollaborationStatus,
  workbenchEventDigest,
  type VerificationUiStatus,
  type WatchEvent,
} from "../../src/collaboration.js";
import { canonicalHash, readJson, sha256, writeJsonAtomic } from "../../src/fs.js";
import {
  commitProjectTree,
  getProjectPaths,
  resolveProjectPublication,
  resolveProjectRuntimePaths,
} from "../../src/project.js";
import { validateDesign } from "../../src/schema.js";
import { applyWorkspaceOperation } from "../../src/workspace-operations.js";
import { initializeWebWorkspace } from "../../src/workspace.js";
import {
  readActiveWatcherLeases,
  withVerificationWatcherLease,
  withWatcherLease,
} from "../../src/watcher.js";

const fixture = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../fixtures/web-app-source",
);
const temporaryRoots: string[] = [];
const fixedNow = () => new Date("2026-07-20T00:00:00.000Z");

async function createProject(project = `collaboration-${Date.now()}-${Math.random().toString(16).slice(2)}`) {
  const sourceDir = await mkdtemp(path.join(os.tmpdir(), "codex-design-collaboration-"));
  temporaryRoots.push(sourceDir);
  await cp(fixture, sourceDir, { recursive: true });
  const paths = await initializeWebWorkspace({
    sourceDir,
    project,
    request: "Exercise bounded Codex collaboration",
    directions: [{ id: "direction-a", name: "Signal Chamber", sourceDir }],
    now: fixedNow,
  });
  return { sourceDir, projectDir: paths.root };
}

function commentOperation(id: string, baseRevision: number) {
  return {
    id,
    op: "addComment" as const,
    target: id,
    value: {
      directionId: "direction-a",
      target: {
        nodeId: "hero.title",
        bbox: { x: 0.1, y: 0.2, width: 0.5, height: 0.2 },
        viewport: "desktop" as const,
      },
      text: "Check the title hierarchy",
      proposedAdjustments: [],
    },
    expectedChange: "Record durable feedback",
    verification: { regions: ["hero"], viewports: ["desktop" as const] },
    baseRevision,
  };
}

function lifecycleOperation(
  id: string,
  op: "claimComment" | "releaseComment" | "requestCommentInput" | "resolveComment",
  baseRevision: number,
  claimId: string,
  operationIds?: string[],
) {
  const base = {
    id,
    op,
    target: "comment-1",
    expectedChange: "Update durable feedback lifecycle",
    verification: { regions: ["hero"], viewports: ["desktop" as const] },
    baseRevision,
  };
  if (op === "claimComment") return { ...base, value: { claimId, leaseMs: 60_000 } };
  if (op === "requestCommentInput") {
    return { ...base, value: { claimId, reason: "Choose editorial or restrained" } };
  }
  if (op === "resolveComment") {
    return {
      ...base,
      value: {
        claimId,
        resolution: "Applied the requested hierarchy",
        ...(operationIds === undefined ? {} : { operationIds }),
      },
    };
  }
  return { ...base, value: { claimId } };
}

function adjustmentOperation(id: string, baseRevision: number, fontSize: number) {
  return {
    id,
    op: "adjustNode" as const,
    target: "hero.title",
    directionId: "direction-a",
    value: [{ property: "fontSize" as const, value: fontSize }],
    expectedChange: "Adjust the selected title",
    verification: { regions: ["hero"], viewports: ["desktop" as const, "mobile" as const] },
    baseRevision,
  };
}

async function publicationIdentity(projectDir: string) {
  const publication = await resolveProjectPublication(projectDir);
  return {
    target: publication.target,
    manifest: await readFile(path.join(publication.objectDir, ".codex-design-complete.json")),
    design: await readFile(path.join(publication.objectDir, "design.cxd.json")),
  };
}

afterEach(async () => {
  await Promise.all(
    temporaryRoots.splice(0).map((root) => rm(root, { recursive: true, force: true })),
  );
});

describe("readCollaborationStatus", () => {
  it("projects the current publication and effective feedback without mutating it", async () => {
    const { projectDir } = await createProject();
    await applyWorkspaceOperation(projectDir, commentOperation("comment-1", 0), {
      actor: "user",
      now: fixedNow,
    });
    const publicationRoot = await realpath(projectDir);
    const manifestPath = path.join(publicationRoot, ".codex-design-complete.json");
    const before = canonicalHash(await readJson(manifestPath));

    const status = await readCollaborationStatus(projectDir, { now: fixedNow });

    expect(status).toMatchObject({
      project: expect.any(String),
      revision: 1,
      selectedDirection: { id: "direction-a", revision: 0 },
      feedback: { pending: 1, processing: 0, needsInput: 0, resolved: 0 },
      watcher: { connected: false, count: 0 },
      verification: { status: "ready", reportStatus: "not-run", gateReady: false },
      handoff: { ready: false },
      generation: { status: "idle" },
      target: { drifted: false },
    });
    expect(canonicalHash(await readJson(manifestPath))).toBe(before);
  });

  it("requires both an unexpired claim and its active watcher for effective processing", async () => {
    const { projectDir } = await createProject();
    await applyWorkspaceOperation(projectDir, commentOperation("comment-1", 0), {
      actor: "user",
      now: fixedNow,
    });
    await applyWorkspaceOperation(
      projectDir,
      lifecycleOperation("claim-1", "claimComment", 1, "watcher-1"),
      { actor: "codex", now: fixedNow },
    );

    expect((await readCollaborationStatus(projectDir, { now: fixedNow })).feedback)
      .toMatchObject({ pending: 1, processing: 0 });

    await withWatcherLease(projectDir, {
      id: "watcher-1",
      purpose: "collaboration",
      timeoutMs: 60_000,
      now: fixedNow,
    }, async () => {
      expect((await readCollaborationStatus(projectDir, { now: fixedNow })).feedback)
        .toMatchObject({ pending: 0, processing: 1 });
    });

    expect((await readCollaborationStatus(projectDir, { now: fixedNow })).feedback)
      .toMatchObject({ pending: 1, processing: 0 });

    await withWatcherLease(projectDir, {
      id: "watcher-1",
      purpose: "verification",
      timeoutMs: 60_000,
      now: fixedNow,
    }, async () => {
      expect((await readCollaborationStatus(projectDir, { now: fixedNow })).feedback)
        .toMatchObject({ pending: 1, processing: 0 });
    });
  });

  it("derives waiting and verifying only from a current bound intent and live watcher", async () => {
    const { projectDir } = await createProject();
    const paths = getProjectPaths(projectDir);
    const design = validateDesign(await readJson(paths.design));
    if (design.surface !== "web/app") throw new Error("expected web/app fixture");
    const direction = design.workspace.directions[0]!;
    await writeJsonAtomic(path.join(paths.verification, "intent-r0000.json"), {
      schema: "codex-design.verification-intent",
      project: design.meta.project,
      projectRevision: 0,
      directionId: direction.id,
      directionRevision: direction.revision,
      sourceHash: direction.sourceHash,
      artifactHash: direction.artifactHash,
      createdAt: "2026-07-20T00:00:00.000Z",
    });
    await commitProjectTree(projectDir);

    expect((await readCollaborationStatus(projectDir, { now: fixedNow })).verification)
      .toMatchObject({ status: "waiting-for-codex", intentPath: "verification/intent-r0000.json" });
    await withWatcherLease(projectDir, {
      id: "collaboration-only-watcher",
      purpose: "collaboration",
      timeoutMs: 60_000,
      now: fixedNow,
    }, async () => {
      expect((await readCollaborationStatus(projectDir, { now: fixedNow })).verification)
        .toMatchObject({ status: "waiting-for-codex", intentPath: "verification/intent-r0000.json" });
    });
    await withWatcherLease(projectDir, {
      id: "verification-watcher",
      purpose: "verification",
      timeoutMs: 60_000,
      now: fixedNow,
    }, async () => {
      expect((await readCollaborationStatus(projectDir, { now: fixedNow })).verification)
        .toMatchObject({ status: "verifying", intentPath: "verification/intent-r0000.json" });
    });
  });

  it("uses the exact verification UI status vocabulary", () => {
    const statuses: VerificationUiStatus[] = [
      "ready",
      "waiting-for-codex",
      "verifying",
      "needs-attention",
      "passed",
    ];
    expect(statuses).toHaveLength(5);
  });

  it("shows a current fixable or reject report as needs-attention", async () => {
    const { projectDir } = await createProject();
    const created = await createVerificationIntent(projectDir, { baseRevision: 0, now: fixedNow });
    const paths = getProjectPaths(projectDir);
    const design = validateDesign(await readJson(paths.design));
    if (design.surface !== "web/app") throw new Error("expected web/app fixture");
    const direction = design.workspace.directions[0]!;
    const report = await readJson(paths.report) as Record<string, unknown>;
    await writeJsonAtomic(paths.report, {
      ...report,
      projectRevision: 0,
      artifactHash: direction.artifactHash,
      status: "fixable",
      blocking: [{
        gate: "layout",
        target: "mobile",
        issue: "Title clips at the mobile edge",
        fix: "Reduce the mobile title size",
      }],
      nextAction: "patch",
    });
    await commitProjectTree(projectDir);

    expect(created.intentPath).toBe("verification/intent-r0000.json");
    expect((await readCollaborationStatus(projectDir, { now: fixedNow })).verification)
      .toMatchObject({ status: "needs-attention", reportStatus: "fixable", gateReady: false });
    await withVerificationWatcherLease(projectDir, async () => {
      expect((await readCollaborationStatus(projectDir)).verification)
        .toMatchObject({ status: "verifying", reportStatus: "fixable", gateReady: false });
    });
  });

  it("diffs exact Workbench invalidation categories from authoritative projections", async () => {
    const { projectDir } = await createProject();
    const directions = async () => {
      const design = validateDesign(await readJson(getProjectPaths(projectDir).design));
      if (design.surface !== "web/app") throw new Error("expected web/app fixture");
      return design.workspace.directions;
    };
    const initialStatus = await readCollaborationStatus(projectDir, { now: fixedNow });
    const initialDirections = await directions();
    const before = workbenchEventDigest(initialStatus, initialDirections);
    const addedDirection = workbenchEventDigest(initialStatus, [
      ...initialDirections,
      { ...initialDirections[0]!, id: "direction-b", name: "Editorial Current" },
    ]);
    expect(diffWorkbenchEventDigests(before, addedDirection)).toEqual(["directions-changed"]);
    const verifying = workbenchEventDigest({
      ...initialStatus,
      verification: { ...initialStatus.verification, status: "verifying" },
    }, initialDirections);
    expect(diffWorkbenchEventDigests(before, verifying)).toEqual(["verification-changed"]);

    await withWatcherLease(projectDir, {
      id: "digest-watcher",
      purpose: "collaboration",
      timeoutMs: 60_000,
      now: fixedNow,
    }, async () => {
      const connected = workbenchEventDigest(
        await readCollaborationStatus(projectDir, { now: fixedNow }),
        await directions(),
      );
      expect(diffWorkbenchEventDigests(before, connected)).toEqual(["watcher-changed"]);
    });

    await applyWorkspaceOperation(projectDir, commentOperation("comment-1", 0), {
      actor: "user",
      now: fixedNow,
    });
    const feedback = workbenchEventDigest(
      await readCollaborationStatus(projectDir, { now: fixedNow }),
      await directions(),
    );
    expect(diffWorkbenchEventDigests(before, feedback)).toEqual([
      "revision-changed",
      "feedback-changed",
      "handoff-changed",
    ]);
  });
});

describe("immutable verification intent", () => {
  it("publishes one revision-bound intent without changing design or creating handoff evidence", async () => {
    const { projectDir } = await createProject();
    await applyWorkspaceOperation(projectDir, adjustmentOperation("adjust-1", 0, 72), {
      actor: "user",
      now: fixedNow,
    });
    await applyWorkspaceOperation(projectDir, adjustmentOperation("adjust-2", 1, 76), {
      actor: "user",
      now: fixedNow,
    });
    const oldPublication = await resolveProjectPublication(projectDir);
    const oldManifest = await readFile(path.join(oldPublication.objectDir, ".codex-design-complete.json"));
    const oldDesign = await readFile(path.join(oldPublication.objectDir, "design.cxd.json"));
    const oldReport = await readFile(path.join(oldPublication.objectDir, "verification/report.json"));
    const oldTarget = await readFile(path.join(oldPublication.objectDir, "target-baseline.json"));

    const first = await createVerificationIntent(projectDir, { baseRevision: 2, now: fixedNow });

    expect(first).toEqual({
      idempotent: false,
      revision: 2,
      intentPath: "verification/intent-r0002.json",
    });
    const current = await resolveProjectPublication(projectDir);
    expect(current.target).not.toBe(oldPublication.target);
    expect(await readFile(path.join(current.objectDir, "design.cxd.json"))).toEqual(oldDesign);
    expect(await readFile(path.join(current.objectDir, "verification/report.json"))).toEqual(oldReport);
    expect(await readFile(path.join(current.objectDir, "target-baseline.json"))).toEqual(oldTarget);
    expect(await readdir(path.join(current.objectDir, "handoff"))).toEqual([]);
    expect((await readCurrentVerificationIntent(projectDir))?.intent).toMatchObject({
      projectRevision: 2,
      directionId: "direction-a",
      createdAt: "2026-07-20T00:00:00.000Z",
    });
    expect(await readFile(path.join(oldPublication.objectDir, ".codex-design-complete.json")))
      .toEqual(oldManifest);
    expect(await readFile(path.join(oldPublication.objectDir, "design.cxd.json"))).toEqual(oldDesign);

    const beforeRepeat = await publicationIdentity(projectDir);
    await expect(createVerificationIntent(projectDir, { baseRevision: 2, now: fixedNow }))
      .resolves.toEqual({
        idempotent: true,
        revision: 2,
        intentPath: first.intentPath,
      });
    const afterRepeat = await publicationIdentity(projectDir);
    expect(afterRepeat.target).toBe(beforeRepeat.target);
    expect(afterRepeat.manifest).toEqual(beforeRepeat.manifest);
    expect(afterRepeat.design).toEqual(beforeRepeat.design);
  });

  it("rejects stale revisions and unresolved feedback without moving the pointer", async () => {
    const stale = await createProject();
    const staleBefore = await publicationIdentity(stale.projectDir);
    await expect(createVerificationIntent(stale.projectDir, { baseRevision: 9, now: fixedNow }))
      .rejects.toMatchObject({ code: "revision_conflict" });
    expect(await publicationIdentity(stale.projectDir)).toEqual(staleBefore);

    const unresolved = await createProject();
    await applyWorkspaceOperation(unresolved.projectDir, commentOperation("comment-1", 0), {
      actor: "user",
      now: fixedNow,
    });
    const unresolvedBefore = await publicationIdentity(unresolved.projectDir);
    await expect(createVerificationIntent(unresolved.projectDir, { baseRevision: 1, now: fixedNow }))
      .rejects.toMatchObject({ code: "verification_failed" });
    expect(await publicationIdentity(unresolved.projectDir)).toEqual(unresolvedBefore);
  });

  it("rejects malformed or conflicting current intent bytes without moving the pointer", async () => {
    for (const existing of [
      "{",
      { malformed: true },
      {
        schema: "codex-design.verification-intent",
        project: "wrong-project",
        projectRevision: 0,
        directionId: "direction-a",
        directionRevision: 0,
        sourceHash: "0".repeat(64),
        artifactHash: "0".repeat(64),
        createdAt: "2026-07-20T00:00:00.000Z",
      },
    ]) {
      const { projectDir } = await createProject();
      const paths = getProjectPaths(projectDir);
      const intentPath = path.join(paths.verification, "intent-r0000.json");
      if (typeof existing === "string") await writeFile(intentPath, existing, "utf8");
      else await writeJsonAtomic(intentPath, existing);
      await commitProjectTree(projectDir);
      const before = await publicationIdentity(projectDir);

      await expect(createVerificationIntent(projectDir, { baseRevision: 0, now: fixedNow }))
        .rejects.toMatchObject({ code: "schema_invalid" });
      expect(await publicationIdentity(projectDir)).toEqual(before);
    }
  });

  it("removes current verification evidence only from a later publication", async () => {
    const { projectDir } = await createProject();
    await createVerificationIntent(projectDir, { baseRevision: 0, now: fixedNow });
    const intentPublication = await resolveProjectPublication(projectDir);
    const intentBytes = await readFile(path.join(intentPublication.objectDir, "verification/intent-r0000.json"));
    const intentManifest = await readFile(path.join(intentPublication.objectDir, ".codex-design-complete.json"));

    await applyWorkspaceOperation(projectDir, adjustmentOperation("after-intent", 0, 80), {
      actor: "user",
      now: fixedNow,
    });

    expect(await readCurrentVerificationIntent(projectDir)).toBeUndefined();
    const paths = getProjectPaths(projectDir);
    await expect(access(path.join(paths.verification, "intent-r0000.json")))
      .rejects.toMatchObject({ code: "ENOENT" });
    expect((await readJson(paths.report) as { status: string; projectRevision: number }))
      .toMatchObject({ status: "not-run", projectRevision: 1 });
    expect(await readFile(path.join(intentPublication.objectDir, "verification/intent-r0000.json")))
      .toEqual(intentBytes);
    expect(await readFile(path.join(intentPublication.objectDir, ".codex-design-complete.json")))
      .toEqual(intentManifest);
  });

  it("releases a failed verification lease and returns the durable intent to waiting", async () => {
    const { projectDir } = await createProject();
    await createVerificationIntent(projectDir, { baseRevision: 0, now: fixedNow });
    await expect(withVerificationWatcherLease(projectDir, async (lease) => {
      expect(lease.purpose).toBe("verification");
      expect((await readCollaborationStatus(projectDir)).verification.status).toBe("verifying");
      throw new Error("controlled verifier failure");
    })).rejects.toThrow("controlled verifier failure");

    expect(await readActiveWatcherLeases(projectDir)).toEqual([]);
    expect((await readCollaborationStatus(projectDir)).verification.status)
      .toBe("waiting-for-codex");
    expect((await readCollaborationStatus(projectDir)).handoff.ready).toBe(false);
  });

  it("renews a verification lease past its initial expiry without changing connectedAt", async () => {
    const { projectDir } = await createProject();
    await createVerificationIntent(projectDir, { baseRevision: 0, now: fixedNow });
    const runtime = await resolveProjectRuntimePaths(projectDir);
    let leasePath = "";
    let initialConnectedAt = "";
    let initialExpiresAt = "";

    await withVerificationWatcherLease(projectDir, async (lease) => {
      leasePath = path.join(runtime.watchers, `${lease.id}.json`);
      expect(lease.pid).toBe(process.pid);
      initialConnectedAt = lease.connectedAt;
      initialExpiresAt = lease.expiresAt;
      const renewalDeadline = Date.now() + 1_000;
      let renewed = await readJson(leasePath) as { connectedAt: string; expiresAt: string };
      while (renewed.expiresAt === initialExpiresAt && Date.now() < renewalDeadline) {
        await new Promise((resolve) => setTimeout(resolve, 5));
        renewed = await readJson(leasePath) as { connectedAt: string; expiresAt: string };
      }

      expect(renewed.connectedAt).toBe(initialConnectedAt);
      expect(Date.parse(renewed.expiresAt)).toBeGreaterThan(Date.parse(initialExpiresAt));
      const justPastInitialExpiry = () => new Date(Date.parse(initialExpiresAt) + 1);
      const concurrentStatuses = await Promise.all(Array.from({ length: 8 }, () => (
        readCollaborationStatus(projectDir, { now: justPastInitialExpiry })
      )));
      expect(concurrentStatuses.map(({ verification }) => verification.status))
        .toEqual(Array(8).fill("verifying"));
    }, {
      timeoutMs: 120,
      renewalIntervalMs: 20,
    });

    expect(await readActiveWatcherLeases(projectDir)).toEqual([]);
    expect((await readCollaborationStatus(projectDir)).verification.status)
      .toBe("waiting-for-codex");
    await new Promise((resolve) => setTimeout(resolve, 60));
    await expect(access(leasePath)).rejects.toMatchObject({ code: "ENOENT" });
    expect(await readdir(runtime.watchers)).toEqual([]);
  });

  it("reports both callback and renewal failures without leaving a watcher", async () => {
    const { projectDir } = await createProject();
    const runtime = await resolveProjectRuntimePaths(projectDir);

    let failure: unknown;
    try {
      await withVerificationWatcherLease(projectDir, async () => {
        await new Promise((resolve) => setTimeout(resolve, 60));
        throw new Error("controlled verification callback failure");
      }, {
        timeoutMs: 120,
        renewalIntervalMs: 20,
        writeLeaseAtomic: async () => {
          throw new Error("controlled verification renewal failure");
        },
      });
    } catch (error) {
      failure = error;
    }

    expect(failure).toBeInstanceOf(AggregateError);
    const reasons = (failure as AggregateError).errors.map((error) => String(error));
    expect(reasons.some((reason) => reason.includes("callback failure"))).toBe(true);
    expect(reasons.some((reason) => reason.includes("renewal failed"))).toBe(true);
    expect(await readdir(runtime.watchers)).toEqual([]);
  });
});

describe("bounded watcher leases", () => {
  it("writes one transient lease outside publications and removes only its own file", async () => {
    const { projectDir } = await createProject();
    const publicationBefore = await readlink(projectDir);
    const projectPaths = getProjectPaths(projectDir);
    const designBefore = await readFile(projectPaths.design);
    const designHashBefore = sha256(designBefore);
    const manifestBefore = await readFile(
      path.join(await realpath(projectDir), ".codex-design-complete.json"),
    );
    const runtime = await resolveProjectRuntimePaths(projectDir);
    let leasePath = "";

    await withWatcherLease(projectDir, {
      id: "watcher-test",
      purpose: "collaboration",
      timeoutMs: 2_000,
      now: fixedNow,
    }, async (lease) => {
      leasePath = path.join(runtime.watchers, `${lease.id}.json`);
      expect(await readJson(leasePath)).toEqual({
        schema: "codex-design.watcher-lease",
        id: "watcher-test",
        pid: process.pid,
        purpose: "collaboration",
        connectedAt: "2026-07-20T00:00:00.000Z",
        expiresAt: "2026-07-20T00:00:02.000Z",
      });
      expect(path.dirname(runtime.root)).toBe(path.dirname(projectDir));
      expect(runtime.root.startsWith(`${await realpath(projectDir)}${path.sep}`)).toBe(false);
      const designDuring = await readFile(projectPaths.design);
      expect(designDuring.equals(designBefore)).toBe(true);
      expect(sha256(designDuring)).toBe(designHashBefore);
      expect(designDuring.toString("utf8")).not.toMatch(/runtime|watchers/);
      expect((await readJson(path.join(await realpath(projectDir), ".codex-design-complete.json")) as {
        entries: Array<{ path: string }>;
      }).entries.some(({ path: entry }) => entry.includes("watchers"))).toBe(false);
    });

    await expect(access(leasePath)).rejects.toMatchObject({ code: "ENOENT" });
    expect(await readlink(projectDir)).toBe(publicationBefore);
    const designAfter = await readFile(projectPaths.design);
    expect(designAfter.equals(designBefore)).toBe(true);
    expect(sha256(designAfter)).toBe(designHashBefore);
    expect((await readFile(path.join(await realpath(projectDir), ".codex-design-complete.json")))
      .equals(manifestBefore)).toBe(true);
  });

  it("ignores malformed, expired, and dead-PID files without cleanup writes", async () => {
    const { projectDir } = await createProject();
    const runtime = await resolveProjectRuntimePaths(projectDir);
    await withWatcherLease(projectDir, {
      id: "live-watcher",
      purpose: "collaboration",
      timeoutMs: 60_000,
      now: fixedNow,
    }, async () => {
      await writeFile(path.join(runtime.watchers, "malformed.json"), "{", "utf8");
      await writeJsonAtomic(path.join(runtime.watchers, "expired.json"), {
        schema: "codex-design.watcher-lease",
        id: "expired",
        pid: 111,
        purpose: "collaboration",
        connectedAt: "2026-07-19T23:00:00.000Z",
        expiresAt: "2026-07-19T23:00:01.000Z",
      });
      await writeJsonAtomic(path.join(runtime.watchers, "dead.json"), {
        schema: "codex-design.watcher-lease",
        id: "dead",
        pid: 222,
        purpose: "collaboration",
        connectedAt: "2026-07-20T00:00:00.000Z",
        expiresAt: "2026-07-20T00:01:00.000Z",
      });
      const before = (await readdir(runtime.watchers)).sort();

      const active = await readActiveWatcherLeases(projectDir, {
        now: fixedNow,
        isProcessAlive: (pid) => pid !== 222,
      });

      expect(active.map(({ id }) => id)).toEqual(["live-watcher"]);
      expect((await readdir(runtime.watchers)).sort()).toEqual(before);
    });
  });

  it("does not delete another live lease when an explicit watcher id collides", async () => {
    const { projectDir } = await createProject();
    await withWatcherLease(projectDir, {
      id: "watcher-collision",
      purpose: "collaboration",
      timeoutMs: 60_000,
      now: fixedNow,
    }, async () => {
      await expect(withWatcherLease(projectDir, {
        id: "watcher-collision",
        purpose: "collaboration",
        timeoutMs: 60_000,
        now: fixedNow,
      }, async () => undefined)).rejects.toMatchObject({ code: "revision_conflict" });
      expect((await readActiveWatcherLeases(projectDir, { now: fixedNow })).map(({ id }) => id))
        .toEqual(["watcher-collision"]);
    });
  });

  it("ignores renamed and symlinked leases without deleting or rewriting them", async () => {
    const { projectDir, sourceDir } = await createProject();
    const runtime = await resolveProjectRuntimePaths(projectDir);
    await withWatcherLease(projectDir, {
      id: "live-watcher",
      purpose: "collaboration",
      timeoutMs: 60_000,
      now: fixedNow,
    }, async () => {
      const renamedPath = path.join(runtime.watchers, "renamed.json");
      await writeJsonAtomic(renamedPath, {
        schema: "codex-design.watcher-lease",
        id: "different-id",
        pid: process.pid,
        purpose: "collaboration",
        connectedAt: "2026-07-20T00:00:00.000Z",
        expiresAt: "2026-07-20T00:01:00.000Z",
      });
      const symlinkTarget = path.join(sourceDir, "symlink-target.json");
      await writeJsonAtomic(symlinkTarget, {
        schema: "codex-design.watcher-lease",
        id: "symlinked",
        pid: process.pid,
        purpose: "collaboration",
        connectedAt: "2026-07-20T00:00:00.000Z",
        expiresAt: "2026-07-20T00:01:00.000Z",
      });
      const symlinkPath = path.join(runtime.watchers, "symlinked.json");
      await symlink(symlinkTarget, symlinkPath, "file");
      const renamedBefore = await readFile(renamedPath);
      const targetBefore = await readFile(symlinkTarget);
      const linkBefore = await readlink(symlinkPath);
      const entriesBefore = (await readdir(runtime.watchers)).sort();

      const active = await readActiveWatcherLeases(projectDir, { now: fixedNow });

      expect(active.map(({ id }) => id)).toEqual(["live-watcher"]);
      expect((await readdir(runtime.watchers)).sort()).toEqual(entriesBefore);
      expect((await readFile(renamedPath)).equals(renamedBefore)).toBe(true);
      expect((await readFile(symlinkTarget)).equals(targetBefore)).toBe(true);
      expect(await readlink(symlinkPath)).toBe(linkBefore);
    });
  });

  it("removes its lease when the watcher callback throws", async () => {
    const { projectDir } = await createProject();
    const runtime = await resolveProjectRuntimePaths(projectDir);
    await expect(withWatcherLease(projectDir, {
      id: "throwing-watcher",
      purpose: "collaboration",
      timeoutMs: 60_000,
      now: fixedNow,
    }, async () => {
      expect((await readActiveWatcherLeases(projectDir, { now: fixedNow })).map(({ id }) => id))
        .toEqual(["throwing-watcher"]);
      throw new Error("callback failed");
    })).rejects.toThrow("callback failed");
    expect(await readdir(runtime.watchers)).toEqual([]);
    expect((await readCollaborationStatus(projectDir, { now: fixedNow })).watcher)
      .toMatchObject({ connected: false, count: 0 });
  });

  it("rejects a symlinked runtime directory instead of escaping the control directory", async () => {
    const { projectDir, sourceDir } = await createProject();
    const runtime = await resolveProjectRuntimePaths(projectDir);
    const outside = path.join(sourceDir, "outside-runtime");
    await rm(runtime.root, { recursive: true, force: true });
    await symlink(outside, runtime.root, "dir");

    await expect(withWatcherLease(projectDir, {
      purpose: "collaboration",
      timeoutMs: 100,
    }, async () => undefined)).rejects.toMatchObject({ code: "schema_invalid" });
    await expect(lstat(outside)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("emits connected, multiple authoritative changes, and complete before cleanup", async () => {
    const { projectDir } = await createProject();
    const controller = new AbortController();
    const events: Array<{ event: string; watcherId: string; status: { revision: number } }> = [];
    const stream = watchCollaborationStatus(projectDir, {
      afterRevision: 0,
      timeoutMs: 2_000,
      signal: controller.signal,
    });
    let revision = 0;

    for await (const event of stream) {
      events.push(event);
      if (event.event === "connected") {
        const first = await applyWorkspaceOperation(projectDir, commentOperation("comment-1", 0), {
          actor: "user",
        });
        revision = first.revision;
      } else if (event.event === "change" && event.status.revision === 1) {
        const second = await applyWorkspaceOperation(projectDir, {
          id: "reopen-noop-comment-2",
          op: "addComment",
          target: "comment-2",
          value: { ...commentOperation("comment-2", 1).value, text: "Check spacing" },
          expectedChange: "Record a second feedback item",
          verification: { regions: ["hero"], viewports: ["desktop"] },
          baseRevision: 1,
        }, { actor: "user" });
        revision = second.revision;
      } else if (event.event === "change" && event.status.revision === 2) {
        controller.abort();
      }
    }

    expect(revision).toBe(2);
    expect(events.map(({ event }) => event)).toEqual(["connected", "change", "change", "complete"]);
    expect(events.at(-1)).toMatchObject({ event: "complete", timedOut: false });
    const runtime = await resolveProjectRuntimePaths(projectDir);
    expect(await readdir(runtime.watchers)).toEqual([]);
  });

  it("emits a catch-up change when current revision is newer than afterRevision", async () => {
    const { projectDir } = await createProject();
    await applyWorkspaceOperation(projectDir, commentOperation("comment-1", 0), {
      actor: "user",
    });
    const events: WatchEvent[] = [];
    for await (const event of watchCollaborationStatus(projectDir, {
      afterRevision: 0,
      timeoutMs: 100,
    })) {
      events.push(event);
    }
    expect(events.map(({ event }) => event)).toEqual(["connected", "change", "complete"]);
    expect(events[1]).toMatchObject({ event: "change", status: { revision: 1 } });
  });

  it("cancels the internal watcher promptly when the iterator is returned early", async () => {
    const { projectDir } = await createProject();
    const iterator = watchCollaborationStatus(projectDir, {
      afterRevision: 0,
      timeoutMs: 2_000,
    });
    const connected = await iterator.next();
    expect(connected).toMatchObject({
      done: false,
      value: { event: "connected", status: { watcher: { connected: true } } },
    });
    const startedAt = Date.now();

    const returned = await iterator.return(undefined);

    expect(Date.now() - startedAt).toBeLessThan(750);
    expect(returned.done).toBe(true);
    await expect(iterator.next()).resolves.toMatchObject({ done: true });
    const runtime = await resolveProjectRuntimePaths(projectDir);
    expect(await readdir(runtime.watchers)).toEqual([]);
    expect((await readCollaborationStatus(projectDir)).watcher)
      .toMatchObject({ connected: false, count: 0 });
  });

  it("cancels the internal watcher promptly when a for-await consumer breaks", async () => {
    const { projectDir } = await createProject();
    const events: WatchEvent[] = [];
    const startedAt = Date.now();

    for await (const event of watchCollaborationStatus(projectDir, {
      afterRevision: 0,
      timeoutMs: 2_000,
    })) {
      events.push(event);
      break;
    }

    expect(Date.now() - startedAt).toBeLessThan(750);
    expect(events.map(({ event }) => event)).toEqual(["connected"]);
    const runtime = await resolveProjectRuntimePaths(projectDir);
    expect(await readdir(runtime.watchers)).toEqual([]);
    expect((await readCollaborationStatus(projectDir)).watcher)
      .toMatchObject({ connected: false, count: 0 });
  });

  it("releases the caller abort listener when the worker finishes without another next", async () => {
    const { projectDir } = await createProject();
    const controller = new AbortController();
    let adds = 0;
    let removes = 0;
    const signal = new Proxy(controller.signal, {
      get(target, property) {
        if (property === "addEventListener") {
          return (...args: Parameters<AbortSignal["addEventListener"]>) => {
            if (args[0] === "abort") adds += 1;
            return target.addEventListener(...args);
          };
        }
        if (property === "removeEventListener") {
          return (...args: Parameters<AbortSignal["removeEventListener"]>) => {
            if (args[0] === "abort") removes += 1;
            return target.removeEventListener(...args);
          };
        }
        return Reflect.get(target, property, target);
      },
    });
    const iterator = watchCollaborationStatus(projectDir, {
      afterRevision: 0,
      timeoutMs: 100,
      signal,
    });

    await expect(iterator.next()).resolves.toMatchObject({
      done: false,
      value: { event: "connected" },
    });
    expect({ adds, removes }).toEqual({ adds: 1, removes: 0 });
    const deadline = Date.now() + 1_000;
    while (removes === 0 && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }

    const runtime = await resolveProjectRuntimePaths(projectDir);
    expect(await readdir(runtime.watchers)).toEqual([]);
    expect((await readCollaborationStatus(projectDir)).watcher)
      .toMatchObject({ connected: false, count: 0 });
    expect({ adds, removes }).toEqual({ adds: 1, removes: 1 });

    await expect(iterator.return(undefined)).resolves.toMatchObject({ done: true });
    expect({ adds, removes }).toEqual({ adds: 1, removes: 1 });
  });
});

describe("applyCodexWorkspaceOperation", () => {
  it("requires the exact live collaboration watcher for Codex lifecycle operations", async () => {
    const { projectDir } = await createProject();
    await applyWorkspaceOperation(projectDir, commentOperation("comment-1", 0), {
      actor: "user",
      now: fixedNow,
    });
    const claim = lifecycleOperation("claim-1", "claimComment", 1, "watcher-live");

    await expect(applyCodexWorkspaceOperation(projectDir, claim, { now: fixedNow }))
      .rejects.toMatchObject({ code: "revision_conflict" });

    await withWatcherLease(projectDir, {
      id: "watcher-live",
      purpose: "collaboration",
      timeoutMs: 60_000,
      now: fixedNow,
    }, async () => {
      const result = await applyCodexWorkspaceOperation(projectDir, claim, { now: fixedNow });
      expect(result).toMatchObject({ revision: 2, evidence: { actor: "codex" } });
      await expect(applyCodexWorkspaceOperation(
        projectDir,
        lifecycleOperation("resolve-wrong", "resolveComment", 2, "watcher-other"),
        { now: fixedNow },
      )).rejects.toMatchObject({ code: "revision_conflict" });
      await expect(applyCodexWorkspaceOperation(
        projectDir,
        lifecycleOperation("resolve-without-evidence", "resolveComment", 2, "watcher-live"),
        { now: fixedNow },
      )).rejects.toMatchObject({ code: "schema_invalid" });
      const adjusted = await applyCodexWorkspaceOperation(
        projectDir,
        adjustmentOperation("adjust-live", 2, 82),
        { now: fixedNow },
      );
      expect(adjusted.revision).toBe(3);
      const resolved = await applyCodexWorkspaceOperation(
        projectDir,
        lifecycleOperation("resolve-live", "resolveComment", 3, "watcher-live", ["adjust-live"]),
        { now: fixedNow },
      );
      expect(resolved).toMatchObject({ revision: 4, evidence: { actor: "codex" } });
    });
  });

  it("replaces an unexpired claim whose previous watcher is disconnected", async () => {
    const { projectDir } = await createProject();
    await applyWorkspaceOperation(projectDir, commentOperation("comment-1", 0), {
      actor: "user",
      now: fixedNow,
    });
    await applyWorkspaceOperation(
      projectDir,
      lifecycleOperation("stale-claim", "claimComment", 1, "watcher-gone"),
      { actor: "codex", now: fixedNow },
    );

    await withWatcherLease(projectDir, {
      id: "watcher-new",
      purpose: "collaboration",
      timeoutMs: 60_000,
      now: fixedNow,
    }, async () => {
      const replacement = await applyCodexWorkspaceOperation(
        projectDir,
        lifecycleOperation("replace-disconnected", "claimComment", 2, "watcher-new"),
        { now: fixedNow },
      );
      expect(replacement.revision).toBe(3);
      const design = validateDesign(await readJson(getProjectPaths(projectDir).design));
      expect(design.workspace?.comments[0]).toMatchObject({
        status: "processing",
        claim: { id: "watcher-new" },
      });
    });
  });
});

import { cp, mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { chromium, type Browser, type Page } from "@playwright/test";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { readCollaborationStatus } from "../../src/collaboration.js";
import { canonicalHash, readJson, writeJsonAtomic } from "../../src/fs.js";
import { commitProjectTree, getProjectPaths } from "../../src/project.js";
import { renderProject } from "../../src/renderer.js";
import { validateDesign } from "../../src/schema.js";
import { startWorkbenchServer, type WorkbenchServer } from "../../src/workbench-server.js";
import { applyWorkspaceOperation } from "../../src/workspace-operations.js";
import { initializeWebWorkspace } from "../../src/workspace.js";
import { withWatcherLease } from "../../src/watcher.js";

const fixture = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../fixtures/web-app-source",
);
const at = (iso: string) => () => new Date(iso);

let sourceDir: string;
let projectDir: string;
let server: WorkbenchServer;
let browser: Browser | undefined;

async function openPage(viewport = { width: 1440, height: 900 }): Promise<{
  page: Page;
  consoleErrors: string[];
}> {
  browser ??= await chromium.launch({ headless: true });
  const page = await browser.newPage({ viewport });
  const consoleErrors: string[] = [];
  page.on("console", (message) => {
    if (message.type() === "error") consoleErrors.push(message.text());
  });
  page.on("pageerror", (error) => consoleErrors.push(error.message));
  await page.goto(server.url, { waitUntil: "load" });
  await expect.poll(() => page.locator('[data-testid="local-revision"]').innerText()).toBe("Local r03");
  return { page, consoleErrors };
}

beforeAll(async () => {
  sourceDir = await mkdtemp(path.join(os.tmpdir(), "codex-design-activity-e2e-"));
  await cp(fixture, sourceDir, { recursive: true });
  const paths = await initializeWebWorkspace({
    sourceDir,
    project: "workbench-activity",
    request: "Show only authoritative design activity",
    directions: [
      { id: "direction-a", name: "Signal Chamber", sourceDir },
      { id: "direction-b", name: "Editorial Current", sourceDir },
    ],
    now: at("2026-07-20T00:00:00.000Z"),
  });
  projectDir = paths.root;
  await applyWorkspaceOperation(projectDir, {
    id: "add-feedback",
    op: "addComment",
    target: "comment-title",
    value: {
      directionId: "direction-a",
      target: {
        nodeId: "hero.title",
        bbox: { x: 0.1, y: 0.16, width: 0.5, height: 0.18 },
        viewport: "desktop",
      },
      text: "Strengthen the title hierarchy",
      proposedAdjustments: [],
    },
    expectedChange: "Record title feedback",
    verification: { regions: ["hero.title"], viewports: ["desktop"] },
    baseRevision: 0,
  }, { actor: "user", now: at("2026-07-20T00:01:00.000Z") });
  await applyWorkspaceOperation(projectDir, {
    id: "adjust-title",
    op: "adjustNode",
    target: "hero.title",
    directionId: "direction-a",
    value: [{ property: "fontSize", value: 92 }],
    expectedChange: "Strengthen title hierarchy",
    verification: { regions: ["hero.title"], viewports: ["desktop"] },
    baseRevision: 1,
  }, { actor: "codex", now: at("2026-07-20T00:02:00.000Z") });
  await applyWorkspaceOperation(projectDir, {
    id: "claim-feedback",
    op: "claimComment",
    target: "comment-title",
    value: { claimId: "expired-watcher", leaseMs: 1_000 },
    expectedChange: "Claim title feedback",
    verification: { regions: ["hero.title"], viewports: ["desktop"] },
    baseRevision: 2,
  }, { actor: "codex", now: at("2026-07-20T00:03:00.000Z") });

  const publicationPaths = getProjectPaths(projectDir);
  const design = validateDesign(await readJson(publicationPaths.design));
  if (design.surface !== "web/app") throw new Error("expected web/app fixture");
  const direction = design.workspace.directions.find(({ id }) => id === design.workspace.selectedDirectionId)!;
  await writeJsonAtomic(path.join(publicationPaths.verification, "intent-r0003.json"), {
    schema: "codex-design.verification-intent",
    project: design.meta.project,
    projectRevision: 3,
    directionId: direction.id,
    directionRevision: direction.revision,
    sourceHash: direction.sourceHash,
    artifactHash: direction.artifactHash,
    createdAt: "2026-07-20T00:04:00.000Z",
  });
  await commitProjectTree(projectDir);
  await renderProject(projectDir);
  server = await startWorkbenchServer({ projectDir, port: 0, token: "activity-token" });
}, 30_000);

afterAll(async () => {
  await browser?.close();
  await server?.close();
  await rm(sourceDir, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
});

describe("truthful Activity projection", () => {
  it("derives stable newest-first rows and effective feedback from authoritative records", async () => {
    const status = await readCollaborationStatus(projectDir, {
      now: at("2026-07-20T00:05:00.000Z"),
      isProcessAlive: () => false,
    });
    expect(status.activity.map(({ id }) => id)).toEqual([
      "verification:r3",
      "operation:adjust-title",
      expect.stringMatching(/^snapshot:/),
      "feedback:comment-title",
    ]);
    expect(status.activity.find(({ id }) => id === "feedback:comment-title")).toMatchObject({
      type: "feedback",
      status: "pending",
      revision: 1,
      createdAt: "2026-07-20T00:01:00.000Z",
      target: { kind: "comment", commentId: "comment-title", nodeId: "hero.title" },
    });
    expect(status.activity.find(({ id }) => id === "operation:adjust-title")).toMatchObject({
      type: "operation",
      status: "completed",
      actor: "codex",
      revision: 2,
      createdAt: "2026-07-20T00:02:00.000Z",
      target: { kind: "node", directionId: "direction-a", nodeId: "hero.title" },
    });
    expect(status.activity.find(({ type }) => type === "verification")).toMatchObject({
      status: "waiting",
      target: {
        kind: "verification",
        intentPath: "verification/intent-r0003.json",
        reportPath: "verification/report.json",
        gateReady: false,
      },
    });
    expect(status.handoff).toEqual({ ready: false, reason: "feedback-not-ready" });
    expect(status).not.toHaveProperty("activityLog");
    expect(JSON.stringify(status.activity)).not.toMatch(/reasoning|thinking|model[- ]?thought/i);
  });

  it("keeps legacy diffs readable without inventing an actor or timestamp", async () => {
    const legacy = await initializeWebWorkspace({
      sourceDir,
      project: `activity-legacy-${Date.now()}`,
      request: "Read legacy immutable evidence truthfully",
      directions: [{ id: "direction-a", name: "Signal Chamber", sourceDir }],
      now: at("2026-07-20T01:00:00.000Z"),
    });
    await applyWorkspaceOperation(legacy.root, {
      id: "legacy-adjust",
      op: "adjustNode",
      target: "hero.title",
      directionId: "direction-a",
      value: [{ property: "fontSize", value: 88 }],
      expectedChange: "Represent a legacy adjustment",
      verification: { regions: ["hero.title"], viewports: ["desktop"] },
      baseRevision: 0,
    }, { actor: "codex", now: at("2026-07-20T01:01:00.000Z") });
    const paths = getProjectPaths(legacy.root);
    const design = validateDesign(await readJson(paths.design));
    const record = design.meta.appliedOperations["legacy-adjust"]!;
    const diffPath = path.join(paths.root, ...record.diffPath.split("/"));
    const diff = await readJson(diffPath) as Record<string, unknown>;
    delete diff.evidence;
    record.diffHash = canonicalHash(diff);
    await writeJsonAtomic(diffPath, diff);
    await writeJsonAtomic(paths.design, design);
    await commitProjectTree(legacy.root);

    const status = await readCollaborationStatus(legacy.root);
    expect(status.activity.some(({ id }) => id === "operation:legacy-adjust")).toBe(false);
    expect(status.activity).toEqual([
      expect.objectContaining({ type: "snapshot", revision: 1, createdAt: "2026-07-20T01:01:00.000Z" }),
    ]);
    expect(JSON.stringify(status.activity)).not.toContain('"actor":"codex"');
  });
  it("rejects immutable evidence whose result revision disagrees with its applied record", async () => {
    const inconsistent = await initializeWebWorkspace({
      sourceDir,
      project: `activity-inconsistent-${Date.now()}`,
      request: "Reject internally inconsistent immutable evidence",
      directions: [{ id: "direction-a", name: "Signal Chamber", sourceDir }],
      now: at("2026-07-20T02:00:00.000Z"),
    });
    await applyWorkspaceOperation(inconsistent.root, {
      id: "inconsistent-adjust",
      op: "adjustNode",
      target: "hero.title",
      directionId: "direction-a",
      value: [{ property: "fontSize", value: 90 }],
      expectedChange: "Create evidence for consistency validation",
      verification: { regions: ["hero.title"], viewports: ["desktop"] },
      baseRevision: 0,
    }, { actor: "codex", now: at("2026-07-20T02:01:00.000Z") });
    const paths = getProjectPaths(inconsistent.root);
    const design = validateDesign(await readJson(paths.design));
    const record = design.meta.appliedOperations["inconsistent-adjust"]!;
    const diffPath = path.join(paths.root, ...record.diffPath.split("/"));
    const diff = await readJson(diffPath) as Record<string, unknown>;
    (diff.evidence as Record<string, unknown>).resultRevision = 99;
    record.diffHash = canonicalHash(diff);
    await writeJsonAtomic(diffPath, diff);
    await writeJsonAtomic(paths.design, design);
    await commitProjectTree(inconsistent.root);

    await expect(readCollaborationStatus(inconsistent.root)).rejects.toThrow(
      /immutable activity evidence mismatch/i,
    );
  });

  it("binds every effective feedback lifecycle state to its matching immutable event", async () => {
    const lifecycle = await initializeWebWorkspace({
      sourceDir,
      project: `activity-lifecycle-${Date.now()}`,
      request: "Project feedback lifecycle evidence truthfully",
      directions: [{ id: "direction-a", name: "Signal Chamber", sourceDir }],
      now: at("2026-07-20T04:00:00.000Z"),
    });
    const operation = (id: string, op: string, baseRevision: number, value?: unknown) => ({
      id,
      op,
      target: "comment-lifecycle",
      ...(value === undefined ? {} : { value }),
      expectedChange: `${op} lifecycle feedback`,
      verification: { regions: ["hero.title"], viewports: ["desktop"] },
      baseRevision,
    });
    const feedback = async (now: string) => (await readCollaborationStatus(lifecycle.root, {
      now: at(now),
      isProcessAlive: () => true,
    })).activity.find(({ id }) => id === "feedback:comment-lifecycle");

    await applyWorkspaceOperation(lifecycle.root, {
      ...operation("lifecycle-add", "addComment", 0),
      value: {
        directionId: "direction-a",
        target: {
          nodeId: "hero.title",
          bbox: { x: 0.1, y: 0.1, width: 0.5, height: 0.2 },
          viewport: "desktop",
        },
        text: "Trace every feedback state",
        proposedAdjustments: [],
      },
    } as Parameters<typeof applyWorkspaceOperation>[1], {
      actor: "user",
      now: at("2026-07-20T04:01:00.000Z"),
    });
    expect(await feedback("2026-07-20T04:01:01.000Z")).toMatchObject({
      status: "pending", revision: 1, createdAt: "2026-07-20T04:01:00.000Z", actor: "user",
    });

    await withWatcherLease(lifecycle.root, {
      id: "lifecycle-watcher",
      purpose: "collaboration",
      timeoutMs: 60_000,
      now: at("2026-07-20T04:02:00.000Z"),
      isProcessAlive: () => true,
    }, async () => {
      await applyWorkspaceOperation(lifecycle.root, {
        ...operation("lifecycle-claim", "claimComment", 1),
        value: { claimId: "lifecycle-watcher", leaseMs: 60_000 },
      } as Parameters<typeof applyWorkspaceOperation>[1], {
        actor: "codex",
        now: at("2026-07-20T04:02:05.000Z"),
      });
      expect(await feedback("2026-07-20T04:02:06.000Z")).toMatchObject({
        status: "processing", revision: 2, createdAt: "2026-07-20T04:02:05.000Z", actor: "codex",
      });

      await applyWorkspaceOperation(lifecycle.root, {
        ...operation("lifecycle-input", "requestCommentInput", 2),
        value: { claimId: "lifecycle-watcher", reason: "Choose the title density" },
      } as Parameters<typeof applyWorkspaceOperation>[1], {
        actor: "codex",
        now: at("2026-07-20T04:02:15.000Z"),
      });
      expect(await feedback("2026-07-20T04:02:16.000Z")).toMatchObject({
        status: "needs-input", revision: 3, createdAt: "2026-07-20T04:02:15.000Z", actor: "codex",
      });

      await applyWorkspaceOperation(lifecycle.root, {
        ...operation("lifecycle-reopen", "reopenComment", 3),
      } as Parameters<typeof applyWorkspaceOperation>[1], {
        actor: "user",
        now: at("2026-07-20T04:02:25.000Z"),
      });
      expect(await feedback("2026-07-20T04:02:26.000Z")).toMatchObject({
        status: "pending", revision: 4, createdAt: "2026-07-20T04:02:25.000Z", actor: "user",
      });

      await applyWorkspaceOperation(lifecycle.root, {
        ...operation("lifecycle-claim-again", "claimComment", 4),
        value: { claimId: "lifecycle-watcher", leaseMs: 60_000 },
      } as Parameters<typeof applyWorkspaceOperation>[1], {
        actor: "codex",
        now: at("2026-07-20T04:02:35.000Z"),
      });
      await applyWorkspaceOperation(lifecycle.root, {
        id: "lifecycle-adjust",
        op: "adjustNode",
        target: "hero.title",
        directionId: "direction-a",
        value: [{ property: "fontSize", value: 82 }],
        expectedChange: "Apply the chosen title density",
        verification: { regions: ["hero.title"], viewports: ["desktop"] },
        baseRevision: 5,
      }, {
        actor: "codex",
        now: at("2026-07-20T04:02:40.000Z"),
      });
      await applyWorkspaceOperation(lifecycle.root, {
        ...operation("lifecycle-resolve", "resolveComment", 6),
        value: {
          claimId: "lifecycle-watcher",
          resolution: "Applied the chosen density",
          operationIds: ["lifecycle-adjust"],
        },
      } as Parameters<typeof applyWorkspaceOperation>[1], {
        actor: "codex",
        now: at("2026-07-20T04:02:45.000Z"),
      });
      expect(await feedback("2026-07-20T04:02:46.000Z")).toMatchObject({
        status: "resolved", revision: 7, createdAt: "2026-07-20T04:02:45.000Z", actor: "codex",
      });
    });
  });

  it("uses the last real pending event after claim expiry and omits incomplete lifecycle evidence", async () => {
    const expired = await initializeWebWorkspace({
      sourceDir,
      project: `activity-expiry-${Date.now()}`,
      request: "Keep expired feedback timing authoritative",
      directions: [{ id: "direction-a", name: "Signal Chamber", sourceDir }],
      now: at("2026-07-20T05:00:00.000Z"),
    });
    await applyWorkspaceOperation(expired.root, {
      id: "expiry-add",
      op: "addComment",
      target: "comment-expiry",
      value: {
        directionId: "direction-a",
        target: { bbox: { x: 0.1, y: 0.1, width: 0.4, height: 0.2 }, viewport: "desktop" },
        text: "Do not timestamp expiry as new work",
        proposedAdjustments: [],
      },
      expectedChange: "Add expiring feedback",
      verification: { regions: ["full-stage"], viewports: ["desktop"] },
      baseRevision: 0,
    }, { actor: "user", now: at("2026-07-20T05:01:00.000Z") });
    await applyWorkspaceOperation(expired.root, {
      id: "expiry-claim",
      op: "claimComment",
      target: "comment-expiry",
      value: { claimId: "expiry-watcher", leaseMs: 1_000 },
      expectedChange: "Claim expiring feedback",
      verification: { regions: ["full-stage"], viewports: ["desktop"] },
      baseRevision: 1,
    }, {
      actor: "codex",
      now: at("2026-07-20T05:02:00.000Z"),
      activeWatcherIds: async () => new Set(["expiry-watcher"]),
    });
    const expiredStatus = await readCollaborationStatus(expired.root, {
      now: at("2026-07-20T05:02:02.000Z"),
      isProcessAlive: () => false,
    });
    expect(expiredStatus.activity.find(({ id }) => id === "feedback:comment-expiry")).toMatchObject({
      status: "pending", revision: 1, createdAt: "2026-07-20T05:01:00.000Z", actor: "user",
    });

    const paths = getProjectPaths(expired.root);
    const design = validateDesign(await readJson(paths.design));
    const record = design.meta.appliedOperations["expiry-add"]!;
    const diffPath = path.join(paths.root, ...record.diffPath.split("/"));
    const diff = await readJson(diffPath) as Record<string, unknown>;
    delete diff.evidence;
    record.diffHash = canonicalHash(diff);
    await writeJsonAtomic(diffPath, diff);
    await writeJsonAtomic(paths.design, design);
    await commitProjectTree(expired.root);

    const incomplete = await readCollaborationStatus(expired.root, {
      now: at("2026-07-20T05:02:02.000Z"),
      isProcessAlive: () => false,
    });
    expect(incomplete.activity.some(({ id }) => id === "feedback:comment-expiry")).toBe(false);
  });
});

describe("truthful Activity drawer", () => {
  it("surfaces the blocking finding and viewport when verification needs attention", async () => {
    browser ??= await chromium.launch({ headless: true });
    const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
    await page.route("**/api/state", async (route) => {
      const response = await route.fetch();
      const payload = await response.json() as Record<string, any>;
      payload.collaboration.verification.status = "needs-attention";
      payload.collaboration.verification.reportStatus = "fixable";
      const verification = payload.collaboration.activity.find(
        (item: Record<string, unknown>) => item.type === "verification",
      );
      verification.status = "failed";
      verification.target.reportStatus = "fixable";
      verification.target.findings = [{
        gate: "layout",
        target: "390x844 hero.title",
        issue: "Title clips on the mobile viewport",
      }];
      await route.fulfill({ response, json: payload });
    });
    try {
      await page.goto(server.url, { waitUntil: "load" });
      const action = page.locator('[data-testid="verification-action"]');
      await expect.poll(() => action.innerText()).toBe("Needs attention");
      expect(await action.getAttribute("title")).toContain("Title clips on the mobile viewport");
      expect(await action.getAttribute("title")).toContain("390x844");
    } finally {
      await page.close();
    }
  });

  it("removes both closed left drawers from the keyboard and accessibility tree", async () => {
    const { page } = await openPage();
    try {
      const activity = page.locator('[data-testid="activity-drawer"]');
      const directions = page.locator('[data-testid="left-drawer"]');
      const inertState = (locator: typeof activity) => locator.evaluate((element) => ({
        attribute: element.hasAttribute("inert"),
        property: (element as HTMLElement & { inert: boolean }).inert,
      }));
      expect(await inertState(activity)).toEqual({ attribute: true, property: true });
      expect(await inertState(directions)).toEqual({ attribute: true, property: true });

      await page.locator('[data-testid="activity-trigger"]').click();
      expect(await inertState(activity)).toEqual({ attribute: false, property: false });
      expect(await inertState(directions)).toEqual({ attribute: true, property: true });
      await page.keyboard.press("Escape");

      await page.locator('[data-testid="direction-trigger"]').click();
      expect(await inertState(activity)).toEqual({ attribute: true, property: true });
      expect(await inertState(directions)).toEqual({ attribute: false, property: false });
      await page.keyboard.press("Escape");
      expect(await inertState(activity)).toEqual({ attribute: true, property: true });
      expect(await inertState(directions)).toEqual({ attribute: true, property: true });
    } finally {
      await page.close();
    }
  });

  it("moves focus to semantic detail for every evidence target and keeps Tab contained", async () => {
    browser ??= await chromium.launch({ headless: true });
    const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
    await page.route("**/api/state", async (route) => {
      const response = await route.fetch();
      const payload = await response.json() as Record<string, any>;
      payload.collaboration.activity.push(
        {
          id: "direction:review",
          type: "direction",
          status: "selected",
          revision: payload.revision,
          createdAt: "2026-07-20T00:05:00.000Z",
          summary: "Selected direction Signal Chamber",
          target: { kind: "direction", directionId: "direction-a" },
          actor: "user",
        },
        {
          id: "handoff:review",
          type: "handoff",
          status: "created",
          revision: payload.revision,
          createdAt: "2026-07-20T00:06:00.000Z",
          summary: "Handoff request created for Codex",
          target: { kind: "handoff", requestPath: "requests/generate-r0003.json" },
        },
      );
      await route.fulfill({ response, json: payload });
    });
    try {
      await page.goto(server.url, { waitUntil: "load" });
      await expect.poll(() => page.locator('[data-testid="local-revision"]').innerText()).toBe("Local r03");
      await page.locator('[data-testid="activity-trigger"]').click();
      const ids = [
        "verification:r3",
        "operation:adjust-title",
        await page.locator('[data-activity-id^="snapshot:"]').getAttribute("data-activity-id"),
        "direction:review",
        "handoff:review",
      ];
      for (const id of ids) {
        if (id === null) throw new Error("Expected a snapshot Activity id");
        await page.locator(`[data-activity-id="${id}"]`).click();
        const detail = page.locator('[data-testid="activity-detail"]');
        expect(await detail.isVisible()).toBe(true);
        expect(await detail.evaluate((element) => element === document.activeElement)).toBe(true);
        await page.keyboard.press("Tab");
        expect(await page.evaluate(() => (
          document.querySelector('[data-testid="activity-drawer"]')?.contains(document.activeElement)
        ))).toBe(true);
      }
    } finally {
      await page.close();
    }
  });

  it("retains semantic Activity focus across real SSE refreshes without stealing closed-drawer focus", async () => {
    const focusProject = await initializeWebWorkspace({
      sourceDir,
      project: `activity-sse-focus-${Date.now()}`,
      request: "Retain Activity focus across authoritative SSE refreshes",
      directions: [{ id: "direction-a", name: "Signal Chamber", sourceDir }],
      now: at("2026-07-20T06:00:00.000Z"),
    });
    await applyWorkspaceOperation(focusProject.root, {
      id: "focus-add-comment",
      op: "addComment",
      target: "comment-focus",
      value: {
        directionId: "direction-a",
        target: {
          nodeId: "hero.title",
          bbox: { x: 0.1, y: 0.12, width: 0.5, height: 0.2 },
          viewport: "desktop",
        },
        text: "Keep focus on this Activity row",
        proposedAdjustments: [],
      },
      expectedChange: "Add focus retention feedback",
      verification: { regions: ["hero.title"], viewports: ["desktop"] },
      baseRevision: 0,
    }, { actor: "user", now: at("2026-07-20T06:01:00.000Z") });
    const focusPaths = getProjectPaths(focusProject.root);
    const focusDesign = validateDesign(await readJson(focusPaths.design));
    if (focusDesign.surface !== "web/app") throw new Error("expected web/app focus fixture");
    const focusDirection = focusDesign.workspace.directions[0]!;
    await writeJsonAtomic(path.join(focusPaths.verification, "intent-r0001.json"), {
      schema: "codex-design.verification-intent",
      project: focusDesign.meta.project,
      projectRevision: 1,
      directionId: focusDirection.id,
      directionRevision: focusDirection.revision,
      sourceHash: focusDirection.sourceHash,
      artifactHash: focusDirection.artifactHash,
      createdAt: "2026-07-20T06:01:30.000Z",
    });
    await commitProjectTree(focusProject.root);
    await renderProject(focusProject.root);
    const focusServer = await startWorkbenchServer({
      projectDir: focusProject.root,
      port: 0,
      token: "activity-sse-focus-token",
    });
    browser ??= await chromium.launch({ headless: true });
    const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
    const indicator = page.locator('[data-testid="watcher-connected"]');
    const drawer = page.locator('[data-testid="activity-drawer"]');
    try {
      await page.goto(focusServer.url, { waitUntil: "load" });
      await expect.poll(() => page.locator('[data-testid="local-revision"]').innerText()).toBe("Local r01");
      await page.locator('[data-testid="activity-trigger"]').click();

      const feedbackRow = page.locator('[data-activity-id="feedback:comment-focus"]');
      await feedbackRow.focus();
      await withWatcherLease(focusProject.root, {
        id: "row-focus-watcher",
        purpose: "collaboration",
        timeoutMs: 5_000,
      }, async () => {
        await expect.poll(() => indicator.isVisible(), { timeout: 5_000 }).toBe(true);
        expect(await page.locator('[data-activity-id="feedback:comment-focus"]').evaluate(
          (element) => element === document.activeElement,
        )).toBe(true);
        expect(await page.locator('[data-activity-live]').innerText()).toBe("Codex connected.");
      });
      await expect.poll(() => indicator.isHidden(), { timeout: 5_000 }).toBe(true);
      expect(await page.locator('[data-activity-id="feedback:comment-focus"]').evaluate(
        (element) => element === document.activeElement,
      )).toBe(true);

      await page.locator('[data-activity-id="verification:r1"]').click();
      const detail = page.locator('[data-testid="activity-detail"]');
      expect(await detail.evaluate((element) => element === document.activeElement)).toBe(true);
      await withWatcherLease(focusProject.root, {
        id: "detail-focus-watcher",
        purpose: "collaboration",
        timeoutMs: 5_000,
      }, async () => {
        await expect.poll(() => indicator.isVisible(), { timeout: 5_000 }).toBe(true);
        expect(await detail.evaluate((element) => element === document.activeElement)).toBe(true);
      });
      await expect.poll(() => indicator.isHidden(), { timeout: 5_000 }).toBe(true);
      expect(await detail.evaluate((element) => element === document.activeElement)).toBe(true);

      await applyWorkspaceOperation(focusProject.root, {
        id: "focus-remove-current-intent",
        op: "createSnapshot",
        target: "direction-a",
        label: "Invalidate the current verification intent",
        expectedChange: "Advance the authoritative revision",
        verification: { regions: ["full-stage"], viewports: ["desktop"] },
        baseRevision: 1,
      }, { actor: "user", now: at("2026-07-20T06:02:00.000Z") });
      await expect.poll(() => page.locator('[data-testid="local-revision"]').innerText(), { timeout: 5_000 })
        .toBe("Local r02");
      expect(await page.locator('[data-activity-id="verification:r1"]').count()).toBe(0);
      expect(await drawer.evaluate((element) => element.contains(document.activeElement))).toBe(true);
      expect(await page.evaluate(() => document.activeElement === document.body)).toBe(false);

      await page.keyboard.press("Escape");
      const annotate = page.locator('[data-testid="annotate-toggle"]');
      await annotate.focus();
      await withWatcherLease(focusProject.root, {
        id: "outside-focus-watcher",
        purpose: "collaboration",
        timeoutMs: 5_000,
      }, async () => {
        await expect.poll(() => indicator.isVisible(), { timeout: 5_000 }).toBe(true);
        expect(await annotate.evaluate((element) => element === document.activeElement)).toBe(true);
        expect(await drawer.getAttribute("data-open")).toBe("false");
      });
    } finally {
      await page.close();
      await focusServer.close();
    }
  });

  it("opens a cross-direction mobile comment on its typed canvas before allowing save", async () => {
    const context = await initializeWebWorkspace({
      sourceDir,
      project: `activity-comment-context-${Date.now()}`,
      request: "Open Activity comments on their authoritative canvas context",
      directions: [
        { id: "direction-a", name: "Signal Chamber", sourceDir },
        { id: "direction-b", name: "Editorial Current", sourceDir },
      ],
      now: at("2026-07-20T03:00:00.000Z"),
    });
    await applyWorkspaceOperation(context.root, {
      id: "add-mobile-feedback",
      op: "addComment",
      target: "comment-mobile-b",
      value: {
        directionId: "direction-b",
        target: {
          nodeId: "hero.title",
          bbox: { x: 0.08, y: 0.12, width: 0.58, height: 0.2 },
          viewport: "mobile",
        },
        text: "Check the mobile title on direction B",
        proposedAdjustments: [],
      },
      expectedChange: "Record direction B mobile feedback",
      verification: { regions: ["hero.title"], viewports: ["mobile"] },
      baseRevision: 0,
    }, { actor: "user", now: at("2026-07-20T03:01:00.000Z") });
    const localServer = await startWorkbenchServer({
      projectDir: context.root,
      port: 0,
      token: "activity-comment-context-token",
    });
    browser ??= await chromium.launch({ headless: true });
    const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
    const commentPosts: Array<Record<string, unknown>> = [];
    let canvasRequested = false;
    let releaseCanvas = () => undefined;
    const canvasGate = new Promise<void>((resolve) => { releaseCanvas = resolve; });
    await page.route("**/canvas/direction-b/canvas.html**", async (route) => {
      canvasRequested = true;
      await canvasGate;
      await route.continue();
    });
    page.on("request", (request) => {
      if (new URL(request.url()).pathname !== "/api/comments") return;
      const body = request.postDataJSON();
      if (typeof body === "object" && body !== null) commentPosts.push(body as Record<string, unknown>);
    });
    try {
      await page.goto(localServer.url, { waitUntil: "load" });
      await expect.poll(() => page.locator('[data-testid="local-revision"]').innerText()).toBe("Local r01");
      expect(await page.locator('[data-testid="canvas-frame"]').getAttribute("src"))
        .toContain("/canvas/direction-a/canvas.html");

      await page.locator('[data-testid="activity-trigger"]').click();
      await page.locator('[data-activity-id="feedback:comment-mobile-b"]').click();

      await expect.poll(() => canvasRequested, { timeout: 2_000 }).toBe(true);
      expect(await page.locator('[data-testid="right-panel"]').getAttribute("data-open")).toBe("false");
      releaseCanvas();

      await expect.poll(() => page.locator('[data-testid="local-revision"]').innerText(), { timeout: 8_000 })
        .toBe("Local r02");
      await expect.poll(() => page.locator('[data-testid="canvas-frame"]').getAttribute("src"))
        .toContain("/canvas/direction-b/canvas.html");
      await expect.poll(() => page.locator('[data-testid="canvas-viewport"]').getAttribute("data-ready"))
        .toBe("true");
      expect(await page.locator('[data-testid="canvas-viewport"]').getAttribute("data-breakpoint")).toBe("mobile");
      expect(await page.locator('[data-testid="comment-pin"][data-comment-id="comment-mobile-b"]').isVisible())
        .toBe(true);
      expect(await page.locator('[data-comment-input]').evaluate((element) => element === document.activeElement))
        .toBe(true);
      if (process.env.CXD_TASK6_CAPTURE === "1") {
        await page.screenshot({ path: "/tmp/codex-design-task6-comment-context-fix.png", fullPage: true });
      }

      await page.locator('[data-comment-input]').fill("A follow-up in the same mobile context");
      await page.locator('[data-save-comment]').click();
      await expect.poll(() => commentPosts.length).toBe(1);
      expect(commentPosts[0]).toMatchObject({
        value: {
          directionId: "direction-b",
          target: { viewport: "mobile" },
        },
        verification: { viewports: ["mobile"] },
        baseRevision: 2,
      });
    } finally {
      releaseCanvas();
      await page.close();
      await localServer.close();
    }
  });

  it("starts closed, overlays the unchanged desktop canvas, traps focus, and opens real row targets", async () => {
    const { page, consoleErrors } = await openPage();
    try {
      const canvasBefore = await page.locator('[data-testid="canvas-frame"]').boundingBox();
      const trigger = page.locator('[data-testid="activity-trigger"]');
      expect((await trigger.innerText()).replace(/\s+/g, " ")).toBe("Activity 1");
      expect(await page.locator('[data-testid="activity-drawer"]').getAttribute("data-open")).toBe("false");
      expect(await page.locator('[data-testid="watcher-connected"]').isHidden()).toBe(true);

      await trigger.click();
      expect(await page.locator('[data-testid="activity-drawer"]').getAttribute("data-open")).toBe("true");
      expect(await page.locator('[data-testid="canvas-frame"]').boundingBox()).toEqual(canvasBefore);
      if (process.env.CXD_TASK6_CAPTURE === "1") {
        await page.waitForTimeout(220);
        await page.screenshot({ path: "/tmp/codex-design-task6-desktop-activity.png", fullPage: true });
      }
      expect(await page.locator('[data-testid="activity-list"]').getAttribute("role")).toBe("list");
      expect(await page.locator('[data-activity-status="pending"]').innerText()).toContain("Pending");
      for (let index = 0; index < 8; index += 1) {
        await page.keyboard.press("Tab");
        expect(await page.evaluate(() => (
          document.querySelector('[data-testid="activity-drawer"]')?.contains(document.activeElement)
        ))).toBe(true);
      }

      await page.keyboard.press("Escape");
      expect(await page.locator('[data-testid="activity-drawer"]').getAttribute("data-open")).toBe("false");
      expect(await trigger.evaluate((element) => element === document.activeElement)).toBe(true);

      await trigger.click();
      await page.locator('[data-activity-id="feedback:comment-title"]').click();
      expect(await page.locator('[data-testid="activity-drawer"]').getAttribute("data-open")).toBe("false");
      expect(await page.locator('[data-testid="right-panel"]').getAttribute("data-open")).toBe("true");
      expect(await page.locator('[data-testid="comment-pin"][data-comment-id="comment-title"]').isVisible()).toBe(true);

      await page.keyboard.press("Escape");
      await trigger.click();
      await page.locator('[data-activity-id="verification:r3"]').click();
      expect(await page.locator('[data-testid="activity-detail"]').innerText()).toContain("verification/intent-r0003.json");
      expect(await page.locator('[data-testid="activity-detail"]').innerText()).toContain("Not run");
      expect(consoleErrors).toEqual([]);
    } finally {
      await page.close();
    }
  });

  it("shows watcher presence only for a live bounded lease", async () => {
    const { page } = await openPage();
    try {
      const indicator = page.locator('[data-testid="watcher-connected"]');
      expect(await indicator.isHidden()).toBe(true);
      await withWatcherLease(projectDir, {
        id: "browser-live-watcher",
        purpose: "collaboration",
        timeoutMs: 5_000,
      }, async () => {
        await expect.poll(() => indicator.isVisible(), { timeout: 5_000 }).toBe(true);
        expect(await indicator.innerText()).toContain("Codex connected");
      });
      await expect.poll(() => indicator.isHidden(), { timeout: 5_000 }).toBe(true);
    } finally {
      await page.close();
    }
  });

  it("keeps live watcher presence visibly legible on the 390px toolbar without overflow", async () => {
    const { page } = await openPage({ width: 390, height: 844 });
    try {
      const indicator = page.locator('[data-testid="watcher-connected"]');
      await withWatcherLease(projectDir, {
        id: "mobile-live-watcher",
        purpose: "collaboration",
        timeoutMs: 5_000,
      }, async () => {
        await expect.poll(() => indicator.isVisible(), { timeout: 5_000 }).toBe(true);
        const indicatorBox = await indicator.boundingBox();
        const dotBox = await indicator.locator('span[aria-hidden="true"]').boundingBox();
        expect(indicatorBox?.width).toBeGreaterThanOrEqual(14);
        expect(indicatorBox?.height).toBeGreaterThanOrEqual(14);
        expect(dotBox?.width).toBeGreaterThanOrEqual(6);
        expect(dotBox?.height).toBeGreaterThanOrEqual(6);
        expect((indicatorBox?.x ?? -1) + (indicatorBox?.width ?? 0)).toBeLessThanOrEqual(390);
        expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
        if (process.env.CXD_TASK6_CAPTURE === "1") {
          await page.screenshot({ path: "/tmp/codex-design-task6-mobile-watcher-fix.png", fullPage: true });
        }
      });
    } finally {
      await page.close();
    }
  });

  it("fits the mobile viewport and preserves status updates without drawer motion", async () => {
    const { page, consoleErrors } = await openPage({ width: 390, height: 844 });
    try {
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
      const canvasBefore = await page.locator('[data-testid="canvas-frame"]').boundingBox();
      await page.locator('[data-testid="activity-trigger"]').click();
      expect(await page.locator('[data-testid="canvas-frame"]').boundingBox()).toEqual(canvasBefore);
      await expect.poll(async () => (await page.locator('[data-testid="activity-drawer"]').boundingBox())?.x)
        .toBeGreaterThanOrEqual(0);
      const drawer = await page.locator('[data-testid="activity-drawer"]').boundingBox();
      expect(drawer?.x).toBeGreaterThanOrEqual(0);
      expect((drawer?.x ?? 0) + (drawer?.width ?? 0)).toBeLessThanOrEqual(390);
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
      if (process.env.CXD_TASK6_CAPTURE === "1") {
        await page.screenshot({ path: "/tmp/codex-design-task6-mobile-activity.png", fullPage: true });
      }

      await page.emulateMedia({ reducedMotion: "reduce" });
      expect(await page.locator('[data-testid="activity-drawer"]').evaluate(
        (element) => getComputedStyle(element).transitionDuration,
      )).toMatch(/^(0s|0\.001ms)(, (0s|0\.001ms))*$/);
      expect(await page.locator('[data-activity-status="pending"]').innerText()).toContain("Pending");
      if (process.env.CXD_TASK6_CAPTURE === "1") {
        await page.screenshot({ path: "/tmp/codex-design-task6-reduced-motion.png", fullPage: true });
      }
      expect(consoleErrors).toEqual([]);
    } finally {
      await page.close();
    }
  });
});

import { cp, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { chromium, expect as playwrightExpect, type Browser, type Page } from "@playwright/test";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createVerificationIntent } from "../../src/collaboration.js";
import { publishDesignGate } from "../../src/design-gate.js";
import { readJson, sha256, writeJsonAtomic } from "../../src/fs.js";
import { assertProjectReady, commitProjectTree } from "../../src/project.js";
import { renderProject } from "../../src/renderer.js";
import { validateDesign } from "../../src/schema.js";
import { startWorkbenchServer, type WorkbenchServer } from "../../src/workbench-server.js";
import { applyWorkspaceOperation } from "../../src/workspace-operations.js";
import { initializeWebWorkspace } from "../../src/workspace.js";
import { withWatcherLease } from "../../src/watcher.js";
import {
  DESIGN_GATE_VIEWPORTS,
  WEB_DESIGN_GATE_REGIONS,
  WEB_DESIGN_GATE_SCREENSHOTS,
  WEB_DESIGN_GATE_STATES_OR_BEATS,
  type DesignGateVerdictInput,
} from "../../src/types.js";
import { makeWebReport } from "../helpers/factories.js";

const fixture = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../fixtures/web-app-source",
);

let browser: Browser;
let sourceDir: string;
let projectDir: string;
let targetPath: string;
let server: WorkbenchServer | undefined;
const pages: Page[] = [];

async function publishPassingGate(): Promise<void> {
  await createVerificationIntent(projectDir, { baseRevision: 0 });
  const paths = await assertProjectReady(projectDir);
  for (const screenshot of WEB_DESIGN_GATE_SCREENSHOTS) {
    await writeFile(path.join(paths.root, ...screenshot.split("/")), `evidence:${screenshot}`);
  }
  const design = validateDesign(await readJson(paths.design));
  if (design.surface !== "web/app") throw new Error("Expected web project");
  const direction = design.workspace.directions.find(({ id }) => id === design.workspace.selectedDirectionId);
  if (!direction) throw new Error("Selected direction missing");
  const artifactHash = sha256(await readFile(path.join(paths.root, ...direction.artifactPath.split("/"))));
  const report = makeWebReport({ projectRevision: 0, artifactHash });
  await writeJsonAtomic(paths.report, report);
  design.verification = { status: "pass", report: "verification/report.json" };
  await writeJsonAtomic(paths.design, design);
  await commitProjectTree(projectDir);
  const verdict: DesignGateVerdictInput = {
    status: "pass",
    blocking: [],
    warnings: [],
    evidence: {
      artifact: "canvas.html",
      viewports: [...DESIGN_GATE_VIEWPORTS],
      states_or_beats: [...WEB_DESIGN_GATE_STATES_OR_BEATS],
      regions: [...WEB_DESIGN_GATE_REGIONS],
      screenshots: [...WEB_DESIGN_GATE_SCREENSHOTS],
      console: "clean",
      lint: "clean",
      reference_role: "none",
    },
    next_action: "export",
  };
  await publishDesignGate(projectDir, verdict);
}

async function openPage(): Promise<Page> {
  server = await startWorkbenchServer({ projectDir, port: 0, token: "generate-e2e-token" });
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
  pages.push(page);
  await page.goto(server.url, { waitUntil: "load" });
  await page.locator('[data-testid="canvas-frame"]').waitFor({ state: "visible" });
  await expect.poll(() => page.locator('[data-testid="handoff-action"]').getAttribute("title"))
    .not.toBe("Checking handoff readiness");
  return page;
}

beforeAll(async () => {
  browser = await chromium.launch({ headless: true });
});

beforeEach(async () => {
  sourceDir = await mkdtemp(path.join(os.tmpdir(), "codex-design-generate-e2e-"));
  await cp(fixture, sourceDir, { recursive: true });
  targetPath = path.join(sourceDir, "index.html");
  const paths = await initializeWebWorkspace({
    sourceDir,
    project: `generate-e2e-${Date.now()}-${Math.random().toString(16).slice(2)}`,
    request: "Request verification, then create a separate truthful Codex handoff",
    directions: [{ id: "direction-a", name: "Signal Chamber", sourceDir }],
  });
  projectDir = paths.root;
  await renderProject(projectDir);
});

afterEach(async () => {
  await Promise.all(pages.splice(0).map((page) => page.close()));
  await server?.close();
  server = undefined;
  await rm(sourceDir, { recursive: true, force: true });
});

afterAll(async () => {
  await browser.close();
});

describe("two-step Workbench verification and handoff", () => {
  it("disables verification for unresolved feedback with an accessible reason and keeps handoff hidden", async () => {
    await applyWorkspaceOperation(projectDir, {
      id: "unresolved-feedback",
      op: "addComment",
      target: "comment-title",
      value: {
        directionId: "direction-a",
        target: {
          nodeId: "hero.title",
          bbox: { x: 0.1, y: 0.1, width: 0.5, height: 0.2 },
          viewport: "desktop",
        },
        text: "Resolve this before verification",
        proposedAdjustments: [],
      },
      expectedChange: "Record unresolved feedback",
      verification: { regions: ["hero.title"], viewports: ["desktop"] },
      baseRevision: 0,
    }, { actor: "user" });

    const page = await openPage();
    const verificationButton = page.locator('[data-testid="verification-action"]');
    await playwrightExpect(verificationButton).toBeVisible();
    await playwrightExpect(verificationButton).toBeDisabled();
    await playwrightExpect(verificationButton).toHaveAttribute(
      "aria-describedby",
      "verification-action-description",
    );
    await playwrightExpect(verificationButton).toHaveAccessibleDescription(
      /Resolve actionable feedback before requesting verification/i,
    );
    await playwrightExpect(page.locator('[data-testid="handoff-action"]')).toBeHidden();
  });

  it("keeps stale verification evidence disabled with an accessible reason and handoff hidden", async () => {
    await createVerificationIntent(projectDir, { baseRevision: 0 });
    const paths = await assertProjectReady(projectDir);
    const design = validateDesign(await readJson(paths.design));
    if (design.surface !== "web/app") throw new Error("Expected web project");
    const direction = design.workspace.directions.find(({ id }) => id === design.workspace.selectedDirectionId);
    if (!direction) throw new Error("Selected direction missing");
    await writeJsonAtomic(paths.report, makeWebReport({
      projectRevision: 1,
      artifactHash: direction.artifactHash,
    }));
    await commitProjectTree(projectDir);

    const page = await openPage();
    const verificationButton = page.locator('[data-testid="verification-action"]');
    await playwrightExpect(verificationButton).toBeVisible();
    await playwrightExpect(verificationButton).toBeDisabled();
    await playwrightExpect(verificationButton).toHaveAttribute(
      "aria-describedby",
      "verification-action-description",
    );
    await playwrightExpect(verificationButton).toHaveAccessibleDescription(
      /waiting for Codex/i,
    );
    await playwrightExpect(page.locator('[data-testid="handoff-action"]')).toBeHidden();
  });

  it("runs verification as one action without approval or handoff side effects", async () => {
    const page = await openPage();
    expect(await page.getByRole("button", { name: /Approve/i }).count()).toBe(0);
    expect(await page.locator('[data-testid="handoff-action"]').isHidden()).toBe(true);

    await page.getByRole("button", { name: "Run verification" }).click();
    await expect.poll(() => page.locator('[data-testid="verification-action"]').innerText())
      .toBe("Waiting for Codex");
    expect(await page.locator('[data-testid="handoff-action"]').isHidden()).toBe(true);
    const paths = await assertProjectReady(projectDir);
    expect(await readdir(paths.verification)).toContain("intent-r0000.json");
    expect(await readdir(paths.handoff)).toEqual([]);
    expect(validateDesign(await readJson(paths.design)).workspace?.generation).toEqual({ status: "idle" });
  });

  it("shows Verifying only while an actual verification watcher is present", async () => {
    await createVerificationIntent(projectDir, { baseRevision: 0 });
    await withWatcherLease(projectDir, {
      id: "verification-e2e",
      purpose: "verification",
      timeoutMs: 5_000,
    }, async () => {
      const page = await openPage();
      await expect.poll(() => page.locator('[data-testid="verification-action"]').innerText())
        .toBe("Verifying");
    });
  });

  it("reveals a separate handoff only after current pass and preserves target bytes", async () => {
    await publishPassingGate();
    const targetBefore = await readFile(targetPath);
    const page = await openPage();
    expect(await page.locator('[data-testid="verification-action"]').innerText()).toBe("Run verification");
    const handoffButton = page.getByRole("button", { name: "Hand off to Codex" });
    expect(await handoffButton.isVisible()).toBe(true);
    expect(await handoffButton.isEnabled()).toBe(true);

    await handoffButton.click({ timeout: 2_000 });
    await expect.poll(async () => ({
      label: await page.locator('[data-testid="handoff-action"]').innerText(),
      title: await page.locator('[data-testid="handoff-action"]').getAttribute("title"),
      toast: await page.locator("[data-toast]").innerText(),
    }), { timeout: 3_000 }).toMatchObject({ label: "Handoff ready" });
    const readyButton = page.locator('[data-testid="handoff-action"]');
    await playwrightExpect(readyButton).toBeVisible();
    await playwrightExpect(readyButton).toBeDisabled();
    await playwrightExpect(readyButton).toHaveAttribute(
      "aria-describedby",
      "handoff-action-description",
    );
    await playwrightExpect(readyButton).toHaveAccessibleDescription(
      /Handoff ready for Codex: handoff\/generate-request-r0000\.json/i,
    );
    expect(await page.locator("[data-revision-label]").innerText()).toBe("revision 0");
    expect(await page.locator('[data-testid="handoff-action"]').getAttribute("title"))
      .toContain("handoff/generate-request-r0000.json");
    expect(await readFile(targetPath)).toEqual(targetBefore);
    const design = validateDesign(await readJson((await assertProjectReady(projectDir)).design));
    expect(design.workspace?.generation).toEqual({
      status: "requested",
      requestPath: "handoff/generate-request-r0000.json",
    });
  });

  it("exposes target drift as an accessible disabled handoff reason", async () => {
    await publishPassingGate();
    await writeFile(targetPath, "<!doctype html><title>drifted target</title>");
    const page = await openPage();
    const handoffButton = page.locator('[data-testid="handoff-action"]');
    await playwrightExpect(handoffButton).toBeVisible();
    await playwrightExpect(handoffButton).toBeDisabled();
    await playwrightExpect(handoffButton).toHaveAttribute(
      "aria-describedby",
      "handoff-action-description",
    );
    await playwrightExpect(handoffButton).toHaveAccessibleDescription(/Target changed/i);
    expect(await readdir((await assertProjectReady(projectDir)).handoff)).toEqual([]);
  });
});

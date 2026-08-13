import { cp, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { chromium, type Browser, type Page } from "@playwright/test";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { renderProject } from "../../src/renderer.js";
import { startWorkbenchServer, type WorkbenchServer } from "../../src/workbench-server.js";
import { initializeWebWorkspace } from "../../src/workspace.js";

const fixture = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../fixtures/web-app-source",
);

let browser: Browser;
let sourceDir: string;
let server: WorkbenchServer;
const pages: Page[] = [];

async function openPage(viewport = { width: 1440, height: 900 }): Promise<Page> {
  const page = await browser.newPage({ viewport });
  pages.push(page);
  await page.goto(server.url, { waitUntil: "load" });
  await page.locator('[data-testid="canvas-frame"]').waitFor({ state: "visible" });
  return page;
}

async function enterAnnotate(page: Page): Promise<void> {
  await page.locator('[data-testid="annotate-toggle"]').click();
  await expect.poll(() => page.locator("body").getAttribute("data-mode")).toBe("annotate");
  await expect.poll(() => page.frameLocator("iframe").locator("html").getAttribute("data-cxd-mode"))
    .toBe("annotate");
}

async function selectNode(page: Page, nodeId: string): Promise<void> {
  await page.frameLocator("iframe").locator(`[data-cxd-node="${nodeId}"]`).click();
  await expect.poll(() => page.locator('[data-testid="right-panel"]').getAttribute("data-open"))
    .toBe("true");
}

beforeAll(async () => {
  browser = await chromium.launch({ headless: true });
});

beforeEach(async () => {
  sourceDir = await mkdtemp(path.join(os.tmpdir(), "codex-design-annotate-e2e-"));
  await cp(fixture, sourceDir, { recursive: true });
  const indexPath = path.join(sourceDir, "index.html");
  await writeFile(indexPath, (await readFile(indexPath, "utf8")).replace("</body>", `
    <button data-cxd-node="edge.left" style="position:fixed;left:24px;top:620px;width:120px;height:48px">Left edge</button>
    <button data-cxd-node="edge.right" style="position:fixed;right:24px;top:620px;width:120px;height:48px">Right edge</button>
    <button data-cxd-node="edge.top" style="position:fixed;right:24px;top:260px;width:120px;height:48px">Top edge</button>
    <button data-cxd-node="edge.bottom" style="position:fixed;right:24px;bottom:64px;width:120px;height:48px">Bottom edge</button>
    <section data-cxd-node="scroll.tall" style="height:1200px;margin-top:1200px;border:1px solid #f05b36">Scrollable anchored region</section>
  </body>`), "utf8");
  const paths = await initializeWebWorkspace({
    sourceDir,
    project: `annotate-${Date.now()}-${Math.random().toString(16).slice(2)}`,
    request: "Capture precise component-aware design feedback",
    directions: [
      { id: "direction-a", name: "Signal Chamber", sourceDir },
      { id: "direction-b", name: "Editorial Current", sourceDir },
    ],
  });
  await renderProject(paths.root);
  server = await startWorkbenchServer({ projectDir: paths.root, port: 0, token: "annotate-token" });
});

afterEach(async () => {
  await Promise.all(pages.splice(0).map((page) => page.close()));
  await server.close();
  await rm(sourceDir, { recursive: true, force: true });
});

afterAll(async () => {
  await browser.close();
});

describe("production Annotate flow", () => {
  it("keeps recognition and selected-component controls on the side opposite the target", async () => {
    const page = await openPage();
    await enterAnnotate(page);
    const frame = page.frameLocator("iframe");
    const preview = page.locator('[data-testid="control-preview"]');
    const panel = page.locator('[data-testid="right-panel"]');

    const right = frame.locator('[data-cxd-node="edge.right"]');
    await right.hover();
    await expect.poll(() => preview.getAttribute("data-placement")).toBe("left");
    const rightBox = await right.boundingBox();
    const rightPreviewBox = await preview.boundingBox();
    expect((rightPreviewBox?.x ?? 0) + (rightPreviewBox?.width ?? 0))
      .toBeLessThanOrEqual((rightBox?.x ?? 0) - 8);
    await right.click();
    await expect.poll(() => panel.getAttribute("data-side")).toBe("left");
    const leftDockedPanel = await panel.boundingBox();
    expect((leftDockedPanel?.x ?? 0) + (leftDockedPanel?.width ?? 0))
      .toBeLessThanOrEqual((rightBox?.x ?? 0) - 8);

    await page.getByRole("button", { name: "Close controls" }).click();
    const left = frame.locator('[data-cxd-node="edge.left"]');
    await left.hover();
    await expect.poll(() => preview.getAttribute("data-placement")).toBe("right");
    const leftBox = await left.boundingBox();
    const leftPreviewBox = await preview.boundingBox();
    expect(leftPreviewBox?.x ?? 0)
      .toBeGreaterThanOrEqual((leftBox?.x ?? 0) + (leftBox?.width ?? 0) + 8);
    await left.click();
    await expect.poll(() => panel.getAttribute("data-side")).toBe("right");
    const rightDockedPanel = await panel.boundingBox();
    expect(rightDockedPanel?.x ?? 0)
      .toBeGreaterThanOrEqual((leftBox?.x ?? 0) + (leftBox?.width ?? 0) + 8);
  });

  it("docks mobile controls above or below the selected target", async () => {
    const page = await openPage({ width: 390, height: 844 });
    await enterAnnotate(page);
    const frame = page.frameLocator("iframe");
    const panel = page.locator('[data-testid="right-panel"]');

    const topTarget = frame.locator('[data-cxd-node="edge.top"]');
    await topTarget.click();
    await expect.poll(() => panel.getAttribute("data-side")).toBe("bottom");
    const topBox = await topTarget.boundingBox();
    const bottomPanel = await panel.boundingBox();
    expect(bottomPanel?.y ?? 0)
      .toBeGreaterThanOrEqual((topBox?.y ?? 0) + (topBox?.height ?? 0) + 8);

    await page.getByRole("button", { name: "Close controls" }).click();
    const bottomTarget = frame.locator('[data-cxd-node="edge.bottom"]');
    await bottomTarget.click();
    await expect.poll(() => panel.getAttribute("data-side")).toBe("top");
    const bottomBox = await bottomTarget.boundingBox();
    const topPanel = await panel.boundingBox();
    expect((topPanel?.y ?? 0) + (topPanel?.height ?? 0))
      .toBeLessThanOrEqual((bottomBox?.y ?? 0) - 8);
  });

  it("recognizes multiple real components before selection and opens the composer only after click", async () => {
    const page = await openPage();
    const consoleErrors: string[] = [];
    const externalRequests: string[] = [];
    page.on("console", (message) => {
      if (message.type() === "error") consoleErrors.push(message.text());
    });
    page.on("pageerror", (error) => consoleErrors.push(error.message));
    page.on("request", (request) => {
      if (!request.url().startsWith(server.origin)) externalRequests.push(request.url());
    });

    await enterAnnotate(page);
    const preview = page.locator('[data-testid="control-preview"]');
    const recognized = [
      ["nav.brand", "banner"],
      ["hero.title", "heading"],
      ["hero.primary", "button"],
    ] as const;
    for (const [nodeId, role] of recognized) {
      await page.frameLocator("iframe").locator(`[data-cxd-node="${nodeId}"]`).hover();
      await expect.poll(() => preview.innerText()).toContain(nodeId);
      await expect.poll(() => preview.innerText()).toContain(`role ${role}`);
    }
    expect(await preview.innerText()).toMatch(/\d+ × \d+/);
    expect(await page.locator('[data-testid="right-panel"]').getAttribute("data-open"))
      .toBe("false");

    await selectNode(page, "hero.title");
    expect(await page.locator("[data-panel-title]").innerText()).toBe("hero.title");
    expect(await page.locator("[data-panel-placeholder]").isVisible()).toBe(false);
    expect(await page.getByRole("tab", { name: "Comment" }).count()).toBe(1);
    expect(await page.getByRole("tab", { name: "Adjust" }).count()).toBe(1);
    expect(await page.getByRole("tab", { name: "Comment" }).getAttribute("aria-selected"))
      .toBe("true");
    expect(await page.getByRole("tab", { name: "Adjust" }).getAttribute("aria-selected"))
      .toBe("false");
    expect(await page.getByLabel("Comment", { exact: true }).isVisible()).toBe(true);
    expect(await page.getByLabel("Comment", { exact: true }).evaluate(
      (element) => element === document.activeElement,
    )).toBe(true);
    await expect.poll(() => preview.isVisible()).toBe(false);
    await page.getByRole("tab", { name: "Adjust" }).click();
    expect(await page.getByRole("tab", { name: "Adjust" }).getAttribute("aria-selected"))
      .toBe("true");
    expect(await page.getByLabel("Size", { exact: true }).isVisible()).toBe(true);
    await expect.poll(() => page.frameLocator("iframe").locator("html").getAttribute("data-cxd-mode"))
      .toBe("tweaks");
    expect(await page.getByLabel("Font", { exact: true }).evaluate(
      (element) => element === document.activeElement,
    )).toBe(true);
    expect(consoleErrors).toEqual([]);
    expect(externalRequests).toEqual([]);
  });

  it("previews structured adjustment proposals and Cancel restores the exact committed style", async () => {
    const page = await openPage();
    const hero = page.frameLocator("iframe").locator('[data-cxd-node="hero.title"]');
    const original = await hero.evaluate((element) => ({
      style: element.getAttribute("style"),
      fontSize: getComputedStyle(element).fontSize,
      transform: getComputedStyle(element).transform,
    }));
    await enterAnnotate(page);
    await selectNode(page, "hero.title");
    await page.getByRole("button", { name: "Attach numeric proposal" }).click();
    await page.getByLabel("Proposed size", { exact: true }).fill("82");
    await page.getByLabel("Proposed tracking", { exact: true }).fill("-3");
    await page.getByLabel("Proposed X", { exact: true }).fill("24");
    await page.getByLabel("Proposed color", { exact: true }).fill("#f05b36");
    await expect.poll(() => hero.evaluate((element) => getComputedStyle(element).fontSize))
      .toBe("82px");
    await expect.poll(() => hero.evaluate((element) => getComputedStyle(element).transform))
      .not.toBe(original.transform);

    await page.getByRole("button", { name: "Cancel" }).click();
    await expect.poll(() => hero.evaluate((element) => element.getAttribute("style")))
      .toBe(original.style);
    await expect.poll(() => hero.evaluate((element) => getComputedStyle(element).fontSize))
      .toBe(original.fontSize);
    await expect.poll(() => hero.evaluate((element) => getComputedStyle(element).transform))
      .toBe(original.transform);
    expect(await page.locator('[data-testid="right-panel"]').getAttribute("data-open")).toBe("false");
  });

  it("saves an anchored comment with the keyboard shortcut and restores its pin after refresh", async () => {
    const page = await openPage();
    await enterAnnotate(page);
    await selectNode(page, "hero.title");
    await page.getByRole("button", { name: "Attach numeric proposal" }).click();
    await page.getByLabel("Proposed size", { exact: true }).fill("82");
    const comment = page.getByLabel("Comment", { exact: true });
    await comment.fill("Delay the title until the field settles");
    await comment.press(process.platform === "darwin" ? "Meta+Enter" : "Control+Enter");

    await page.locator('[data-testid="comment-pin"]').waitFor({ state: "visible" });
    expect(await page.locator('[data-testid="comment-pin"]').getAttribute("data-node-id"))
      .toBe("hero.title");
    expect(await page.locator("[data-revision-label]").innerText()).toBe("revision 1");
    expect(await page.frameLocator("iframe").locator('[data-cxd-node="hero.title"]').evaluate(
      (element) => getComputedStyle(element).fontSize,
    )).not.toBe("82px");

    await page.reload({ waitUntil: "load" });
    await page.locator('[data-testid="comment-pin"]').waitFor({ state: "visible" });
    expect(await page.locator('[data-testid="comment-pin"]').getAttribute("title"))
      .toContain("Delay the title");
  });

  it("supports region drag and keeps the composer usable on a mobile Workbench viewport", async () => {
    const page = await openPage({ width: 390, height: 844 });
    await enterAnnotate(page);
    const frame = await page.locator('[data-testid="canvas-frame"]').boundingBox();
    expect(frame).not.toBeNull();
    await page.mouse.move(frame!.x + 180, frame!.y + 430);
    await page.mouse.down();
    await page.mouse.move(frame!.x + 340, frame!.y + 560, { steps: 5 });
    await page.mouse.up();
    await expect.poll(() => page.locator('[data-testid="right-panel"]').getAttribute("data-open"))
      .toBe("true");
    expect(await page.locator("[data-panel-title]").innerText()).toBe("Region selection");
    expect(await page.getByRole("tab", { name: "Comment" }).count()).toBe(1);
    expect(await page.getByRole("tab", { name: "Adjust" }).count()).toBe(1);
    expect(await page.getByRole("tab", { name: "Adjust" }).isDisabled()).toBe(true);
    expect(await page.getByRole("tab", { name: "Comment" }).getAttribute("aria-selected"))
      .toBe("true");
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    const panel = await page.locator('[data-testid="right-panel"]').boundingBox();
    expect(Math.round(panel?.width ?? Number.POSITIVE_INFINITY)).toBeLessThanOrEqual(374);
  });

  it("keeps a node pin bound to live iframe geometry through scroll and opens its Activity evidence", async () => {
    const page = await openPage();
    await enterAnnotate(page);
    const tall = page.frameLocator("iframe").locator('[data-cxd-node="scroll.tall"]');
    await tall.evaluate((element) => element.scrollIntoView({ block: "center" }));
    await tall.click({ position: { x: 40, y: 100 } });
    await page.getByLabel("Comment", { exact: true }).fill("Keep this anchored while the canvas scrolls");
    await page.getByRole("button", { name: /Save for next Codex turn|Send to Codex/ }).click();
    const pin = page.locator('[data-testid="comment-pin"]');
    await pin.waitFor({ state: "visible" });
    await expect.poll(async () => {
      const pinBox = await pin.boundingBox();
      const targetBox = await tall.boundingBox();
      if (!pinBox || !targetBox) return Number.POSITIVE_INFINITY;
      return Math.abs(pinBox.y + pinBox.height / 2 - targetBox.y);
    }).toBeLessThanOrEqual(3);
    const beforePin = await pin.boundingBox();
    expect(beforePin).not.toBeNull();

    await tall.evaluate(() => scrollBy(0, 700));
    await expect.poll(async () => (await pin.boundingBox())?.y ?? Number.POSITIVE_INFINITY)
      .toBeLessThan(beforePin!.y - 100);
    const afterPin = await pin.boundingBox();
    const afterTarget = await tall.boundingBox();
    const canvas = await page.locator('[data-testid="canvas-viewport"]').boundingBox();
    expect(afterPin).not.toBeNull();
    expect(afterTarget).not.toBeNull();
    expect(canvas).not.toBeNull();
    expect(Math.abs(
      afterPin!.y + afterPin!.height / 2
        - Math.max(canvas!.y, afterTarget!.y),
    )).toBeLessThanOrEqual(3);

    await pin.focus();
    await page.keyboard.press("Enter");
    await expect.poll(() => page.locator('[data-testid="activity-drawer"]').getAttribute("data-open"))
      .toBe("true");
    expect(await page.locator('[data-testid="activity-detail"]').innerText())
      .toContain("Keep this anchored");
  });

  it("keeps page feedback with the always-available style chooser", async () => {
    const page = await openPage();
    expect(await page.getByRole("button", { name: "Page feedback" }).count()).toBe(0);
    const styles = page.locator('[data-testid="direction-trigger"]');
    await expect.poll(() => styles.isVisible()).toBe(true);
    await styles.click();
    const feedback = page.getByRole("button", { name: "Give feedback on Signal Chamber" });
    expect(await feedback.isVisible()).toBe(true);
    await feedback.click();
    expect(await page.locator("[data-panel-title]").innerText()).toBe("Signal Chamber");
    await page.getByLabel("Comment", { exact: true }).fill("The full page needs a calmer hierarchy.");
    await page.getByRole("button", { name: /Save for next Codex turn|Send to Codex/ }).click();
    await expect.poll(() => page.locator("[data-revision-label]").innerText()).toBe("revision 1");
    await expect.poll(() => page.locator('[data-testid="comment-pin"]').count()).toBe(0);
    await page.locator('[data-testid="activity-trigger"]').click();
    expect(await page.locator('[data-testid="activity-list"]').innerText())
      .toContain("The full page needs a calmer hierarchy.");
  });

  it("keeps feedback scoped to the style card rather than the selected canvas", async () => {
    const page = await openPage();
    await page.locator('[data-testid="direction-trigger"]').click();
    await expect.poll(() => page.locator('[data-testid="direction-card"]').count()).toBe(2);
    await page.getByRole("button", { name: "Give feedback on Editorial Current" }).click();
    expect(await page.locator("[data-panel-title]").innerText()).toBe("Editorial Current");
    await page.getByLabel("Comment", { exact: true }).fill("This style needs a more decisive typography hierarchy.");
    await page.getByRole("button", { name: /Save for next Codex turn|Send to Codex/ }).click();
    await expect.poll(() => page.locator("[data-revision-label]").innerText()).toBe("revision 1");
    await page.locator('[data-testid="activity-trigger"]').click();
    expect(await page.locator('[data-testid="activity-list"]').innerText())
      .toContain("This style needs a more decisive typography hierarchy.");
  });
});

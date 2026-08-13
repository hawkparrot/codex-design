import { cp, mkdtemp, rm } from "node:fs/promises";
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

async function openAdjust(page: Page): Promise<void> {
  if (await page.locator("body").getAttribute("data-mode") !== "annotate") {
    await page.locator('[data-testid="annotate-toggle"]').click();
  }
  await page.frameLocator("iframe").locator('[data-cxd-node="hero.title"]').click();
  await expect.poll(() => page.locator('[data-testid="right-panel"]').getAttribute("data-open"))
    .toBe("true");
  expect(await page.getByRole("tab", { name: "Adjust" }).count()).toBe(1);
  await page.getByRole("tab", { name: "Adjust" }).click();
  await expect.poll(() => page.frameLocator("iframe").locator("html").getAttribute("data-cxd-mode"))
    .toBe("tweaks");
  await expect.poll(() => page.locator('[data-testid="tweak-inspector"]').count()).toBe(1);
  await expect.poll(() => page.locator('[data-testid="tweak-inspector"]').getAttribute("data-visible"))
    .toBe("true");
}

async function openAdjustFor(page: Page, nodeId: string): Promise<void> {
  if (await page.locator("body").getAttribute("data-mode") !== "annotate") {
    await page.locator('[data-testid="annotate-toggle"]').click();
  }
  await page.frameLocator("iframe").locator(`[data-cxd-node="${nodeId}"]`).click();
  await expect.poll(() => page.locator('[data-testid="right-panel"]').getAttribute("data-open"))
    .toBe("true");
  await page.getByRole("tab", { name: "Adjust" }).click();
  await expect.poll(() => page.frameLocator("iframe").locator("html").getAttribute("data-cxd-mode"))
    .toBe("tweaks");
}

async function computed(page: Page, property: string): Promise<string> {
  return page.frameLocator("iframe").locator('[data-cxd-node="hero.title"]').evaluate(
    (element, name) => getComputedStyle(element).getPropertyValue(name),
    property,
  );
}

async function saveSize(page: Page, value: string, expectedRevision: number): Promise<void> {
  await openAdjust(page);
  await page.getByLabel("Size", { exact: true }).fill(value);
  await page.getByRole("button", { name: "Save tweaks" }).click();
  await expect.poll(() => page.locator("[data-revision-label]").innerText())
    .toBe(`revision ${expectedRevision}`);
  await expect.poll(() => computed(page, "font-size")).toBe(`${value}px`);
}

beforeAll(async () => {
  browser = await chromium.launch({ headless: true });
});

beforeEach(async () => {
  sourceDir = await mkdtemp(path.join(os.tmpdir(), "codex-design-tweaks-e2e-"));
  await cp(fixture, sourceDir, { recursive: true });
  const paths = await initializeWebWorkspace({
    sourceDir,
    project: `tweaks-${Date.now()}-${Math.random().toString(16).slice(2)}`,
    request: "Directly refine the selected visual system with reversible controls",
    directions: [{ id: "direction-a", name: "Signal Chamber", sourceDir }],
  });
  await renderProject(paths.root);
  server = await startWorkbenchServer({ projectDir: paths.root, port: 0, token: "tweaks-token" });
});

afterEach(async () => {
  await Promise.all(pages.splice(0).map((page) => page.close()));
  await server.close();
  await rm(sourceDir, { recursive: true, force: true });
});

afterAll(async () => {
  await browser.close();
});

describe("production Adjust flow", () => {
  it("disables Size when the selected wrapper cannot affect its nested text", async () => {
    const page = await openPage();
    await openAdjustFor(page, "metric.primary");

    expect(await page.getByLabel("Size", { exact: true }).isDisabled()).toBe(true);
    expect(await page.getByText("Size won’t affect nested text. Select a text layer.").isVisible())
      .toBe(true);
  });

  it("opens an isolated inspector with complete Simple controls and eight selection handles", async () => {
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
    await openAdjust(page);

    expect(await page.frameLocator("iframe").locator("[data-cxd-handle]").count()).toBe(8);
    expect(await page.getByLabel("Comment", { exact: true }).isVisible()).toBe(false);
    for (const label of [
      "Font", "Size", "Leading", "Tracking", "Text color", "Fill color",
      "Padding", "Gap", "Radius", "Opacity", "Width", "Height", "X", "Y", "Alignment",
    ]) {
      expect(await page.getByLabel(label, { exact: true }).isVisible()).toBe(true);
    }

    await page.getByLabel("Font", { exact: true }).fill("Inter, sans-serif");
    await page.getByLabel("Size", { exact: true }).fill("82");
    await page.getByLabel("Leading", { exact: true }).fill("1.05");
    await page.getByLabel("Tracking", { exact: true }).fill("-2");
    await page.getByLabel("Text color", { exact: true }).fill("#f05b36");
    await page.getByLabel("Fill color", { exact: true }).fill("#080b0e");
    await page.getByLabel("Padding", { exact: true }).fill("12");
    await page.getByLabel("Gap", { exact: true }).fill("8");
    await page.getByLabel("Radius", { exact: true }).fill("4");
    await page.getByLabel("Opacity", { exact: true }).fill("0.8");
    await page.getByLabel("Width", { exact: true }).fill("720");
    await page.getByLabel("Height", { exact: true }).fill("180");
    await page.getByLabel("X", { exact: true }).fill("24");
    await page.getByLabel("Y", { exact: true }).fill("12");
    await page.getByLabel("Alignment", { exact: true }).selectOption("center");

    await expect.poll(() => computed(page, "font-size")).toBe("82px");
    await expect.poll(() => computed(page, "text-align")).toBe("center");
    await expect.poll(() => computed(page, "opacity")).toBe("0.8");
    await expect.poll(() => computed(page, "transform")).not.toBe("none");
    await page.getByRole("tab", { name: "Code" }).click();
    const code = await page.locator("[data-tweak-code]").innerText();
    expect(code).toContain('"fontSize": 82');
    expect(code).toContain('"textAlign": "center"');
    expect(code).toContain('"x": 24');
    expect(consoleErrors).toEqual([]);
    expect(externalRequests).toEqual([]);
  });

  it("saves a normalized tweak with an automatic snapshot and discards a later preview", async () => {
    const page = await openPage();
    const original = await computed(page, "font-size");
    await saveSize(page, "82", 1);
    expect(original).not.toBe("82px");
    await expect.poll(() => page.locator("[data-history-list] [data-snapshot-id]").count()).toBe(1);

    await openAdjust(page);
    await page.getByLabel("Size", { exact: true }).fill("56");
    await expect.poll(() => computed(page, "font-size")).toBe("56px");
    await page.getByRole("button", { name: "Discard tweaks" }).click();
    await expect.poll(() => computed(page, "font-size")).toBe("82px");
    expect(await page.locator("[data-revision-label]").innerText()).toBe("revision 1");

    await page.reload({ waitUntil: "load" });
    await openAdjust(page);
    expect(await page.getByLabel("Size", { exact: true }).inputValue()).toBe("82");
  });

  it("previews Pro motion values and serializes the live structured Code view", async () => {
    const page = await openPage();
    await openAdjust(page);
    await page.getByRole("tab", { name: "Pro" }).click();
    await page.getByLabel("Motion delay", { exact: true }).fill("120");
    await page.getByLabel("Motion duration", { exact: true }).fill("640");
    await page.getByLabel("Motion easing", { exact: true }).selectOption("expo.out");

    await expect.poll(() => computed(page, "--cxd-motion-delay")).toBe("120ms");
    await expect.poll(() => computed(page, "--cxd-motion-duration")).toBe("640ms");
    await expect.poll(() => computed(page, "--cxd-motion-easing")).toBe("expo.out");
    await page.getByRole("tab", { name: "Code" }).click();
    const code = await page.locator("[data-tweak-code]").innerText();
    expect(code).toContain('"motionDelay": 120');
    expect(code).toContain('"motionDuration": 640');
    expect(code).toContain('"motionEasing": "expo.out"');
  });

  it("uses a true mobile canvas and lets a corner handle resize the selected node", async () => {
    const page = await openPage();
    await page.getByRole("button", { name: "Mobile" }).click();
    await expect.poll(() => page.locator('[data-testid="canvas-viewport"]').getAttribute("data-breakpoint"))
      .toBe("mobile");
    await expect.poll(async () => (await page.locator('[data-testid="canvas-frame"]').boundingBox())?.width ?? 0)
      .toBeLessThanOrEqual(390);

    await openAdjust(page);
    const handle = page.frameLocator("iframe").locator('[data-cxd-handle="se"]');
    expect(await page.frameLocator("iframe").locator('[data-cxd-overlay="selection"]').getAttribute("data-cxd-selected"))
      .toBe("hero.title");
    const before = Number(await page.getByLabel("Width", { exact: true }).inputValue());
    const localBox = await handle.evaluate((element) => {
      const rect = element.getBoundingClientRect();
      return { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 };
    });
    await handle.dispatchEvent("pointerdown", { clientX: localBox.x, clientY: localBox.y, pointerId: 1, button: 0 });
    expect(await handle.getAttribute("data-cxd-dragging")).toBe("true");
    const frameRoot = page.frameLocator("iframe").locator("html");
    await frameRoot.dispatchEvent("pointermove", { clientX: localBox.x + 28, clientY: localBox.y + 16, pointerId: 1, buttons: 1 });
    await frameRoot.dispatchEvent("pointerup", { clientX: localBox.x + 28, clientY: localBox.y + 16, pointerId: 1, button: 0 });
    await expect.poll(async () => Number(await page.getByLabel("Width", { exact: true }).inputValue()))
      .toBeGreaterThan(before);
  });

  it("rolls back an immutable snapshot as a new revision and keeps Annotate state separate", async () => {
    const page = await openPage();
    await saveSize(page, "82", 1);
    await saveSize(page, "56", 2);
    await openAdjust(page);
    await page.getByRole("button", { name: /revision 1/i }).click();
    await page.getByRole("button", { name: "Roll back" }).click();
    expect(await page.getByText("Create a new revision from this snapshot?").isVisible()).toBe(true);
    await page.getByRole("button", { name: "Confirm rollback" }).click();
    await expect.poll(() => page.locator("[data-revision-label]").innerText()).toBe("revision 3");
    await expect.poll(() => computed(page, "font-size")).toBe("82px");
    await expect.poll(() => page.locator("[data-history-list] [data-snapshot-id]").count()).toBe(3);

    await page.frameLocator("iframe").locator('[data-cxd-node="hero.title"]').click();
    await expect.poll(() => page.locator('[data-testid="right-panel"]').getAttribute("data-open"))
      .toBe("true");
    expect(await page.getByLabel("Comment", { exact: true }).isVisible()).toBe(true);
    expect(await page.getByLabel("Size", { exact: true }).isVisible()).toBe(false);
  });

  it("restores committed pixels when switching from Adjust to Comment", async () => {
    const page = await openPage();
    const original = await computed(page, "font-size");
    await openAdjust(page);
    await page.getByLabel("Size", { exact: true }).fill("82");
    await expect.poll(() => computed(page, "font-size")).toBe("82px");
    await page.getByRole("tab", { name: "Comment" }).click();
    await expect.poll(() => computed(page, "font-size")).toBe(original);
    expect(await page.getByLabel("Comment", { exact: true }).isVisible()).toBe(true);
    await expect.poll(() => page.frameLocator("iframe").locator("html").getAttribute("data-cxd-mode"))
      .toBe("annotate");
  });
});

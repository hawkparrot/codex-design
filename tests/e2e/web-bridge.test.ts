import { chromium, type Browser } from "@playwright/test";
import { afterEach, describe, expect, it } from "vitest";
import { renderWebDirection } from "../../src/web-renderer.js";
import type { DesignCxd } from "../../src/types.js";
import type { DirectionDefinition } from "../../src/workspace-types.js";
import { CODEX_DESIGN_VERSION } from "../../src/version.js";

const HASH = "a".repeat(64);
const direction = {
  id: "direction-a",
  name: "Signal Chamber",
  status: "selected",
  sourcePath: "directions/direction-a/source/index.html",
  sourceHash: HASH,
  artifactPath: "directions/direction-a/canvas.html",
  artifactHash: "0".repeat(64),
  revision: 0,
  adjustments: {},
} satisfies DirectionDefinition;

const design = {
  meta: {
    schema: "codex-design.cxd",
    schemaVersion: CODEX_DESIGN_VERSION,
    project: "bridge",
    createdAt: "2026-07-16T00:00:00.000Z",
    updatedAt: "2026-07-16T00:00:00.000Z",
    revision: 0,
    appliedOperations: {},
  },
  surface: "web/app",
  contract: {
    primarySubject: "hero",
    compositionIntent: "hero remains dominant",
    referenceRole: "none",
    handoffTarget: "self-contained-html",
  },
  tokens: { manifest: "tokens.json" },
  frames: [{ id: "stage.main", type: "stage", aspectRatio: "responsive" }],
  nodes: [{
    id: "hero.title",
    type: "text",
    frame: "stage.main",
    role: "title",
    dom: { selector: "[data-cxd-node='hero.title']" },
  }],
  references: [],
  verification: { status: "not-run", report: "verification/report.json" },
  workspace: {
    selectedDirectionId: "direction-a",
    directions: [direction],
    comments: [],
    snapshots: [],
    generation: { status: "idle" },
  },
} satisfies DesignCxd;

const source = `<!doctype html><html><head><style>body{margin:0;min-height:900px}h1{margin:120px;font-size:68px}.metric strong{font-size:66px}</style></head><body><h1 data-cxd-node="hero.title" data-cxd-token="type.display" style="font-size:68px">LIGHT HAS MASS.</h1><section class="metric" data-cxd-node="metric.primary"><strong>2.84</strong></section><div style="height:500px"></div></body></html>`;

let browser: Browser | undefined;

afterEach(async () => {
  await browser?.close();
  browser = undefined;
});

describe("web iframe bridge", () => {
  it("recognizes, selects, previews, clears exactly, and drag-selects a region", async () => {
    browser = await chromium.launch({ headless: true });
    const page = await browser.newPage({ viewport: { width: 1000, height: 800 } });
    const html = renderWebDirection(design, direction, source);
    await page.addInitScript(() => {
      (window as unknown as { __messages: unknown[] }).__messages = [];
      window.addEventListener("message", (event) => {
        (window as unknown as { __messages: unknown[] }).__messages.push(event.data);
      });
    });
    await page.route("http://127.0.0.1/canvas.html?channel=test-channel&projectRevision=0&directionRevision=0", (route) =>
      route.fulfill({ status: 200, contentType: "text/html", body: html }));
    await page.goto("http://127.0.0.1/canvas.html?channel=test-channel&projectRevision=0&directionRevision=0");

    await expect.poll(() => page.evaluate(() =>
      (window as unknown as { __messages: Array<Record<string, unknown>> }).__messages
        .find((message) => message.type === "cxd:ready")))
      .toMatchObject({
        type: "cxd:ready",
        channel: "test-channel",
        projectRevision: 0,
        directionRevision: 0,
      });

    await page.evaluate(() => window.postMessage({
      type: "cxd:set-mode",
      channel: "test-channel",
      mode: "annotate",
    }, location.origin));
    await page.locator('[data-cxd-node="hero.title"]').hover();
    await expect.poll(() => page.evaluate(() =>
      (window as unknown as { __messages: Array<{ type?: string }> }).__messages
        .some((message) => message.type === "cxd:hover-target"))).toBe(true);

    await page.locator('[data-cxd-node="hero.title"]').click();
    await expect.poll(() => page.evaluate(() =>
      (window as unknown as { __messages: Array<{
        type?: string;
        target?: { nodeId?: string; capabilities?: { fontSize?: boolean } };
      }> }).__messages
        .find((message) => message.type === "cxd:select-target" && message.target?.nodeId === "hero.title")))
      .toMatchObject({ target: { capabilities: { fontSize: true } } });

    await page.locator('[data-cxd-node="metric.primary"]').click();
    await expect.poll(() => page.evaluate(() =>
      (window as unknown as { __messages: Array<{
        type?: string;
        target?: { nodeId?: string; capabilities?: { fontSize?: boolean } };
      }> }).__messages
        .find((message) => message.type === "cxd:select-target" && message.target?.nodeId === "metric.primary")))
      .toMatchObject({ target: { capabilities: { fontSize: false } } });

    await page.locator('[data-cxd-node="hero.title"]').click();
    await expect.poll(() => page.evaluate(() =>
      (window as unknown as { __messages: Array<{ type?: string; target?: { nodeId?: string } }> }).__messages
        .some((message) => message.type === "cxd:select-target" && message.target?.nodeId === "hero.title")))
      .toBe(true);

    const originalStyle = await page.locator('[data-cxd-node="hero.title"]').getAttribute("style");
    await page.evaluate(() => window.postMessage({
      type: "cxd:preview-adjustment",
      channel: "test-channel",
      nodeId: "hero.title",
      adjustments: [{ property: "fontSize", value: 82 }],
    }, location.origin));
    await expect.poll(() => page.locator('[data-cxd-node="hero.title"]')
      .evaluate((element) => getComputedStyle(element).fontSize)).toBe("82px");
    await page.evaluate(() => window.postMessage({
      type: "cxd:clear-preview",
      channel: "test-channel",
      nodeId: "hero.title",
    }, location.origin));
    await expect.poll(() => page.locator('[data-cxd-node="hero.title"]').getAttribute("style"))
      .toBe(originalStyle);

    await page.mouse.move(500, 420);
    await page.mouse.down();
    await page.mouse.move(760, 620, { steps: 4 });
    await page.mouse.up();
    await expect.poll(() => page.evaluate(() =>
      (window as unknown as { __messages: Array<{ type?: string }> }).__messages
        .some((message) => message.type === "cxd:select-region"))).toBe(true);

    await page.evaluate(() => window.postMessage({
      type: "cxd:set-comment-anchors",
      channel: "test-channel",
      nodeIds: ["hero.title"],
    }, location.origin));
    await expect.poll(() => page.evaluate(() =>
      (window as unknown as {
        __messages: Array<{
          type?: string;
          nodes?: Array<{ nodeId?: string; bbox?: { y?: number } }>;
        }>;
      }).__messages
        .filter((message) => message.type === "cxd:anchor-geometry")
        .some((message) => message.nodes?.some((node) => node.nodeId === "hero.title"))))
      .toBe(true);
    const beforeAnchorY = await page.evaluate(() => {
      const messages = (window as unknown as {
        __messages: Array<{
          type?: string;
          nodes?: Array<{ nodeId?: string; bbox?: { y?: number } }>;
        }>;
      }).__messages.filter((message) => message.type === "cxd:anchor-geometry");
      return messages.at(-1)?.nodes?.find((node) => node.nodeId === "hero.title")?.bbox?.y;
    });
    await page.evaluate(() => {
      document.body.style.minHeight = "2200px";
      scrollTo(0, 100);
    });
    await expect.poll(() => page.evaluate(() => {
      const messages = (window as unknown as {
        __messages: Array<{
          type?: string;
          nodes?: Array<{ nodeId?: string; bbox?: { y?: number } }>;
        }>;
      }).__messages.filter((message) => message.type === "cxd:anchor-geometry");
      return messages.at(-1)?.nodes?.find((node) => node.nodeId === "hero.title")?.bbox?.y;
    })).toBeLessThan((beforeAnchorY ?? 1) - 0.05);
  });
});

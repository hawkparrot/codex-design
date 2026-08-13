import { cp, mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { chromium, type Browser, type Page } from "@playwright/test";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { renderProject } from "../../src/renderer.js";
import { startWorkbenchServer, type WorkbenchServer } from "../../src/workbench-server.js";
import { applyWorkspaceOperation } from "../../src/workspace-operations.js";
import { initializeWebWorkspace } from "../../src/workspace.js";

const fixture = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../fixtures/web-app-source",
);

let sourceDir: string;
let projectDir: string;
let server: WorkbenchServer;
let browser: Browser;

async function openPage(viewport = { width: 1440, height: 900 }): Promise<{
  page: Page;
  consoleErrors: string[];
  externalRequests: string[];
}> {
  const page = await browser.newPage({ viewport });
  const consoleErrors: string[] = [];
  const externalRequests: string[] = [];
  page.on("console", (message) => {
    if (message.type() === "error") consoleErrors.push(message.text());
  });
  page.on("pageerror", (error) => consoleErrors.push(error.message));
  page.on("request", (request) => {
    if (!request.url().startsWith(server.origin)) externalRequests.push(request.url());
  });
  await page.goto(server.url, { waitUntil: "load" });
  await page.locator('[data-testid="canvas-frame"]').waitFor({ state: "visible" });
  await expect.poll(() => page.locator('[data-testid="canvas-frame"]').getAttribute("src"))
    .toContain("/canvas/");
  return { page, consoleErrors, externalRequests };
}

beforeAll(async () => {
  sourceDir = await mkdtemp(path.join(os.tmpdir(), "codex-design-shell-e2e-"));
  await cp(fixture, sourceDir, { recursive: true });
  const paths = await initializeWebWorkspace({
    sourceDir,
    project: "workbench-shell",
    request: "Keep the real canvas visually dominant",
    directions: [
      { id: "direction-a", name: "Signal Chamber", sourceDir },
      { id: "direction-b", name: "Editorial Current", sourceDir },
    ],
  });
  await renderProject(paths.root);
  projectDir = paths.root;
  server = await startWorkbenchServer({ projectDir: paths.root, port: 0, token: "shell-token" });
  browser = await chromium.launch({ headless: true });
}, 30_000);

afterAll(async () => {
  await browser?.close();
  await server?.close();
  await rm(sourceDir, { recursive: true, force: true });
});

describe("canvas-first Workbench shell", () => {
  it("defaults to a dominant real canvas with both overlay panels closed", async () => {
    const { page, consoleErrors, externalRequests } = await openPage();
    try {
      await expect.poll(() => page.locator('[data-testid="left-drawer"]').getAttribute("data-open"))
        .toBe("false");
      await expect.poll(() => page.locator('[data-testid="right-panel"]').getAttribute("data-open"))
        .toBe("false");
      const canvas = await page.locator('[data-testid="canvas-frame"]').boundingBox();
      expect(canvas?.width).toBeGreaterThan(1250);
      expect(canvas?.height).toBeGreaterThan(730);
      expect(await page.locator('[data-testid="canvas-frame"]').getAttribute("src"))
        .toContain("/canvas/direction-a/canvas.html");
      expect(await page.frameLocator("iframe").locator("body").evaluate(
        (element) => getComputedStyle(element).backgroundColor,
      )).not.toBe("rgba(0, 0, 0, 0)");
      expect(await page.locator('[data-testid="annotate-toggle"]').getAttribute("aria-pressed"))
        .toBe("false");
      expect(await page.locator('[data-testid="tweaks-toggle"]').count()).toBe(0);
      expect(consoleErrors).toEqual([]);
      expect(externalRequests).toEqual([]);
    } finally {
      await page.close();
    }
  });

  it("opens real local direction previews as an overlay and unmounts them on Escape", async () => {
    const { page, consoleErrors, externalRequests } = await openPage();
    try {
      const before = await page.locator('[data-testid="canvas-frame"]').boundingBox();
      await page.locator('[data-testid="direction-trigger"]').click();
      await expect.poll(() => page.locator('[data-testid="left-drawer"]').getAttribute("data-open"))
        .toBe("true");
      await expect.poll(() => page.locator('[data-testid="direction-card"]').count()).toBe(2);
      const previews = page.locator("[data-direction-preview]");
      await expect.poll(() => previews.count()).toBe(2);
      for (let index = 0; index < 2; index += 1) {
        expect(await previews.nth(index).getAttribute("sandbox")).toBe("allow-scripts");
        expect(await previews.nth(index).getAttribute("src"))
          .toMatch(/\/canvas\/direction-[ab]\/canvas\.html\?channel=/);
        expect(await previews.nth(index).getAttribute("aria-hidden")).toBe("true");
      }
      const after = await page.locator('[data-testid="canvas-frame"]').boundingBox();
      expect(after?.width).toBeCloseTo(before?.width ?? 0, 0);
      await page.keyboard.press("Escape");
      await expect.poll(() => page.locator('[data-testid="left-drawer"]').getAttribute("data-open"))
        .toBe("false");
      await expect.poll(() => page.locator("[data-direction-preview]").count()).toBe(0);
      expect(await page.locator('[data-testid="direction-trigger"]').evaluate(
        (element) => element === document.activeElement,
      )).toBe(true);
      expect(consoleErrors).toEqual([]);
      expect(externalRequests).toEqual([]);
    } finally {
      await page.close();
    }
  });

  it("uses one Annotate entry and applies a real mobile frame", async () => {
    const { page } = await openPage();
    try {
      await page.locator('[data-testid="annotate-toggle"]').click();
      expect(await page.locator("body").getAttribute("data-mode")).toBe("annotate");
      expect(await page.locator('[data-testid="annotate-toggle"]').getAttribute("aria-pressed"))
        .toBe("true");
      expect(await page.locator('[data-testid="tweaks-toggle"]').count()).toBe(0);
      expect(await page.locator('[data-testid="right-panel"]').getAttribute("data-open"))
        .toBe("false");

      await page.getByRole("button", { name: "Mobile" }).click();
      expect(await page.locator('[data-testid="canvas-viewport"]').getAttribute("data-breakpoint"))
        .toBe("mobile");
      await expect.poll(async () => (
        await page.locator('[data-testid="canvas-viewport"]').boundingBox()
      )?.width).toBeCloseTo(390, 0);
    } finally {
      await page.close();
    }
  });

  it("protects the canvas on a 390x844 Workbench viewport without horizontal overflow", async () => {
    const { page, consoleErrors, externalRequests } = await openPage({ width: 390, height: 844 });
    try {
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
      const canvas = await page.locator('[data-testid="canvas-frame"]').boundingBox();
      expect(canvas?.width).toBeGreaterThan(350);
      expect(canvas?.height).toBeGreaterThan(680);
      expect(await page.locator('[data-testid="direction-trigger"]').innerText()).toContain("Styles");
      expect((await page.locator('[data-testid="direction-trigger"]').boundingBox())?.width)
        .toBeGreaterThan(60);
      await page.locator('[data-testid="direction-trigger"]').click();
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
      expect(consoleErrors).toEqual([]);
      expect(externalRequests).toEqual([]);
    } finally {
      await page.close();
    }
  });

  it("scrubs the query token yet restores the trusted shell and API session on refresh", async () => {
    const { page, consoleErrors, externalRequests } = await openPage();
    try {
      expect(new URL(page.url()).search).toBe("");
      await page.reload({ waitUntil: "load" });
      await page.locator('[data-testid="canvas-frame"]').waitFor({ state: "visible" });
      await expect.poll(() => page.locator('[data-testid="canvas-frame"]').getAttribute("src"))
        .toContain("/canvas/direction-a/canvas.html");
      expect(consoleErrors).toEqual([]);
      expect(externalRequests).toEqual([]);
    } finally {
      await page.close();
    }
  });

  it("refreshes revision and canvas from an external operation through authenticated events", async () => {
    const { page, consoleErrors, externalRequests } = await openPage();
    try {
      const beforeCanvas = await page.locator('[data-testid="canvas-frame"]').getAttribute("src");
      await applyWorkspaceOperation(projectDir, {
        id: "external-shell-adjustment",
        op: "adjustNode",
        target: "hero.title",
        directionId: "direction-a",
        value: [{ property: "fontSize", value: 97 }],
        expectedChange: "Refresh an already-open Workbench",
        verification: { regions: ["hero.title"], viewports: ["desktop"] },
        baseRevision: 0,
      }, { actor: "codex" });

      await expect.poll(() => page.locator("[data-revision-label]").innerText(), { timeout: 5_000 })
        .toBe("revision 1");
      await expect.poll(() => page.locator('[data-testid="canvas-frame"]').getAttribute("src"))
        .not.toBe(beforeCanvas);
      await expect.poll(() => page.frameLocator("iframe").locator('[data-cxd-node="hero.title"]').evaluate(
        (element) => getComputedStyle(element).fontSize,
      )).toBe("97px");
      expect(await page.locator("[data-toast]").getAttribute("data-visible")).toBe("false");
      expect(consoleErrors).toEqual([]);
      expect(externalRequests).toEqual([]);
    } finally {
      await page.close();
    }
  });

  it("never lets a superseded state response roll revision, canvas, or mutation base backward", async () => {
    const isolated = await initializeWebWorkspace({
      sourceDir,
      project: `workbench-order-${Date.now()}-${Math.random().toString(16).slice(2)}`,
      request: "Serialize authoritative refreshes around mutations",
      directions: [
        { id: "direction-a", name: "Signal Chamber", sourceDir },
        { id: "direction-b", name: "Editorial Current", sourceDir },
      ],
    });
    await renderProject(isolated.root);
    const isolatedServer = await startWorkbenchServer({
      projectDir: isolated.root,
      port: 0,
      token: "ordering-token",
    });
    const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
    try {
      await page.goto(isolatedServer.url, { waitUntil: "load" });
      await expect.poll(() => page.evaluate(() => Boolean(
        (globalThis as typeof globalThis & { CodexDesignWorkbench?: unknown }).CodexDesignWorkbench,
      ))).toBe(true);
      await expect.poll(() => page.locator("[data-revision-label]").innerText()).toBe("revision 0");
      await expect.poll(() => page.locator('[data-testid="direction-trigger"]').isVisible())
        .toBe(true);
      await page.evaluate(() => {
        (globalThis as typeof globalThis & {
          CodexDesignWorkbench: { disconnectEvents(): void };
        }).CodexDesignWorkbench.disconnectEvents();
      });
      await page.evaluate(() => {
        const runtime = globalThis as typeof globalThis & {
          __cxdDelayedStateCaptured: boolean;
          __cxdStateFetches: number;
          __cxdReleaseDelayedState: () => void;
        };
        const nativeFetch = globalThis.fetch.bind(globalThis);
        let release = () => undefined;
        let delayNext = true;
        runtime.__cxdDelayedStateCaptured = false;
        runtime.__cxdStateFetches = 0;
        runtime.__cxdReleaseDelayedState = () => release();
        globalThis.fetch = async (input, init) => {
          const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url, location.href);
          if (url.pathname !== "/api/state") return nativeFetch(input, init);
          runtime.__cxdStateFetches += 1;
          if (!delayNext) return nativeFetch(input, init);
          delayNext = false;
          const response = await nativeFetch(input, { ...init, signal: undefined });
          runtime.__cxdDelayedStateCaptured = true;
          await new Promise<void>((resolve) => {
            release = resolve;
          });
          return response;
        };
      });

      await page.evaluate(() => {
        (globalThis as typeof globalThis & {
          CodexDesignWorkbench: { scheduleAuthoritativeRefresh(options?: unknown): unknown };
        }).CodexDesignWorkbench.scheduleAuthoritativeRefresh({ immediate: true });
      });
      await expect.poll(() => page.evaluate(() => {
        const runtime = globalThis as typeof globalThis & { __cxdDelayedStateCaptured: boolean };
        return runtime.__cxdDelayedStateCaptured;
      })).toBe(true);

      await page.locator('[data-testid="direction-trigger"]').click();
      await expect.poll(() => page.locator('[data-testid="direction-card"]').count()).toBe(2);
      await page.locator('[data-direction-id="direction-b"] .direction-select').dispatchEvent("click");
      await expect.poll(() => page.locator("[data-revision-label]").innerText()).toBe("revision 1");
      await expect.poll(() => page.locator('[data-testid="canvas-frame"]').getAttribute("src"))
        .toContain("/canvas/direction-b/canvas.html");

      await page.evaluate(() => {
        const runtime = globalThis as typeof globalThis & { __cxdReleaseDelayedState: () => void };
        runtime.__cxdReleaseDelayedState();
      });
      await page.waitForTimeout(300);
      expect(await page.locator("[data-revision-label]").innerText()).toBe("revision 1");
      expect(await page.locator('[data-testid="canvas-frame"]').getAttribute("src"))
        .toContain("/canvas/direction-b/canvas.html");

      await page.locator('[data-testid="direction-trigger"]').click();
      await page.locator('[data-direction-id="direction-a"] .direction-select').dispatchEvent("click");
      await expect.poll(() => page.locator("[data-revision-label]").innerText()).toBe("revision 2");
      const beforeCoalesce = await page.evaluate(() => {
        const runtime = globalThis as typeof globalThis & { __cxdStateFetches: number };
        return runtime.__cxdStateFetches;
      });
      await page.evaluate(() => {
        const workbench = (globalThis as typeof globalThis & {
          CodexDesignWorkbench: { scheduleAuthoritativeRefresh(): unknown };
        }).CodexDesignWorkbench;
        workbench.scheduleAuthoritativeRefresh();
        workbench.scheduleAuthoritativeRefresh();
        workbench.scheduleAuthoritativeRefresh();
      });
      await expect.poll(() => page.evaluate(() => {
        const runtime = globalThis as typeof globalThis & { __cxdStateFetches: number };
        return runtime.__cxdStateFetches;
      })).toBe(beforeCoalesce + 1);
    } finally {
      await page.close();
      await isolatedServer.close();
    }
  });

  it("resolves refresh waiters only from their required generation and carries aborted waiters forward", async () => {
    const isolated = await initializeWebWorkspace({
      sourceDir,
      project: `workbench-waiters-${Date.now()}-${Math.random().toString(16).slice(2)}`,
      request: "Resolve each refresh waiter from the generation it requested",
      directions: [{ id: "direction-a", name: "Signal Chamber", sourceDir }],
    });
    await renderProject(isolated.root);
    const isolatedServer = await startWorkbenchServer({
      projectDir: isolated.root,
      port: 0,
      token: "waiter-token",
    });
    const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
    try {
      await page.goto(isolatedServer.url, { waitUntil: "load" });
      await expect.poll(() => page.evaluate(() => Boolean(
        (globalThis as typeof globalThis & { CodexDesignWorkbench?: unknown }).CodexDesignWorkbench,
      ))).toBe(true);
      await expect.poll(() => page.locator('[data-testid="canvas-frame"]').getAttribute("src"))
        .toContain("/canvas/direction-a/canvas.html");
      expect(await page.locator('[data-testid="direction-trigger"]').isVisible()).toBe(true);
      await page.evaluate(() => {
        (globalThis as typeof globalThis & {
          CodexDesignWorkbench: { disconnectEvents(): void };
        }).CodexDesignWorkbench.disconnectEvents();
      });
      await page.evaluate(() => {
        const runtime = globalThis as typeof globalThis & {
          __cxdWaiterFetches: number;
          __cxdWaiterCaptured: number;
          __cxdArmWaiterDelay: () => void;
          __cxdReleaseWaiter: () => void;
          __cxdFirstWaiterResolved: boolean;
          __cxdSecondWaitersResolved: boolean;
          __cxdAbortWaitersResolved: boolean;
        };
        const nativeFetch = globalThis.fetch.bind(globalThis);
        let delayNext = false;
        let release = () => undefined;
        runtime.__cxdWaiterFetches = 0;
        runtime.__cxdWaiterCaptured = 0;
        runtime.__cxdFirstWaiterResolved = false;
        runtime.__cxdSecondWaitersResolved = false;
        runtime.__cxdAbortWaitersResolved = false;
        runtime.__cxdArmWaiterDelay = () => { delayNext = true; };
        runtime.__cxdReleaseWaiter = () => release();
        globalThis.fetch = async (input, init) => {
          const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url, location.href);
          if (url.pathname !== "/api/state") return nativeFetch(input, init);
          runtime.__cxdWaiterFetches += 1;
          if (!delayNext) return nativeFetch(input, init);
          delayNext = false;
          const response = await nativeFetch(input, { ...init, signal: undefined });
          runtime.__cxdWaiterCaptured += 1;
          await new Promise<void>((resolve) => { release = resolve; });
          return response;
        };
      });

      await page.evaluate(() => {
        const runtime = globalThis as typeof globalThis & {
          __cxdArmWaiterDelay: () => void;
          __cxdFirstWaiterResolved: boolean;
          CodexDesignWorkbench: { scheduleAuthoritativeRefresh(options?: unknown): Promise<unknown> };
        };
        runtime.__cxdArmWaiterDelay();
        void runtime.CodexDesignWorkbench.scheduleAuthoritativeRefresh({ immediate: true })
          .then(() => { runtime.__cxdFirstWaiterResolved = true; });
      });
      await expect.poll(() => page.evaluate(() => (
        globalThis as typeof globalThis & { __cxdWaiterCaptured: number }
      ).__cxdWaiterCaptured)).toBe(1);
      await page.evaluate(() => {
        const runtime = globalThis as typeof globalThis & {
          __cxdSecondWaitersResolved: boolean;
          CodexDesignWorkbench: { scheduleAuthoritativeRefresh(): Promise<unknown> };
        };
        void Promise.all([
          runtime.CodexDesignWorkbench.scheduleAuthoritativeRefresh(),
          runtime.CodexDesignWorkbench.scheduleAuthoritativeRefresh(),
          runtime.CodexDesignWorkbench.scheduleAuthoritativeRefresh(),
        ]).then(() => { runtime.__cxdSecondWaitersResolved = true; });
      });
      await page.evaluate(() => (
        globalThis as typeof globalThis & { __cxdReleaseWaiter: () => void }
      ).__cxdReleaseWaiter());
      await expect.poll(() => page.evaluate(() => (
        globalThis as typeof globalThis & { __cxdFirstWaiterResolved: boolean }
      ).__cxdFirstWaiterResolved)).toBe(true);
      await page.waitForTimeout(20);
      expect(await page.evaluate(() => (
        globalThis as typeof globalThis & { __cxdSecondWaitersResolved: boolean }
      ).__cxdSecondWaitersResolved)).toBe(false);
      await expect.poll(() => page.evaluate(() => (
        globalThis as typeof globalThis & { __cxdSecondWaitersResolved: boolean }
      ).__cxdSecondWaitersResolved)).toBe(true);
      expect(await page.evaluate(() => (
        globalThis as typeof globalThis & { __cxdWaiterFetches: number }
      ).__cxdWaiterFetches)).toBe(2);

      await page.evaluate(() => {
        const runtime = globalThis as typeof globalThis & {
          __cxdArmWaiterDelay: () => void;
          __cxdAbortWaitersResolved: boolean;
          CodexDesignWorkbench: { scheduleAuthoritativeRefresh(options?: unknown): Promise<unknown> };
        };
        runtime.__cxdArmWaiterDelay();
        const superseded = runtime.CodexDesignWorkbench.scheduleAuthoritativeRefresh({ immediate: true });
        setTimeout(() => {
          const winning = runtime.CodexDesignWorkbench.scheduleAuthoritativeRefresh({ immediate: true });
          void Promise.all([superseded, winning]).then(() => { runtime.__cxdAbortWaitersResolved = true; });
        }, 0);
      });
      await expect.poll(() => page.evaluate(() => (
        globalThis as typeof globalThis & { __cxdWaiterCaptured: number }
      ).__cxdWaiterCaptured)).toBe(2);
      await expect.poll(() => page.evaluate(() => (
        globalThis as typeof globalThis & { __cxdAbortWaitersResolved: boolean }
      ).__cxdAbortWaitersResolved)).toBe(true);
      await page.evaluate(() => (
        globalThis as typeof globalThis & { __cxdReleaseWaiter: () => void }
      ).__cxdReleaseWaiter());
      expect(await page.locator("[data-revision-label]").innerText()).toBe("revision 0");
    } finally {
      await page.close();
      await isolatedServer.close();
    }
  });

  it("bounds an unreachable refresh floor without blocking later ordinary refreshes", async () => {
    const isolated = await initializeWebWorkspace({
      sourceDir,
      project: `workbench-floor-${Date.now()}-${Math.random().toString(16).slice(2)}`,
      request: "Bound an unreachable refresh revision floor",
      directions: [{ id: "direction-a", name: "Signal Chamber", sourceDir }],
    });
    await renderProject(isolated.root);
    const isolatedServer = await startWorkbenchServer({
      projectDir: isolated.root,
      port: 0,
      token: "floor-token",
    });
    const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
    try {
      await page.goto(isolatedServer.url, { waitUntil: "load" });
      await expect.poll(() => page.locator('[data-testid="local-revision"]').innerText())
        .toBe("Local r00");
      expect(await page.locator('[data-testid="direction-trigger"]').isHidden()).toBe(true);
      await page.evaluate(() => {
        const runtime = globalThis as typeof globalThis & {
          __cxdFloorFetches: number;
          __cxdFloorRejected: string | null;
          __cxdFloorTimersActive: number;
          __cxdFloorInvalidErrors: string[];
          CodexDesignWorkbench: {
            disconnectEvents(): void;
            scheduleAuthoritativeRefresh(options?: unknown): Promise<unknown>;
          };
        };
        runtime.CodexDesignWorkbench.disconnectEvents();
        runtime.__cxdFloorFetches = 0;
        runtime.__cxdFloorRejected = null;
        runtime.__cxdFloorTimersActive = 0;
        runtime.__cxdFloorInvalidErrors = [];
        const tracked = new Set<number>();
        const nativeFetch = globalThis.fetch.bind(globalThis);
        const nativeSetTimeout = globalThis.setTimeout.bind(globalThis);
        const nativeClearTimeout = globalThis.clearTimeout.bind(globalThis);
        globalThis.fetch = async (input, init) => {
          const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url, location.href);
          if (url.pathname === "/api/state") runtime.__cxdFloorFetches += 1;
          return nativeFetch(input, init);
        };
        globalThis.setTimeout = ((handler: TimerHandler, timeout?: number, ...args: unknown[]) => {
          let id = 0;
          const wrapped = (...handlerArgs: unknown[]) => {
            if (tracked.delete(id)) runtime.__cxdFloorTimersActive -= 1;
            if (typeof handler === "function") handler(...handlerArgs);
          };
          id = nativeSetTimeout(wrapped, timeout, ...args);
          if (timeout === 100) {
            tracked.add(id);
            runtime.__cxdFloorTimersActive += 1;
          }
          return id;
        }) as typeof globalThis.setTimeout;
        globalThis.clearTimeout = ((id: number | undefined) => {
          if (id !== undefined && tracked.delete(id)) runtime.__cxdFloorTimersActive -= 1;
          nativeClearTimeout(id);
        }) as typeof globalThis.clearTimeout;
        for (const minimumRevision of [-1, 1.5, Number.MAX_SAFE_INTEGER + 1]) {
          void runtime.CodexDesignWorkbench.scheduleAuthoritativeRefresh({ minimumRevision, immediate: true })
            .catch((error) => runtime.__cxdFloorInvalidErrors.push(String(error)));
        }
        void runtime.CodexDesignWorkbench.scheduleAuthoritativeRefresh({ minimumRevision: 999, immediate: true })
          .catch((error) => { runtime.__cxdFloorRejected = String(error); });
      });
      await expect.poll(() => page.evaluate(() => (
        globalThis as typeof globalThis & { __cxdFloorInvalidErrors: string[] }
      ).__cxdFloorInvalidErrors.length)).toBe(3);
      await expect.poll(() => page.evaluate(() => (
        globalThis as typeof globalThis & { __cxdFloorRejected: string | null }
      ).__cxdFloorRejected), { timeout: 2_000 }).toContain("revision 999");
      expect(await page.evaluate(() => ({
        fetches: (globalThis as typeof globalThis & { __cxdFloorFetches: number }).__cxdFloorFetches,
        timers: (globalThis as typeof globalThis & { __cxdFloorTimersActive: number }).__cxdFloorTimersActive,
      }))).toEqual({ fetches: 4, timers: 0 });
      const beforeRecovery = await page.evaluate(() => (
        globalThis as typeof globalThis & { __cxdFloorFetches: number }
      ).__cxdFloorFetches);
      await page.evaluate(() => (
        globalThis as typeof globalThis & {
          CodexDesignWorkbench: { scheduleAuthoritativeRefresh(options?: unknown): Promise<unknown> };
        }
      ).CodexDesignWorkbench.scheduleAuthoritativeRefresh({ immediate: true }));
      expect(await page.evaluate(() => (
        globalThis as typeof globalThis & { __cxdFloorFetches: number }
      ).__cxdFloorFetches)).toBe(beforeRecovery + 1);
      expect(await page.locator("[data-revision-label]").innerText()).toBe("revision 0");
    } finally {
      await page.close();
      await isolatedServer.close();
    }
  });

  it("preserves durable mutation truth across pagehide and authoritative refresh failure", async () => {
    const isolated = await initializeWebWorkspace({
      sourceDir,
      project: `workbench-durable-${Date.now()}-${Math.random().toString(16).slice(2)}`,
      request: "Never deny a mutation that the server already committed",
      directions: [
        { id: "direction-a", name: "Signal Chamber", sourceDir },
        { id: "direction-b", name: "Editorial Current", sourceDir },
      ],
    });
    await renderProject(isolated.root);
    const isolatedServer = await startWorkbenchServer({
      projectDir: isolated.root,
      port: 0,
      token: "durable-token",
    });
    const firstPage = await browser.newPage({ viewport: { width: 1440, height: 900 } });
    try {
      await firstPage.goto(isolatedServer.url, { waitUntil: "load" });
      await expect.poll(() => firstPage.locator('[data-testid="direction-trigger"]').isVisible())
        .toBe(true);
      await firstPage.evaluate(() => {
        const runtime = globalThis as typeof globalThis & {
          __cxdDurablePostSucceeded: boolean;
          __cxdDurableStateCaptured: boolean;
          __cxdReleaseDurableState: () => void;
          __cxdAfterPagehide: boolean;
          __cxdTimeoutsAfterPagehide: number;
          CodexDesignWorkbench: { disconnectEvents(): void };
        };
        runtime.CodexDesignWorkbench.disconnectEvents();
        runtime.__cxdDurablePostSucceeded = false;
        runtime.__cxdDurableStateCaptured = false;
        runtime.__cxdAfterPagehide = false;
        runtime.__cxdTimeoutsAfterPagehide = 0;
        let release = () => undefined;
        runtime.__cxdReleaseDurableState = () => release();
        const nativeFetch = globalThis.fetch.bind(globalThis);
        const nativeSetTimeout = globalThis.setTimeout.bind(globalThis);
        globalThis.setTimeout = ((handler: TimerHandler, timeout?: number, ...args: unknown[]) => {
          if (runtime.__cxdAfterPagehide) runtime.__cxdTimeoutsAfterPagehide += 1;
          return nativeSetTimeout(handler, timeout, ...args);
        }) as typeof globalThis.setTimeout;
        globalThis.fetch = async (input, init) => {
          const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url, location.href);
          if (url.pathname === "/api/select-direction") {
            const response = await nativeFetch(input, init);
            runtime.__cxdDurablePostSucceeded = response.ok;
            return response;
          }
          if (url.pathname === "/api/state" && runtime.__cxdDurablePostSucceeded) {
            const response = await nativeFetch(input, { ...init, signal: undefined });
            runtime.__cxdDurableStateCaptured = true;
            await new Promise<void>((resolve) => { release = resolve; });
            return response;
          }
          return nativeFetch(input, init);
        };
      });
      await firstPage.locator('[data-testid="direction-trigger"]').click();
      await expect.poll(() => firstPage.locator('[data-testid="direction-card"]').count()).toBe(2);
      await firstPage.locator('[data-direction-id="direction-b"] .direction-select').dispatchEvent("click");
      await expect.poll(() => firstPage.evaluate(() => (
        globalThis as typeof globalThis & { __cxdDurableStateCaptured: boolean }
      ).__cxdDurableStateCaptured)).toBe(true);
      await firstPage.evaluate(() => {
        const runtime = globalThis as typeof globalThis & {
          __cxdAfterPagehide: boolean;
          __cxdReleaseDurableState: () => void;
        };
        runtime.__cxdAfterPagehide = true;
        dispatchEvent(new PageTransitionEvent("pagehide"));
        runtime.__cxdReleaseDurableState();
      });
      await firstPage.waitForTimeout(50);
      expect(await firstPage.locator("[data-save-label]").innerText()).not.toMatch(/Not saved|Session unavailable/);
      expect(await firstPage.locator("[data-toast]").getAttribute("data-visible")).toBe("false");
      expect(await firstPage.evaluate(() => (
        globalThis as typeof globalThis & { __cxdTimeoutsAfterPagehide: number }
      ).__cxdTimeoutsAfterPagehide)).toBe(0);
    } finally {
      await firstPage.close();
    }

    const recoveredPage = await browser.newPage({ viewport: { width: 1440, height: 900 } });
    try {
      await recoveredPage.goto(isolatedServer.url, { waitUntil: "load" });
      await expect.poll(() => recoveredPage.locator("[data-revision-label]").innerText()).toBe("revision 1");
      await expect.poll(() => recoveredPage.locator('[data-testid="direction-trigger"]').getAttribute("title"))
        .toContain("Editorial Current");
      await recoveredPage.evaluate(() => {
        (globalThis as typeof globalThis & {
          CodexDesignWorkbench: { disconnectEvents(): void };
        }).CodexDesignWorkbench.disconnectEvents();
      });
      await recoveredPage.route(`${isolatedServer.origin}/api/state`, (route) => route.abort());
      await recoveredPage.locator('[data-testid="direction-trigger"]').click();
      await expect.poll(() => recoveredPage.locator('[data-testid="direction-card"]').count()).toBe(2);
      await recoveredPage.locator('[data-direction-id="direction-a"] .direction-select').dispatchEvent("click");
      await expect.poll(() => recoveredPage.locator("[data-save-label]").innerText())
        .toBe("Saved locally · refresh pending");
      await expect.poll(() => recoveredPage.locator("[data-toast]").innerText())
        .toContain("Saved locally. Refresh pending");
      await recoveredPage.unroute(`${isolatedServer.origin}/api/state`);
    } finally {
      await recoveredPage.close();
    }

    const finalPage = await browser.newPage({ viewport: { width: 1440, height: 900 } });
    try {
      await finalPage.goto(isolatedServer.url, { waitUntil: "load" });
      await expect.poll(() => finalPage.locator("[data-revision-label]").innerText()).toBe("revision 2");
      await expect.poll(() => finalPage.locator('[data-testid="direction-trigger"]').isVisible())
        .toBe(true);
    } finally {
      await finalPage.close();
      await isolatedServer.close();
    }
  });

  it("recovers a failed durable refresh in the background while EventSource stays open", async () => {
    const isolated = await initializeWebWorkspace({
      sourceDir,
      project: `workbench-recovery-${Date.now()}-${Math.random().toString(16).slice(2)}`,
      request: "Recover committed state without waiting for another event",
      directions: [
        { id: "direction-a", name: "Signal Chamber", sourceDir },
        { id: "direction-b", name: "Editorial Current", sourceDir },
      ],
    });
    await renderProject(isolated.root);
    const isolatedServer = await startWorkbenchServer({
      projectDir: isolated.root,
      port: 0,
      token: "recovery-token",
    });
    const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
    await page.addInitScript(() => {
      const runtime = globalThis as typeof globalThis & {
        __cxdRecoveryEventSources: number;
        __cxdRecoveryPollStarted: number;
        __cxdRecoveryPollActive: number;
        __cxdRecoveryPollCleared: number;
      };
      runtime.__cxdRecoveryEventSources = 0;
      runtime.__cxdRecoveryPollStarted = 0;
      runtime.__cxdRecoveryPollActive = 0;
      runtime.__cxdRecoveryPollCleared = 0;
      const tracked = new Set<number>();
      const nativeSetInterval = globalThis.setInterval.bind(globalThis);
      const nativeClearInterval = globalThis.clearInterval.bind(globalThis);
      globalThis.setInterval = ((handler: TimerHandler, timeout?: number, ...args: unknown[]) => {
        const id = nativeSetInterval(handler, timeout, ...args);
        if (timeout === 2_000) {
          tracked.add(id);
          runtime.__cxdRecoveryPollStarted += 1;
          runtime.__cxdRecoveryPollActive += 1;
        }
        return id;
      }) as typeof globalThis.setInterval;
      globalThis.clearInterval = ((id: number | undefined) => {
        if (id !== undefined && tracked.delete(id)) {
          runtime.__cxdRecoveryPollActive -= 1;
          runtime.__cxdRecoveryPollCleared += 1;
          globalThis.name = `cxd-recovery-cleared-${runtime.__cxdRecoveryPollCleared}`;
        }
        nativeClearInterval(id);
      }) as typeof globalThis.clearInterval;

      class OpenEventSource extends EventTarget {
        static readonly CONNECTING = 0;
        static readonly OPEN = 1;
        static readonly CLOSED = 2;
        readonly CONNECTING = 0;
        readonly OPEN = 1;
        readonly CLOSED = 2;
        readonly url: string;
        readonly withCredentials = false;
        readyState = 0;
        onopen: ((event: Event) => void) | null = null;
        onmessage: ((event: MessageEvent) => void) | null = null;
        onerror: ((event: Event) => void) | null = null;
        constructor(url: string | URL) {
          super();
          this.url = String(url);
          runtime.__cxdRecoveryEventSources += 1;
          setTimeout(() => {
            this.readyState = 1;
            const event = new Event("open");
            this.onopen?.(event);
            this.dispatchEvent(event);
          }, 0);
        }
        close() {
          this.readyState = 2;
        }
      }
      Object.defineProperty(globalThis, "EventSource", {
        configurable: true,
        writable: true,
        value: OpenEventSource,
      });
    });

    try {
      await page.goto(isolatedServer.url, { waitUntil: "load" });
      await expect.poll(() => page.locator('[data-testid="direction-trigger"]').isVisible())
        .toBe(true);
      await page.evaluate(() => {
        const runtime = globalThis as typeof globalThis & {
          __cxdRecoveryFailNextState: boolean;
          __cxdRecoveryMutationCommitted: boolean;
          __cxdRecoveryStateInFlight: number;
          __cxdRecoveryStateMaxInFlight: number;
          __cxdRecoveryToasts: string[];
        };
        runtime.__cxdRecoveryFailNextState = false;
        runtime.__cxdRecoveryMutationCommitted = false;
        runtime.__cxdRecoveryStateInFlight = 0;
        runtime.__cxdRecoveryStateMaxInFlight = 0;
        runtime.__cxdRecoveryToasts = [];
        const nativeFetch = globalThis.fetch.bind(globalThis);
        globalThis.fetch = async (input, init) => {
          const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url, location.href);
          if (url.pathname === "/api/select-direction") {
            const response = await nativeFetch(input, init);
            if (response.ok) {
              runtime.__cxdRecoveryMutationCommitted = true;
              runtime.__cxdRecoveryFailNextState = true;
            }
            return response;
          }
          if (url.pathname !== "/api/state" || !runtime.__cxdRecoveryMutationCommitted) {
            return nativeFetch(input, init);
          }
          runtime.__cxdRecoveryStateInFlight += 1;
          runtime.__cxdRecoveryStateMaxInFlight = Math.max(
            runtime.__cxdRecoveryStateMaxInFlight,
            runtime.__cxdRecoveryStateInFlight,
          );
          try {
            if (runtime.__cxdRecoveryFailNextState) {
              runtime.__cxdRecoveryFailNextState = false;
              throw new TypeError("Controlled durable state network failure");
            }
            return await nativeFetch(input, init);
          } finally {
            runtime.__cxdRecoveryStateInFlight -= 1;
          }
        };
        const toast = document.querySelector("[data-toast]");
        if (!toast) throw new Error("toast is missing");
        new MutationObserver(() => {
          const message = toast.textContent ?? "";
          if (message.length > 0) runtime.__cxdRecoveryToasts.push(message);
        }).observe(toast, { childList: true });
      });

      await page.locator('[data-testid="direction-trigger"]').click();
      await expect.poll(() => page.locator('[data-testid="direction-card"]').count()).toBe(2);
      await page.locator('[data-direction-id="direction-b"] .direction-select').dispatchEvent("click");
      await expect.poll(() => page.locator("[data-save-label]").innerText())
        .toBe("Saved locally · refresh pending");
      expect(await page.locator("[data-revision-label]").innerText()).toBe("revision 0");
      await expect.poll(() => page.evaluate(() => ({
        active: (globalThis as typeof globalThis & { __cxdRecoveryPollActive: number }).__cxdRecoveryPollActive,
        started: (globalThis as typeof globalThis & { __cxdRecoveryPollStarted: number }).__cxdRecoveryPollStarted,
      }))).toEqual({ active: 1, started: 1 });
      await expect.poll(() => page.locator("[data-revision-label]").innerText(), { timeout: 7_000 })
        .toBe("revision 1");
      await expect.poll(() => page.locator('[data-testid="canvas-frame"]').getAttribute("src"))
        .toContain("/canvas/direction-b/canvas.html");
      await expect.poll(() => page.evaluate(() => (
        globalThis as typeof globalThis & { __cxdRecoveryPollActive: number }
      ).__cxdRecoveryPollActive)).toBe(0);
      expect(await page.evaluate(() => ({
        eventSources: (globalThis as typeof globalThis & { __cxdRecoveryEventSources: number }).__cxdRecoveryEventSources,
        maxInFlight: (globalThis as typeof globalThis & { __cxdRecoveryStateMaxInFlight: number }).__cxdRecoveryStateMaxInFlight,
        toasts: (globalThis as typeof globalThis & { __cxdRecoveryToasts: string[] }).__cxdRecoveryToasts,
      }))).toEqual({
        eventSources: 1,
        maxInFlight: 1,
        toasts: ["Saved locally. Refresh pending; reconnecting to authoritative state."],
      });

      await page.locator('[data-testid="direction-trigger"]').click();
      await expect.poll(() => page.locator('[data-testid="direction-card"]').count()).toBe(2);
      await page.locator('[data-direction-id="direction-a"] .direction-select').dispatchEvent("click");
      await expect.poll(() => page.locator("[data-save-label]").innerText())
        .toBe("Saved locally · refresh pending");
      await expect.poll(() => page.evaluate(() => (
        globalThis as typeof globalThis & { __cxdRecoveryPollActive: number }
      ).__cxdRecoveryPollActive)).toBe(1);
      expect(await page.evaluate(() => ({
        started: (globalThis as typeof globalThis & { __cxdRecoveryPollStarted: number }).__cxdRecoveryPollStarted,
        toasts: (globalThis as typeof globalThis & { __cxdRecoveryToasts: string[] }).__cxdRecoveryToasts.length,
      }))).toEqual({ started: 2, toasts: 2 });
      await page.goto("about:blank");
      expect(await page.evaluate(() => globalThis.name)).toBe("cxd-recovery-cleared-2");
    } finally {
      await page.close();
      await isolatedServer.close();
    }
  });

  it("falls back to one bounded two-second poller after repeated EventSource errors", async () => {
    const fallbackPaths = await initializeWebWorkspace({
      sourceDir,
      project: `workbench-poll-${Date.now()}-${Math.random().toString(16).slice(2)}`,
      request: "Recover external changes without event transport",
      directions: [{ id: "direction-a", name: "Signal Chamber", sourceDir }],
    });
    await renderProject(fallbackPaths.root);
    const fallbackServer = await startWorkbenchServer({
      projectDir: fallbackPaths.root,
      port: 0,
      token: "poll-token",
    });
    const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
    const consoleErrors: string[] = [];
    page.on("console", (message) => {
      if (message.type() === "error") consoleErrors.push(message.text());
    });
    page.on("pageerror", (error) => consoleErrors.push(error.message));
    await page.addInitScript(() => {
      const runtime = globalThis as typeof globalThis & {
        __cxdEventSourceInstances: number;
        __cxdPollIntervalsStarted: number;
        __cxdPollIntervalsActive: number;
        __cxdPollIntervalsCleared: number;
        __cxdOpenEventSource: () => void;
        __cxdFailEventSource: () => void;
      };
      runtime.__cxdEventSourceInstances = 0;
      runtime.__cxdPollIntervalsStarted = 0;
      runtime.__cxdPollIntervalsActive = 0;
      runtime.__cxdPollIntervalsCleared = 0;
      runtime.__cxdOpenEventSource = () => undefined;
      runtime.__cxdFailEventSource = () => undefined;
      const tracked = new Set<number>();
      const nativeSetInterval = globalThis.setInterval.bind(globalThis);
      const nativeClearInterval = globalThis.clearInterval.bind(globalThis);
      globalThis.setInterval = ((handler: TimerHandler, timeout?: number, ...args: unknown[]) => {
        const id = nativeSetInterval(handler, timeout, ...args);
        if (timeout === 2_000) {
          runtime.__cxdPollIntervalsStarted += 1;
          runtime.__cxdPollIntervalsActive += 1;
          tracked.add(id);
        }
        return id;
      }) as typeof globalThis.setInterval;
      globalThis.clearInterval = ((id: number | undefined) => {
        if (id !== undefined && tracked.delete(id)) {
          runtime.__cxdPollIntervalsActive -= 1;
          runtime.__cxdPollIntervalsCleared += 1;
          globalThis.name = `cxd-poll-cleared-${runtime.__cxdPollIntervalsCleared}`;
        }
        nativeClearInterval(id);
      }) as typeof globalThis.clearInterval;

      class FailingEventSource extends EventTarget {
        static readonly CONNECTING = 0;
        static readonly OPEN = 1;
        static readonly CLOSED = 2;
        readonly CONNECTING = 0;
        readonly OPEN = 1;
        readonly CLOSED = 2;
        readonly url: string;
        readonly withCredentials = false;
        readyState = 0;
        onopen: ((event: Event) => void) | null = null;
        onmessage: ((event: MessageEvent) => void) | null = null;
        onerror: ((event: Event) => void) | null = null;
        constructor(url: string | URL) {
          super();
          this.url = String(url);
          runtime.__cxdEventSourceInstances += 1;
          runtime.__cxdOpenEventSource = () => {
            this.readyState = 1;
            const event = new Event("open");
            this.onopen?.(event);
            this.dispatchEvent(event);
          };
          runtime.__cxdFailEventSource = () => {
            this.readyState = 0;
            for (const delay of [0, 20, 40]) {
              setTimeout(() => {
                const event = new Event("error");
                this.onerror?.(event);
                this.dispatchEvent(event);
              }, delay);
            }
          };
          for (const delay of [0, 20, 40]) {
            setTimeout(() => {
              const event = new Event("error");
              this.onerror?.(event);
              this.dispatchEvent(event);
            }, delay);
          }
        }
        close() {
          this.readyState = 2;
        }
      }
      Object.defineProperty(globalThis, "EventSource", {
        configurable: true,
        writable: true,
        value: FailingEventSource,
      });
    });

    try {
      await page.goto(fallbackServer.url, { waitUntil: "load" });
      await expect.poll(() => page.locator("[data-revision-label]").innerText()).toBe("revision 0");
      await applyWorkspaceOperation(fallbackPaths.root, {
        id: "external-poll-adjustment",
        op: "adjustNode",
        target: "hero.title",
        directionId: "direction-a",
        value: [{ property: "fontSize", value: 95 }],
        expectedChange: "Recover through bounded state polling",
        verification: { regions: ["hero.title"], viewports: ["desktop"] },
        baseRevision: 0,
      }, { actor: "codex" });

      await expect.poll(() => page.locator("[data-revision-label]").innerText(), { timeout: 7_000 })
        .toBe("revision 1");
      expect(await page.evaluate(() => ({
        instances: (globalThis as typeof globalThis & { __cxdEventSourceInstances: number }).__cxdEventSourceInstances,
        started: (globalThis as typeof globalThis & { __cxdPollIntervalsStarted: number }).__cxdPollIntervalsStarted,
        active: (globalThis as typeof globalThis & { __cxdPollIntervalsActive: number }).__cxdPollIntervalsActive,
      }))).toEqual({ instances: 1, started: 1, active: 1 });
      await page.evaluate(() => {
        (globalThis as typeof globalThis & { __cxdOpenEventSource: () => void }).__cxdOpenEventSource();
      });
      await expect.poll(() => page.evaluate(() => {
        const runtime = globalThis as typeof globalThis & { __cxdPollIntervalsActive: number };
        return runtime.__cxdPollIntervalsActive;
      })).toBe(0);
      await page.evaluate(() => {
        (globalThis as typeof globalThis & { __cxdFailEventSource: () => void }).__cxdFailEventSource();
      });
      await expect.poll(() => page.evaluate(() => {
        const runtime = globalThis as typeof globalThis & { __cxdPollIntervalsActive: number };
        return runtime.__cxdPollIntervalsActive;
      })).toBe(1);
      expect(await page.locator("[data-toast]").getAttribute("data-visible")).toBe("false");
      expect(consoleErrors).toEqual([]);
      await page.evaluate(() => {
        const runtime = globalThis as typeof globalThis & { __cxdToastMessages: string[] };
        runtime.__cxdToastMessages = [];
        const toast = document.querySelector("[data-toast]");
        if (!toast) throw new Error("toast is missing");
        new MutationObserver(() => {
          const message = toast.textContent ?? "";
          if (message.length > 0) runtime.__cxdToastMessages.push(message);
        }).observe(toast, { childList: true });
      });
      await page.route(`${fallbackServer.origin}/api/state`, (route) => route.abort());
      await page.waitForTimeout(4_300);
      expect(await page.evaluate(() => {
        const runtime = globalThis as typeof globalThis & { __cxdToastMessages: string[] };
        return runtime.__cxdToastMessages;
      })).toHaveLength(1);
      await page.unroute(`${fallbackServer.origin}/api/state`);
      await page.waitForTimeout(2_300);
      await page.route(`${fallbackServer.origin}/api/state`, (route) => route.abort());
      await page.waitForTimeout(2_300);
      expect(await page.evaluate(() => {
        const runtime = globalThis as typeof globalThis & { __cxdToastMessages: string[] };
        return runtime.__cxdToastMessages;
      })).toHaveLength(2);
      await page.goto("about:blank");
      expect(await page.evaluate(() => globalThis.name)).toBe("cxd-poll-cleared-2");
    } finally {
      await page.close();
      await fallbackServer.close();
    }
  });
});

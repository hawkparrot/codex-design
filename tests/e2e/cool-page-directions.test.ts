import { access, readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { chromium, type Browser, type Page } from "@playwright/test";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { sha256 } from "../../src/fs.js";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const directions = ["signal-chamber", "cold-reactor", "dark-matter"] as const;
const nodes = [
  "nav.brand",
  "nav.primary",
  "hero.eyebrow",
  "hero.title",
  "hero.body",
  "hero.primary",
  "hero.secondary",
  "field.primary",
  "section.manifesto",
  "section.details",
  "footer.status",
] as const;
const retainedCopy = [
  "NEON VOID",
  "Motion",
  "Depth",
  "Response",
  "HTML / CSS",
  "JavaScript",
  "UI / UX",
  "Performance",
  "Connect",
] as const;

let browser: Browser;

function sourcePath(direction: (typeof directions)[number]): string {
  return path.join(root, "examples/web-app/directions", direction, "index.html");
}

async function openDirection(
  direction: (typeof directions)[number],
  viewport = { width: 1440, height: 900 },
  reducedMotion: "reduce" | "no-preference" = "no-preference",
): Promise<{ page: Page; consoleErrors: string[]; externalRequests: string[] }> {
  const page = await browser.newPage({ viewport, reducedMotion });
  const consoleErrors: string[] = [];
  const externalRequests: string[] = [];
  page.on("console", (message) => {
    if (message.type() === "error") consoleErrors.push(message.text());
  });
  page.on("pageerror", (error) => consoleErrors.push(error.message));
  page.on("request", (request) => {
    if (/^https?:/i.test(request.url())) externalRequests.push(request.url());
  });
  await page.goto(pathToFileURL(sourcePath(direction)).href, { waitUntil: "load" });
  await page.evaluate(() => document.fonts.ready);
  return { page, consoleErrors, externalRequests };
}

beforeAll(async () => {
  browser = await chromium.launch({ headless: true });
});

afterAll(async () => {
  await browser.close();
});

describe("cool-page three-direction dogfood", () => {
  it("freezes the exact target contract without checking embedded binary data into Git", async () => {
    const contractPath = path.join(root, "examples/web-app/reference-contract.json");
    await access(contractPath);
    const contract = JSON.parse(await readFile(contractPath, "utf8")) as {
      target: { sha256: string; bytes: number; embeddedAssets: { count: number; mimeTypes: string[] } };
      content: { retainedCopy: string[] };
      interactions: { events: string[]; hooks: string[] };
    };
    expect(contract.target.sha256).toBe("4f5773b1735d38606989a28ed06b6ace607c7a1ab98d4cfafbe8857252a34e4c");
    expect(contract.target.bytes).toBe(8_229_459);
    expect(contract.target.embeddedAssets).toMatchObject({
      count: 5,
      mimeTypes: ["image/svg+xml", "image/png"],
    });
    expect(contract.content.retainedCopy).toEqual(expect.arrayContaining(retainedCopy));
    expect(contract.interactions.events).toEqual(expect.arrayContaining(["pointermove", "click", "keydown", "scroll", "resize"]));
    expect(contract.interactions.hooks).toEqual(expect.arrayContaining(["power", "connect", "close-modal", "data-scroll"]));
    expect(JSON.stringify(contract)).not.toContain("base64");
  });

  it("exposes one stable node per contract role and preserves the content and function hooks", async () => {
    for (const direction of directions) {
      await access(sourcePath(direction));
      const html = await readFile(sourcePath(direction), "utf8");
      expect(html).not.toMatch(/(?:src|href)=["']https?:/i);
      for (const copy of retainedCopy) expect(html).toContain(copy);
      const { page, consoleErrors, externalRequests } = await openDirection(direction);
      for (const node of nodes) {
        expect(await page.locator(`[data-cxd-node="${node}"]`).count(), `${direction}:${node}`).toBe(1);
      }
      expect(await page.locator("#power").getAttribute("aria-pressed")).toBe("true");
      await page.locator("#power").click();
      expect(await page.locator("#power").getAttribute("aria-pressed")).toBe("false");
      await page.locator("#connect").click();
      expect(await page.locator("#modal").getAttribute("aria-hidden")).toBe("false");
      await page.locator("#close-modal").click();
      expect(await page.locator("#modal").getAttribute("aria-hidden")).toBe("true");
      expect(consoleErrors).toEqual([]);
      expect(externalRequests).toEqual([]);
      await page.close();
    }
  });

  it("uses three materially different macro frames with live motion and intensity moments", async () => {
    const signatures: string[] = [];
    const screenshots: string[] = [];
    for (const direction of directions) {
      const { page } = await openDirection(direction);
      signatures.push(await page.evaluate(() => {
        const ids = ["hero.title", "field.primary", "section.manifesto", "section.details"];
        return ids.map((id) => {
          const element = document.querySelector<HTMLElement>(`[data-cxd-node="${id}"]`)!;
          const rect = element.getBoundingClientRect();
          const style = getComputedStyle(element);
          return [id, Math.round(rect.x), Math.round(rect.y), Math.round(rect.width), Math.round(rect.height), style.fontFamily, style.position].join(":");
        }).join("|");
      }));
      const animations = await page.evaluate(() => document.getAnimations().map((animation) => ({
        playState: animation.playState,
        iterations: Number((animation.effect as AnimationEffect & { getTiming(): EffectTiming }).getTiming().iterations),
      })));
      expect(animations.length, `${direction}:animations`).toBeGreaterThanOrEqual(5);
      expect(animations.filter(({ iterations }) => iterations === Infinity).length, `${direction}:continuous`).toBeGreaterThanOrEqual(2);
      expect(await page.locator("[data-motion-moment]").count(), `${direction}:moments`).toBeGreaterThanOrEqual(3);
      screenshots.push(sha256(await page.screenshot({ animations: "allow" })));
      await page.close();
    }
    expect(new Set(signatures).size).toBe(3);
    expect(new Set(screenshots).size).toBe(3);
  });

  it("respects reduced motion and remains usable at desktop and mobile viewports", async () => {
    for (const direction of directions) {
      const reduced = await openDirection(direction, { width: 1440, height: 900 }, "reduce");
      expect(await reduced.page.evaluate(() => document.getAnimations().length), `${direction}:reduced`).toBe(0);
      await reduced.page.close();

      for (const viewport of [{ width: 1440, height: 900 }, { width: 390, height: 844 }]) {
        const { page, consoleErrors, externalRequests } = await openDirection(direction, viewport);
        const audit = await page.evaluate(() => {
          const stable = [...document.querySelectorAll<HTMLElement>("[data-cxd-node]")]
            .filter((element) => element.getAttribute("aria-hidden") !== "true");
          return {
            pageOverflow: document.documentElement.scrollWidth - innerWidth,
            clipped: stable.filter((element) => {
              const rect = element.getBoundingClientRect();
              const style = getComputedStyle(element);
              if (rect.bottom < 0 || rect.top > innerHeight) return false;
              return rect.left < -1 || rect.right > innerWidth + 1 ||
                (style.overflow !== "visible" && (element.scrollWidth > element.clientWidth + 2 || element.scrollHeight > element.clientHeight + 2));
            }).map((element) => element.dataset.cxdNode),
          };
        });
        expect(audit.pageOverflow, `${direction}:${viewport.width}:overflow`).toBeLessThanOrEqual(1);
        expect(audit.clipped, `${direction}:${viewport.width}:clipped`).toEqual([]);
        await page.keyboard.press("Tab");
        expect(await page.locator(":focus-visible").count(), `${direction}:${viewport.width}:focus`).toBe(1);
        expect(consoleErrors).toEqual([]);
        expect(externalRequests).toEqual([]);
        await page.close();
      }
    }
  });
});

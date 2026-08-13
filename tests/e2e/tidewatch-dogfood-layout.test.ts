import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { chromium, type Browser } from "@playwright/test";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

const civicGlass = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../../dogfood/tidewatch/directions/civic-glass/index.html",
);

let browser: Browser;

beforeAll(async () => {
  browser = await chromium.launch({ headless: true });
});

afterAll(async () => {
  await browser.close();
});

describe("Tidewatch Civic Glass layout", () => {
  it.each([
    ["desktop", { width: 1440, height: 900 }],
    ["mobile", { width: 390, height: 844 }],
  ] as const)("keeps every visible stable node inside the %s viewport", async (_name, viewport) => {
    const page = await browser.newPage({ viewport });
    try {
      await page.setContent(await readFile(civicGlass, "utf8"), { waitUntil: "load" });
      const clipped = await page.evaluate(() => [...document.querySelectorAll<HTMLElement>("[data-cxd-node]")]
        .filter((element) => element.getAttribute("aria-hidden") !== "true")
        .flatMap((element) => {
          const rect = element.getBoundingClientRect();
          const style = getComputedStyle(element);
          const visible = style.display !== "none" && style.visibility !== "hidden"
            && rect.width > 0 && rect.height > 0 && rect.bottom > 0 && rect.top < innerHeight;
          if (!visible) return [];
          return rect.left < -1 || rect.right > innerWidth + 1
            || (style.overflow !== "visible" && (
              element.scrollWidth > element.clientWidth + 2
              || element.scrollHeight > element.clientHeight + 2
            )) ? [element.dataset.cxdNode ?? "unknown"] : [];
        }));
      expect(clipped).toEqual([]);
    } finally {
      await page.close();
    }
  });
});

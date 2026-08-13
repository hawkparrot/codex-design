import { readFile } from "node:fs/promises";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { canonicalHash } from "../../src/fs.js";
import { validateWebSourceHtml } from "../../src/web-renderer.js";

const root = path.resolve("dogfood/tidewatch/directions");
const directions = ["night-grid", "paper-tide", "civic-glass"] as const;

async function readDirection(id: (typeof directions)[number]): Promise<string> {
  return readFile(path.join(root, id, "index.html"), "utf8");
}

describe("Tidewatch direction sources", () => {
  it.each(directions)("%s exposes exact metric and Pier 04 edit targets", async (id) => {
    const html = await readDirection(id);
    expect(html).toContain('data-cxd-node="metric.value"');
    expect(html).toContain('data-cxd-node="district.pier-04"');
    expect(validateWebSourceHtml(html)).toContain("metric.value");
    expect(validateWebSourceHtml(html)).toContain("district.pier-04");
  });

  it("keeps three materially separate canonical sources", async () => {
    const sources = await Promise.all(directions.map(readDirection));
    expect(new Set(sources.map(canonicalHash)).size).toBe(3);
  });
});

import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { importDesignSystem } from "../../src/importer.js";

const fixture = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../fixtures/animation-demo-source",
);

describe("importDesignSystem", () => {
  it("uses JSON tokens over CSS values and preserves provenance", async () => {
    const result = await importDesignSystem(fixture);

    expect(result.tokens.values["color.accent"]).toEqual({
      value: "#315f5b",
      source: "tokens-json",
      sourcePath: "tokens.json",
    });
    expect(result.tokens.values["color.background"]?.value).toBe("#f4efe4");
    expect(result.tokens.values["type.body"]?.source).toBe("fallback");
  });

  it("finds local assets and reusable class names in stable order", async () => {
    const result = await importDesignSystem(fixture);

    expect(result.tokens.assets).toEqual([
      {
        id: "asset.assets-logo",
        kind: "image",
        sourcePath: "assets/logo.svg",
        outputPath: "assets/assets-logo.svg",
      },
    ]);
    expect(result.components.classes.map((entry) => entry.name)).toEqual([
      "evidence-row",
      "report-shell",
    ]);
  });

  it("normalizes equivalent source-directory paths", async () => {
    expect(await importDesignSystem(`${fixture}${path.sep}`)).toEqual(
      await importDesignSystem(fixture),
    );
  });

  it.each([
    "/*",
    "url(https://example.invalid/leak.png)",
    "u\\72l(https://example.invalid/leak.png)",
  ])("rejects unsafe token value %s", async (value) => {
    const root = await mkdtemp(path.join(os.tmpdir(), "codex-design-import-"));
    try {
      await writeFile(
        path.join(root, "tokens.json"),
        JSON.stringify({ "color.accent": value }),
        "utf8",
      );

      await expect(importDesignSystem(root)).rejects.toMatchObject({ code: "schema_invalid" });
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("rejects assets whose normalized ids and output paths collide", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "codex-design-import-"));
    try {
      const assets = path.join(root, "assets");
      await mkdir(assets);
      await writeFile(path.join(assets, "logo-dark.svg"), "<svg/>", "utf8");
      await writeFile(path.join(assets, "logo_dark.svg"), "<svg/>", "utf8");

      await expect(importDesignSystem(root)).rejects.toMatchObject({ code: "schema_invalid" });
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});

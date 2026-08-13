import { cp, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { runCli } from "../../src/cli.js";
import { sha256, writeJsonAtomic } from "../../src/fs.js";
import {
  assertProjectReady,
  commitProjectTree,
  getProjectPaths,
  initializeProject,
} from "../../src/project.js";
import { renderHtml, renderProject } from "../../src/renderer.js";
import { validateDesign } from "../../src/schema.js";
import { makeDesign, makeTokenManifest } from "../helpers/factories.js";

const fixture = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../fixtures/animation-demo-source",
);

const roots: string[] = [];

afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

async function makeReadyProject(): Promise<{
  root: string;
  canvas: string;
  design: string;
  tokens: string;
}> {
  const root = await mkdtemp(path.join(os.tmpdir(), "codex-design-render-"));
  roots.push(root);
  const sourceDir = path.join(root, "source");
  await cp(fixture, sourceDir, { recursive: true });
  const initialized = await initializeProject({
    sourceDir,
    project: "demo",
    request: "四段式动画 demo",
    surface: "animation-demo",
  });
  return {
    root: initialized.root,
    canvas: initialized.canvas,
    design: initialized.design,
    tokens: initialized.tokens,
  };
}

async function invoke(argv: string[]): Promise<{ exitCode: number; stdout: string[]; stderr: string[] }> {
  const stdout: string[] = [];
  const stderr: string[] = [];
  const exitCode = await runCli(argv, {
    stdout: (line) => stdout.push(line),
    stderr: (line) => stderr.push(line),
  });
  return { exitCode, stdout, stderr };
}

describe("animation renderer", () => {
  it("renders every stable node and deterministic browser hook", () => {
    const design = makeDesign();
    design.nodes.push({
      id: "extra.node",
      type: "text",
      frame: "stage.main",
      text: "A schema-valid extension node",
      role: "supporting-note",
      dom: { selector: "[data-cxd-node='extra.node']" },
    });
    const html = renderHtml(design, makeTokenManifest());

    for (const node of design.nodes) expect(html).toContain(`data-cxd-node="${node.id}"`);
    expect(html).toContain("window.setDemoStep");
    expect(html).toContain("window.playDemo");
    expect(html).toContain("window.pauseDemo");
    expect(html).toContain("window.replayDemo");
    expect(html).toContain("window.CodexDesign");
    expect(html).toContain("prefers-reduced-motion: reduce");
    expect(html).toContain('<link rel="icon" href="data:,">');
    expect(html).toContain("Math.trunc(Number(index))");
    expect(html).toContain("currentStep = targetIndex");
    expect(html).toContain("aspect-ratio: auto");
    expect(html).not.toContain("transition: all");
    expect(html).not.toMatch(/https?:\/\//);
  });

  it("rejects animation definitions that cannot map to the four visual states", () => {
    const fiveBeats = makeDesign();
    fiveBeats.animation.beats.push({
      id: "beat.extra",
      timeMs: 18_000,
      durationMs: 4_500,
      label: "extra",
      state: "unsupported fifth state",
    });
    expect(() => renderHtml(fiveBeats, makeTokenManifest())).toThrowError(
      expect.objectContaining({ code: "schema_invalid" }),
    );

    const nonMonotonic = makeDesign();
    nonMonotonic.animation.beats[1].timeMs = 9_000;
    nonMonotonic.animation.beats[2].timeMs = 4_500;
    expect(() => renderHtml(nonMonotonic, makeTokenManifest())).toThrowError(
      expect.objectContaining({ code: "schema_invalid" }),
    );
  });

  it("is byte-deterministic for the same design state", () => {
    const design = makeDesign();
    const tokens = makeTokenManifest();
    expect(renderHtml(design, tokens)).toBe(renderHtml(design, tokens));
  });

  it("emits a source-lint-safe visual system", () => {
    const html = renderHtml(makeDesign(), makeTokenManifest());

    expect(html).not.toMatch(
      /(white-space\s*:\s*nowrap[^}]{0,160}overflow\s*:\s*hidden|overflow\s*:\s*hidden[^}]{0,160}white-space\s*:\s*nowrap)/is,
    );
    expect(html).not.toMatch(/\b(Inter|Roboto|Arial|Open Sans|Lato|system-ui)\b/i);
    expect(html).not.toMatch(/box-shadow\s*:/i);
    expect(html).not.toMatch(/font-size\s*:[^;]*vw[^;]*;/i);
    expect(html).not.toMatch(/letter-spacing\s*:\s*-\s*(?:0?\.\d+|\d)/i);
  });

  it("keeps wrapped mobile evidence clear of the priority stamp", () => {
    const html = renderHtml(makeDesign(), makeTokenManifest());

    expect(html).toMatch(
      /@media \(max-width: 760px\)[\s\S]*?\.evidence-name \{[^}]*font-size: 13px;[^}]*\}/,
    );
    expect(html).toMatch(
      /@media \(max-width: 760px\)[\s\S]*?\.priority-stamp \{[^}]*position: static;[^}]*\}/,
    );
    expect(html).toContain(".story-copy h1 { max-width: 14ch; font-size: 42px !important; }");
  });

  it("escapes user strings and script-state serialization", () => {
    const design = makeDesign();
    design.meta.project = "demo<script>alert(1)</script>";
    design.nodes[0].text = "<b>bold</b>";
    const html = renderHtml(design, makeTokenManifest());

    expect(html).not.toContain("<b>bold</b>");
    expect(html).toContain("&lt;b&gt;bold&lt;/b&gt;");
    expect(html).not.toContain("<script>alert(1)</script>");
    expect(html).toContain("\\u003c");
  });

  it("writes canvas.html, returns its hash, and leaves the project ready", async () => {
    const project = await makeReadyProject();

    const result = await renderProject(project.root);
    const html = await readFile(project.canvas, "utf8");

    expect(result.artifactHash).toMatch(/^[a-f0-9]{64}$/);
    expect(result.artifactHash).toBe(sha256(html));
    expect(html).toContain("data-cxd-stage");
    await expect(assertProjectReady(project.root)).resolves.toBeDefined();
  });

  it("rejects an incomplete project before rendering", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "codex-design-render-"));
    roots.push(root);
    const paths = getProjectPaths(root);
    await writeJsonAtomic(paths.design, makeDesign());
    await writeJsonAtomic(paths.tokens, makeTokenManifest());

    await expect(renderProject(root)).rejects.toEqual(expect.objectContaining({ code: "schema_invalid" }));
  });

  it.each([
    ["CSS comment", "/* leak */"],
    ["statement terminator", "#fff; --x: 1"],
    ["brace", "{ color: red }"],
    ["url()", "url(https://example.invalid/leak.png)"],
    ["@import", "@import url(x.css)"],
    ["protocol", "https://example.invalid"],
    ["escape", "u\\72l(https://example.invalid)"],
    ["control", "\x00"],
  ])("rejects an on-disk token value containing %s", async (_label, value) => {
    const project = await makeReadyProject();
    const tokens = JSON.parse(await readFile(project.tokens, "utf8")) as ReturnType<typeof makeTokenManifest>;
    tokens.values["color.accent"] = { value, source: "tokens-json", sourcePath: "tokens.json" };
    await writeJsonAtomic(project.tokens, tokens);
    await commitProjectTree(project.root);

    await expect(renderProject(project.root)).rejects.toEqual(
      expect.objectContaining({ code: "schema_invalid" }),
    );
  });

  it("rejects a malformed on-disk token entry after publication recommit", async () => {
    const project = await makeReadyProject();
    const tokens = JSON.parse(await readFile(project.tokens, "utf8")) as Record<string, unknown>;
    const values = tokens.values as Record<string, unknown>;
    values["color.accent"] = { value: "#fff" };
    await writeJsonAtomic(project.tokens, tokens);
    await commitProjectTree(project.root);

    await expect(renderProject(project.root)).rejects.toEqual(
      expect.objectContaining({ code: "schema_invalid" }),
    );
  });

  it("rejects a manifest missing a required render token", async () => {
    const project = await makeReadyProject();
    const tokens = JSON.parse(await readFile(project.tokens, "utf8")) as ReturnType<typeof makeTokenManifest>;
    delete tokens.values["color.background"];
    await writeJsonAtomic(project.tokens, tokens);
    await commitProjectTree(project.root);

    await expect(renderProject(project.root)).rejects.toEqual(
      expect.objectContaining({ code: "schema_invalid" }),
    );
  });

  it.each([
    "../escape.svg",
    "%2e%2e/escape.svg",
    "assets/%2f..%2fsecret.svg",
    "C:/windows/logo.svg",
    "assets/logo.svg?x=1",
    "assets/logo.svg#x",
    " https:evil.example/leak.png",
  ])("rejects an asset with unsafe outputPath %s", async (outputPath) => {
    const project = await makeReadyProject();
    const tokens = JSON.parse(await readFile(project.tokens, "utf8")) as ReturnType<typeof makeTokenManifest>;
    const asset = tokens.assets[0];
    expect(asset).toBeDefined();
    asset.outputPath = outputPath;
    await writeJsonAtomic(project.tokens, tokens);
    await commitProjectTree(project.root);

    await expect(renderProject(project.root)).rejects.toEqual(
      expect.objectContaining({ code: "schema_invalid" }),
    );
  });

  it("rejects a missing local asset after publication recommit", async () => {
    const project = await makeReadyProject();
    const tokens = JSON.parse(await readFile(project.tokens, "utf8")) as ReturnType<typeof makeTokenManifest>;
    const asset = tokens.assets[0];
    expect(asset).toBeDefined();
    asset.outputPath = "assets/missing.png";
    await writeJsonAtomic(project.tokens, tokens);
    await commitProjectTree(project.root);

    await expect(renderProject(project.root)).rejects.toEqual(
      expect.objectContaining({ code: "schema_invalid" }),
    );
  });

  it("rejects duplicate asset ids and kind/extension mismatches", () => {
    const duplicate = makeTokenManifest();
    duplicate.assets = [
      { id: "asset.logo", kind: "image", sourcePath: "assets/logo.svg", outputPath: "assets/logo.svg" },
      { id: "asset.logo", kind: "image", sourcePath: "assets/other.svg", outputPath: "assets/other.svg" },
    ];
    expect(() => renderHtml(makeDesign(), duplicate)).toThrowError(
      expect.objectContaining({ code: "schema_invalid" }),
    );

    const mismatch = makeTokenManifest();
    mismatch.assets = [
      { id: "asset.font", kind: "font", sourcePath: "assets/logo.svg", outputPath: "assets/logo.svg" },
    ];
    expect(() => renderHtml(makeDesign(), mismatch)).toThrowError(
      expect.objectContaining({ code: "schema_invalid" }),
    );
  });

  it("rejects token ids that collapse to the same CSS custom property", () => {
    const tokens = makeTokenManifest();
    tokens.values["color.fooBar"] = {
      value: "red",
      source: "tokens-json",
      sourcePath: "tokens.json",
    };
    tokens.values["color.foo-bar"] = {
      value: "blue",
      source: "tokens-json",
      sourcePath: "tokens.json",
    };

    expect(() => renderHtml(makeDesign(), tokens)).toThrowError(
      expect.objectContaining({ code: "schema_invalid" }),
    );
  });

  it("rejects binding property names that can inject CSS or network requests", () => {
    const design = makeDesign();
    design.nodes[0]!.bindings = {
      color: "color.text",
      "background-image:url(https://example.invalid/leak.png);color": "color.accent",
    };

    expect(() => validateDesign(design)).toThrowError(
      expect.objectContaining({ code: "schema_invalid" }),
    );
    expect(() => renderHtml(design, makeTokenManifest())).toThrowError(
      expect.objectContaining({ code: "schema_invalid" }),
    );
  });

  it("rejects a node binding that references an unknown token", () => {
    const design = makeDesign();
    design.nodes[0]!.bindings = { color: "color.missing" };

    expect(() => renderHtml(design, makeTokenManifest())).toThrowError(
      expect.objectContaining({ code: "schema_invalid" }),
    );
  });
});

describe("runCli render", () => {
  it("renders a project and prints a machine-readable result", async () => {
    const project = await makeReadyProject();

    const result = await invoke(["render", project.root]);

    expect(result.exitCode).toBe(0);
    expect(result.stderr).toEqual([]);
    const parsed = JSON.parse(result.stdout[0] ?? "{}");
    expect(parsed.command).toBe("render");
    expect(parsed.artifactHash).toMatch(/^[a-f0-9]{64}$/);
    expect(parsed.revision).toBe(0);
  });

  it("rejects a missing project directory", async () => {
    const result = await invoke(["render"]);

    expect(result.exitCode).toBe(2);
    expect(result.stdout).toEqual([]);
    expect(JSON.parse(result.stderr[0] ?? "{}")).toMatchObject({ error: "schema_invalid" });
  });

  it("rejects extra positional arguments", async () => {
    const project = await makeReadyProject();

    const result = await invoke(["render", project.root, "extra"]);

    expect(result.exitCode).toBe(2);
    expect(result.stdout).toEqual([]);
    expect(JSON.parse(result.stderr[0] ?? "{}")).toMatchObject({ error: "schema_invalid" });
  });

  it("rejects an unknown command", async () => {
    const result = await invoke(["export", "."]);

    expect(result.exitCode).toBe(2);
    expect(result.stdout).toEqual([]);
    expect(JSON.parse(result.stderr[0] ?? "{}")).toMatchObject({ error: "schema_invalid" });
  });
});

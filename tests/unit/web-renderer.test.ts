import { cp, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { readJson } from "../../src/fs.js";
import { renderProject } from "../../src/renderer.js";
import { validateDesign, validateVerificationReport } from "../../src/schema.js";
import type { DesignCxd } from "../../src/types.js";
import { materializeWebProject, renderWebDirection } from "../../src/web-renderer.js";
import type { DirectionDefinition } from "../../src/workspace-types.js";
import { getDirectionPaths, initializeWebWorkspace } from "../../src/workspace.js";
import { CODEX_DESIGN_VERSION } from "../../src/version.js";

const fixture = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../fixtures/web-app-source",
);
const HASH = "a".repeat(64);
const temporaryRoots: string[] = [];

function makeDirection(overrides: Partial<DirectionDefinition> = {}): DirectionDefinition {
  return {
    id: "direction-a",
    name: "Signal Chamber",
    status: "selected",
    sourcePath: "directions/direction-a/source/index.html",
    sourceHash: HASH,
    artifactPath: "directions/direction-a/canvas.html",
    artifactHash: "0".repeat(64),
    revision: 0,
    adjustments: {
      "hero.title": [
        { property: "fontSize", value: 82 },
        { property: "lineHeight", value: 0.88 },
        { property: "letterSpacing", value: -3 },
        { property: "color", value: "#f05b36" },
        { property: "x", value: 24 },
        { property: "y", value: -8 },
        { property: "motionDelay", value: 640 },
      ],
    },
    ...overrides,
  };
}

function makeWebDesign(direction = makeDirection()): DesignCxd {
  return {
    meta: {
      schema: "codex-design.cxd",
      schemaVersion: CODEX_DESIGN_VERSION,
      project: "web-demo",
      createdAt: "2026-07-16T00:00:00.000Z",
      updatedAt: "2026-07-16T00:00:00.000Z",
      revision: 0,
      appliedOperations: {},
    },
    surface: "web/app",
    contract: {
      primarySubject: "hero field",
      compositionIntent: "hero remains dominant",
      referenceRole: "none",
      handoffTarget: "self-contained-html",
    },
    tokens: { manifest: "tokens.json" },
    frames: [{ id: "stage.main", type: "stage", aspectRatio: "responsive" }],
    nodes: [
      {
        id: "hero.title",
        type: "text",
        frame: "stage.main",
        role: "hero-title",
        dom: { selector: "[data-cxd-node='hero.title']" },
      },
    ],
    references: [],
    verification: { status: "not-run", report: "verification/report.json" },
    workspace: {
      selectedDirectionId: direction.id,
      directions: [direction],
      comments: [],
      snapshots: [],
      generation: { status: "idle" },
    },
  };
}

afterEach(async () => {
  await Promise.all(temporaryRoots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

describe("renderWebDirection", () => {
  it("injects deterministic scoped overrides, local base, favicon, and bridge", async () => {
    const source = await readFile(path.join(fixture, "index.html"), "utf8");
    const direction = makeDirection();
    const first = renderWebDirection(makeWebDesign(direction), direction, source);
    const second = renderWebDirection(makeWebDesign(direction), direction, source);

    expect(first).toBe(second);
    expect(first).toContain('<base href="./source/">');
    expect(first).toContain('data-cxd-runtime="web-app"');
    expect(first).toContain('rel="icon" href="data:image/svg+xml');
    expect(first).toContain('[data-cxd-node="hero.title"]');
    expect(first).toContain("font-size:82px");
    expect(first).toContain("line-height:0.88");
    expect(first).toContain("letter-spacing:-3px");
    expect(first).toContain("color:#f05b36");
    expect(first).toContain("transform:translate3d(24px,-8px,0)");
    expect(first).toContain("--cxd-motion-delay:640ms");
    expect(first).toContain("cxd:select-target");
    expect(first).not.toContain("transition: all");
  });

  it("places saved overrides after authored styles so reloads preserve visual changes", () => {
    const direction = makeDirection();
    const source = `<!doctype html><html><head><style>[data-cxd-node="hero.title"]{font-size:24px}</style></head><body><h1 data-cxd-node="hero.title">x</h1></body></html>`;
    const rendered = renderWebDirection(makeWebDesign(direction), direction, source);

    expect(rendered.indexOf('<style data-cxd-runtime="web-app">'))
      .toBeGreaterThan(rendered.indexOf("</style>"));
  });

  it.each([
    '<html><head><script src="https://evil.example/x.js"></script></head><body><h1 data-cxd-node="hero.title">x</h1></body></html>',
    '<html><head><link rel="stylesheet" href="//evil.example/x.css"></head><body><h1 data-cxd-node="hero.title">x</h1></body></html>',
    '<html><head><link rel="stylesheet" href="../../outside.css"></head><body><h1 data-cxd-node="hero.title">x</h1></body></html>',
    '<html><head></head><body><img data-cxd-node="hero.title" src="https://evil.example/x.png"></body></html>',
    '<html><head><base href="https://evil.example/"></head><body><h1 data-cxd-node="hero.title">x</h1></body></html>',
    '<html><head></head><body><h1 data-cxd-runtime="web-app" data-cxd-node="hero.title">x</h1></body></html>',
    '<html><head></head><body><img data-cxd-node="hero.title" srcset="local.png 1x, https://evil.example/remote.png 2x"></body></html>',
    '<html><head><style>.hero{background:url(https://evil.example/inline.png)}</style></head><body><h1 data-cxd-node="hero.title">x</h1></body></html>',
    '<html><head></head><body><h1 data-cxd-node="hero.title" style="background:u\\72l(https://evil.example/attr.png)">x</h1></body></html>',
    '<html><head></head><body><svg data-cxd-node="hero.title"><image href="https://evil.example/vector.png"></image></svg></body></html>',
    '<html><head></head><body><svg data-cxd-node="hero.title"><use xlink:href="//evil.example/sprite.svg#icon"></use></svg></body></html>',
    '<html><head></head><body><object data-cxd-node="hero.title" data="https://evil.example/object.svg"></object></body></html>',
    '<html><head></head><body><embed data-cxd-node="hero.title" src="https://evil.example/embed.svg"></body></html>',
    '<html><head></head><body><video data-cxd-node="hero.title"><track src="https://evil.example/captions.vtt"></video></body></html>',
    '<html><head></head><body><input type="image" data-cxd-node="hero.title" src="https://evil.example/button.png"></body></html>',
    '<html><head><link rel="preload" imagesrcset="local.png 1x, https://evil.example/preload.png 2x"></head><body><h1 data-cxd-node="hero.title">x</h1></body></html>',
    '<html><head></head><body><svg data-cxd-node="hero.title"><feImage xlink:href="https://evil.example/filter.png"></feImage></svg></body></html>',
    '<html><head></head><body><a data-cxd-node="hero.title" href="https://evil.example/navigation">x</a></body></html>',
  ])("rejects an unsafe source %#", (source) => {
    expect(() => renderWebDirection(makeWebDesign(), makeDirection(), source))
      .toThrowError(/unsafe|remote|runtime|base|escape/i);
  });

  it("preserves local relative, fragment, and image-data resource policy", () => {
    const source = `<html><head><style>.hero{background:url(data:image/png;base64,AA==)}</style></head><body>
      <svg><use href="#local-symbol"></use></svg>
      <img src="images/local.png" srcset="images/local.png 1x, ./images/local@2x.png 2x">
      <h1 data-cxd-node="hero.title" style="background-image:url('./images/local.png')">x</h1>
    </body></html>`;
    expect(() => renderWebDirection(makeWebDesign(), makeDirection(), source)).not.toThrow();
  });

  it("preserves empty HTML resource attributes that cannot name an external target", () => {
    const source = `<html><head><link rel="icon" href=""></head><body>
      <h1 data-cxd-node="hero.title">x</h1>
    </body></html>`;
    expect(() => renderWebDirection(makeWebDesign(), makeDirection(), source)).not.toThrow();
  });

  it("rejects duplicate node ids and adjustments for a missing node", () => {
    const duplicate = '<html><head></head><body><p data-cxd-node="hero.title"></p><p data-cxd-node="hero.title"></p></body></html>';
    expect(() => renderWebDirection(makeWebDesign(), makeDirection(), duplicate)).toThrowError(/duplicate/i);

    const direction = makeDirection({
      adjustments: { "hero.missing": [{ property: "fontSize", value: 82 }] },
    });
    const source = '<html><head></head><body><h1 data-cxd-node="hero.title">x</h1></body></html>';
    expect(() => renderWebDirection(makeWebDesign(direction), direction, source)).toThrowError(/missing/i);
  });
});

describe("renderProject web/app dispatch", () => {
  it("renders every direction and binds selected artifact hashes without a revision change", async () => {
    const sourceDir = await mkdtemp(path.join(os.tmpdir(), "codex-design-render-web-"));
    temporaryRoots.push(sourceDir);
    await cp(fixture, sourceDir, { recursive: true });
    const paths = await initializeWebWorkspace({
      sourceDir,
      project: "web-demo",
      request: "Render the selected direction",
      directions: [{ id: "direction-a", name: "Signal Chamber", sourceDir }],
    });

    const result = await renderProject(paths.root);
    const design = validateDesign(await readJson(paths.design));
    const report = validateVerificationReport(await readJson(paths.report));
    const direction = design.surface === "web/app" ? design.workspace.directions[0] : undefined;
    const canvas = await readFile(getDirectionPaths(paths.root, "direction-a").canvas, "utf8");

    expect(result).toMatchObject({ revision: 0, artifact: getDirectionPaths(paths.root, "direction-a").canvas });
    expect(result.artifactHash).toMatch(/^[a-f0-9]{64}$/);
    expect(direction?.artifactHash).toBe(result.artifactHash);
    expect(report).toMatchObject({ surface: "web/app", artifactHash: result.artifactHash, status: "not-run" });
    expect(canvas).toContain('data-cxd-runtime="web-app"');
  });

  it("rejects a remote CSS resource before creating a derived canvas", async () => {
    const sourceDir = await mkdtemp(path.join(os.tmpdir(), "codex-design-render-unsafe-css-"));
    temporaryRoots.push(sourceDir);
    await cp(fixture, sourceDir, { recursive: true });
    const paths = await initializeWebWorkspace({
      sourceDir,
      project: "web-demo",
      request: "Reject remote CSS",
      directions: [{ id: "direction-a", name: "Signal Chamber", sourceDir }],
    });
    await writeFile(
      path.join(getDirectionPaths(paths.root, "direction-a").sourceRoot, "styles.css"),
      "body{background:url(https://evil.example/x.png)}",
      "utf8",
    );

    await expect(materializeWebProject(paths.root)).rejects.toMatchObject({ code: "unsafe_source" });
    await expect(readFile(getDirectionPaths(paths.root, "direction-a").canvas, "utf8"))
      .rejects.toMatchObject({ code: "ENOENT" });
  });

  it("rejects a remote reference in a secondary source document before materialization", async () => {
    const sourceDir = await mkdtemp(path.join(os.tmpdir(), "codex-design-render-secondary-html-"));
    temporaryRoots.push(sourceDir);
    await cp(fixture, sourceDir, { recursive: true });
    const paths = await initializeWebWorkspace({
      sourceDir,
      project: "web-secondary-html",
      request: "Reject remote references in every source document",
      directions: [{ id: "direction-a", name: "Signal Chamber", sourceDir }],
    });
    await writeFile(
      path.join(getDirectionPaths(paths.root, "direction-a").sourceRoot, "detail.htm"),
      '<html><head></head><body><img src="https://evil.example/secondary.png"></body></html>',
      "utf8",
    );

    await expect(materializeWebProject(paths.root)).rejects.toMatchObject({ code: "unsafe_source" });
    await expect(readFile(getDirectionPaths(paths.root, "direction-a").canvas, "utf8"))
      .rejects.toMatchObject({ code: "ENOENT" });
  });
});

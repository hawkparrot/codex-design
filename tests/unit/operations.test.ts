import {
  cp,
  lstat,
  mkdtemp,
  readdir,
  readFile,
  realpath,
  rename,
  rm,
  unlink,
  writeFile,
} from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import { canonicalHash, readJson, writeJsonAtomic } from "../../src/fs.js";
import * as fs from "../../src/fs.js";
import { commitProjectTree, initializeProject } from "../../src/project.js";
import { applyOperation } from "../../src/operations.js";
import * as project from "../../src/project.js";
import { getProjectPaths } from "../../src/project.js";
import { renderHtml } from "../../src/renderer.js";
import { validateDesign, validateVerificationReport } from "../../src/schema.js";
import { makeOperation } from "../helpers/factories.js";

const fixture = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../fixtures/animation-demo-source",
);

interface ReadyProject {
  sourceDir: string;
  projectDir: string;
}

const projects: ReadyProject[] = [];

async function initializeDemoProject(): Promise<ReadyProject> {
  const sourceDir = await mkdtemp(
    path.join(os.tmpdir(), "codex-design-operation-source-"),
  );
  await cp(fixture, sourceDir, { recursive: true });
  const paths = await initializeProject({
    sourceDir,
    project: "demo",
    request: "四段式动画 demo，主体是一张持续展开的学习报告",
    surface: "animation-demo",
    now: () => new Date("2026-07-15T00:00:00.000Z"),
  });
  const project: ReadyProject = { sourceDir, projectDir: paths.root };
  projects.push(project);
  return project;
}

afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all(
    projects.splice(0).map(({ sourceDir }) => rm(sourceDir, { recursive: true, force: true })),
  );
});

async function treeHash(projectDir: string): Promise<string> {
  const paths = getProjectPaths(projectDir);
  return canonicalHash({
    design: await readFile(paths.design, "utf8"),
    tokens: await readFile(paths.tokens, "utf8"),
    report: await readFile(paths.report, "utf8"),
  });
}

async function regularTreeHash(root: string, relative = ""): Promise<string> {
  const directory = relative ? path.join(root, relative) : root;
  const entries: Array<{ path: string; type: string; hash?: string }> = [];
  for (const name of (await readdir(directory)).sort()) {
    const childRelative = relative ? path.join(relative, name) : name;
    const child = path.join(root, childRelative);
    const stats = await lstat(child);
    if (stats.isDirectory()) {
      entries.push({ path: childRelative, type: "directory" });
      entries.push({
        path: `${childRelative}/.tree`,
        type: "tree",
        hash: await regularTreeHash(root, childRelative),
      });
    } else if (stats.isFile()) {
      entries.push({
        path: childRelative,
        type: "file",
        hash: canonicalHash(await readFile(child)),
      });
    } else {
      entries.push({ path: childRelative, type: "unsupported" });
    }
  }
  return canonicalHash(entries);
}

async function publicationSnapshot(projectDir: string): Promise<{
  target: string;
  objectTreeHash: string;
  objects: string[];
}> {
  const publication = await project.resolveProjectPublication(projectDir);
  return {
    target: publication.target,
    objectTreeHash: await regularTreeHash(publication.objectDir),
    objects: (await readdir(publication.controlDir))
      .filter((entry) => entry.endsWith(".object"))
      .sort(),
  };
}

describe("applyOperation", () => {
  it("changes only the target text, increments revision, and writes a reversible diff", async () => {
    const { projectDir } = await initializeDemoProject();
    const paths = getProjectPaths(projectDir);
    const before = validateDesign(await readJson(paths.design));
    const result = await applyOperation(projectDir, makeOperation());
    const after = validateDesign(await readJson(paths.design));
    const html = await readFile(paths.canvas, "utf8");
    const report = validateVerificationReport(await readJson(paths.report));

    expect(result).toMatchObject({ applied: true, idempotent: false, revision: 1 });
    expect(after.nodes.find((node) => node.id === "hero.title")?.text).toBe(
      "Understand every learner before class ends",
    );
    expect(after.nodes.find((node) => node.id === "report.sheet")).toEqual(
      before.nodes.find((node) => node.id === "report.sheet"),
    );
    expect(html).toContain("Understand every learner before class ends");
    expect(JSON.parse(await readFile(result.diffPath, "utf8"))).toMatchObject({
      fromRevision: 0,
      toRevision: 1,
    });
    expect(report).toMatchObject({
      projectRevision: 1,
      status: "not-run",
      artifactHash: result.artifactHash,
    });
  });

  it("returns the first result for an identical operation retry even after a later revision", async () => {
    const { projectDir } = await initializeDemoProject();
    const operation = makeOperation();
    const first = await applyOperation(projectDir, operation);
    const legacyDiff = await readJson(first.diffPath) as Record<string, unknown>;
    expect(legacyDiff.evidence).toBeUndefined();
    const secondOperation = makeOperation({
      id: "op_002",
      value: "A later headline",
      baseRevision: 1,
    });
    await applyOperation(projectDir, secondOperation);
    const retry = await applyOperation(projectDir, operation);

    expect(retry).toMatchObject({
      applied: false,
      idempotent: true,
      revision: first.revision,
      diffPath: first.diffPath,
      artifactHash: first.artifactHash,
    });
    expect(retry.artifactHash).toBe(first.artifactHash);
    expect(retry.diffPath).toBe(first.diffPath);
  });

  it("rejects a same-id operation with a different payload", async () => {
    const { projectDir } = await initializeDemoProject();
    await applyOperation(projectDir, makeOperation());
    await expect(
      applyOperation(
        projectDir,
        makeOperation({ value: "A conflicting title", baseRevision: 1 }),
      ),
    ).rejects.toEqual(expect.objectContaining({ code: "op_id_conflict" }));
  });

  it("rejects a stale baseRevision without changing any project file", async () => {
    const { projectDir } = await initializeDemoProject();
    await applyOperation(projectDir, makeOperation());
    const beforeHash = await treeHash(projectDir);

    await expect(
      applyOperation(
        projectDir,
        makeOperation({ id: "op_002", baseRevision: 0 }),
      ),
    ).rejects.toEqual(expect.objectContaining({ code: "revision_conflict" }));

    expect(await treeHash(projectDir)).toBe(beforeHash);
  });

  it.each([
    [
      makeOperation({
        id: "op_class",
        op: "setClass",
        target: "report.sheet",
        value: "report-sheet report-sheet--compact",
      }),
      "className",
      "report-sheet report-sheet--compact",
    ],
    [
      makeOperation({
        id: "op_token",
        op: "setStyleToken",
        target: "hero.title",
        path: "color",
        value: "color.accent",
      }),
      "bindings.color",
      "color.accent",
    ],
    [
      makeOperation({
        id: "op_timing",
        op: "setTiming",
        target: "beat.evidence",
        path: "durationMs",
        value: 5200,
      }),
      "durationMs",
      5200,
    ],
  ] as const)("applies %s", async (operation, field, expected) => {
    const { projectDir } = await initializeDemoProject();
    await applyOperation(projectDir, operation);
    const design = validateDesign(await readJson(getProjectPaths(projectDir).design));
    const target =
      operation.op === "setTiming"
        ? design.animation?.beats.find((beat) => beat.id === operation.target)
        : design.nodes.find((node) => node.id === operation.target);
    const actual =
      field === "bindings.color"
        ? (target as { bindings?: Record<string, string> }).bindings?.color
        : (target as Record<string, unknown> | undefined)?.[field];
    expect(actual).toBe(expected);
  });

  it("rejects an unknown style token", async () => {
    const { projectDir } = await initializeDemoProject();
    await expect(
      applyOperation(
        projectDir,
        makeOperation({ op: "setStyleToken", path: "color", value: "color.missing" }),
      ),
    ).rejects.toEqual(expect.objectContaining({ code: "unknown_token" }));
  });

  it("rejects a patch when a recommitted local asset is missing without changing publication state", async () => {
    const { projectDir } = await initializeDemoProject();
    const paths = getProjectPaths(projectDir);
    const tokens = await readJson(paths.tokens) as { assets: Array<{ outputPath: string }> };
    const image = tokens.assets[0];
    expect(image).toBeDefined();
    await unlink(path.join(paths.root, ...image!.outputPath.split("/")));
    await commitProjectTree(projectDir);
    const before = await publicationSnapshot(projectDir);

    await expect(applyOperation(projectDir, makeOperation())).rejects.toEqual(
      expect.objectContaining({ code: "schema_invalid" }),
    );

    expect(await publicationSnapshot(projectDir)).toEqual(before);
    await expect(project.assertProjectReady(projectDir)).resolves.toBeDefined();
  });

  it("rejects an unknown target", async () => {
    const { projectDir } = await initializeDemoProject();
    await expect(
      applyOperation(
        projectDir,
        makeOperation({ target: "hero.missing" }),
      ),
    ).rejects.toEqual(expect.objectContaining({ code: "unknown_target" }));
  });

  it("rejects a prototype-derived token", async () => {
    const { projectDir } = await initializeDemoProject();
    await expect(
      applyOperation(
        projectDir,
        makeOperation({ op: "setStyleToken", path: "color", value: "toString" }),
      ),
    ).rejects.toEqual(expect.objectContaining({ code: "unknown_token" }));
  });

  it("rejects an invalid class string", async () => {
    const { projectDir } = await initializeDemoProject();
    await expect(
      applyOperation(
        projectDir,
        makeOperation({
          id: "op_class",
          op: "setClass",
          target: "report.sheet",
          value: "report-sheet--compact !invalid",
        }),
      ),
    ).rejects.toEqual(expect.objectContaining({ code: "schema_invalid" }));
  });

  it.each([
    ["an overlong class string", `report-sheet ${"a".repeat(256)}`],
    ["too many class tokens", Array.from({ length: 17 }, (_, index) => `c${index}`).join(" ")],
  ])("rejects %s", async (_label, value) => {
    const { projectDir } = await initializeDemoProject();
    await expect(
      applyOperation(
        projectDir,
        makeOperation({ id: "op_class", op: "setClass", target: "report.sheet", value }),
      ),
    ).rejects.toEqual(expect.objectContaining({ code: "schema_invalid" }));
  });

  it("maps a class operation on the eyebrow into the artifact", async () => {
    const { projectDir } = await initializeDemoProject();
    const result = await applyOperation(
      projectDir,
      makeOperation({
        id: "op_class",
        op: "setClass",
        target: "hero.eyebrow",
        value: "changed-class",
      }),
    );
    const html = await readFile(getProjectPaths(projectDir).canvas, "utf8");

    expect(result.applied).toBe(true);
    expect(html).toContain('class="changed-class"');
    expect(html).toContain('data-cxd-node="hero.eyebrow"');
  });

  it("rejects a forbidden style property", async () => {
    const { projectDir } = await initializeDemoProject();
    await expect(
      applyOperation(
        projectDir,
        makeOperation({
          id: "op_token",
          op: "setStyleToken",
          path: "width",
          value: "color.accent",
        }),
      ),
    ).rejects.toEqual(expect.objectContaining({ code: "schema_invalid" }));
  });

  it("rejects a style operation on a schema-valid node that is only a hidden hook", async () => {
    const { projectDir } = await initializeDemoProject();
    const paths = getProjectPaths(projectDir);
    const design = validateDesign(await readJson(paths.design));
    design.nodes.push({
      id: "extra.note",
      type: "text",
      frame: "stage.main",
      text: "Hidden extension",
      role: "supporting-note",
      dom: { selector: "[data-cxd-node='extra.note']" },
    });
    await writeJsonAtomic(paths.design, design);
    await commitProjectTree(projectDir);

    await expect(
      applyOperation(
        projectDir,
        makeOperation({
          id: "op_hidden_style",
          op: "setStyleToken",
          target: "extra.note",
          path: "color",
          value: "color.accent",
        }),
      ),
    ).rejects.toEqual(expect.objectContaining({ code: "schema_invalid" }));
  });

  it("rejects setText on a non-text node", async () => {
    const { projectDir } = await initializeDemoProject();
    await expect(
      applyOperation(
        projectDir,
        makeOperation({ target: "report.sheet" }),
      ),
    ).rejects.toEqual(expect.objectContaining({ code: "schema_invalid" }));
  });

  it("rejects a non-monotonic timing change", async () => {
    const { projectDir } = await initializeDemoProject();
    await expect(
      applyOperation(
        projectDir,
        makeOperation({
          id: "op_timing",
          op: "setTiming",
          target: "beat.fold",
          path: "timeMs",
          value: 1000,
        }),
      ),
    ).rejects.toEqual(expect.objectContaining({ code: "schema_invalid" }));
  });

  it("rejects a timing change that exceeds total duration", async () => {
    const { projectDir } = await initializeDemoProject();
    await expect(
      applyOperation(
        projectDir,
        makeOperation({
          id: "op_timing",
          op: "setTiming",
          target: "beat.final",
          path: "durationMs",
          value: 5000,
        }),
      ),
    ).rejects.toEqual(expect.objectContaining({ code: "schema_invalid" }));
  });

  it("stores a portable relative diff path and rejects a recommitted truncated diff", async () => {
    const { projectDir } = await initializeDemoProject();
    const operation = makeOperation();
    const result = await applyOperation(projectDir, operation);
    const design = validateDesign(await readJson(getProjectPaths(projectDir).design));
    const record = design.meta.appliedOperations[operation.id];
    expect(record).toBeDefined();
    expect(record!.diffPath).toMatch(/^operations\/[A-Za-z0-9._-]+\.json$/);
    await writeFile(result.diffPath, JSON.stringify({ payloadHash: record!.payloadHash }), "utf8");
    await commitProjectTree(projectDir);

    await expect(applyOperation(projectDir, operation)).rejects.toEqual(
      expect.objectContaining({ code: "schema_invalid" }),
    );
  });

  it.each(["operation", "fromRevision", "toRevision", "artifactHash", "snapshots"] as const)(
    "rejects a recommitted immutable diff with mismatched %s evidence",
    async (field) => {
      const { projectDir } = await initializeDemoProject();
      const operation = makeOperation();
      const result = await applyOperation(projectDir, operation);
      const diff = JSON.parse(await readFile(result.diffPath, "utf8")) as Record<string, unknown>;
      if (field === "operation") {
        diff.operation = { ...operation, value: "tampered operation" };
      } else if (field === "artifactHash") {
        diff.artifactHash = "f".repeat(64);
      } else if (field === "fromRevision") {
        diff.fromRevision = 99;
      } else if (field === "snapshots") {
        diff.before = null;
        diff.after = null;
      } else {
        diff.toRevision = 99;
      }
      await writeFile(result.diffPath, JSON.stringify(diff), "utf8");
      await commitProjectTree(projectDir);

      await expect(applyOperation(projectDir, operation)).rejects.toEqual(
        expect.objectContaining({ code: "schema_invalid" }),
      );
    },
  );

  it("keeps old operation evidence usable after the complete project is moved", async () => {
    const project = await initializeDemoProject();
    const operation = makeOperation();
    const first = await applyOperation(project.projectDir, operation);
    const movedSource = `${project.sourceDir}-moved`;
    await rename(project.sourceDir, movedSource);
    projects.push({
      sourceDir: movedSource,
      projectDir: path.join(movedSource, ".codex-design", "demo"),
    });

    const movedProject = path.join(movedSource, ".codex-design", "demo");
    const retry = await applyOperation(movedProject, operation);

    expect(retry).toMatchObject({
      applied: false,
      idempotent: true,
      revision: first.revision,
      artifactHash: first.artifactHash,
    });
    expect(await realpath(retry.diffPath)).toBe(
      await realpath(path.join(movedProject, "operations", path.basename(retry.diffPath))),
    );
  });

  it("returns one success and one conflict for two concurrent operations from the same base", async () => {
    const { projectDir } = await initializeDemoProject();
    const first = makeOperation({ id: "op_a" });
    const second = makeOperation({ id: "op_b", value: "Second headline" });

    const [a, b] = await Promise.allSettled([
      applyOperation(projectDir, first),
      applyOperation(projectDir, second),
    ]);

    const fulfilled = [a, b].filter((outcome) => outcome.status === "fulfilled");
    const rejected = [a, b].filter((outcome) => outcome.status === "rejected");
    expect(fulfilled).toHaveLength(1);
    expect(rejected).toHaveLength(1);
    expect(rejected[0]).toMatchObject({
      reason: expect.objectContaining({ code: "revision_conflict" }),
    });
  });

  it.each(["diff", "canvas", "report", "design"] as const)(
    "leaves the publication byte-identical when the %s write fails",
    async (boundary) => {
      const { projectDir } = await initializeDemoProject();
      const before = await publicationSnapshot(projectDir);
      if (boundary === "canvas") {
        const original = fs.writeTextAtomic;
        vi.spyOn(fs, "writeTextAtomic").mockImplementation(async (pathname, value) => {
          if (pathname.endsWith("canvas.html")) {
            throw new Error("controlled canvas write failure");
          }
          await original(pathname, value);
        });
      } else {
        const original = fs.writeJsonAtomic;
        vi.spyOn(fs, "writeJsonAtomic").mockImplementation(async (pathname, value) => {
          const matches = boundary === "diff"
            ? pathname.includes(`${path.sep}operations${path.sep}r`)
            : boundary === "report"
              ? pathname.endsWith(path.join("verification", "report.json"))
              : pathname.endsWith("design.cxd.json");
          if (matches) throw new Error(`controlled ${boundary} write failure`);
          await original(pathname, value);
        });
      }

      await expect(applyOperation(projectDir, makeOperation())).rejects.toThrow(
        `controlled ${boundary} write failure`,
      );

      expect(await publicationSnapshot(projectDir)).toEqual(before);
      await expect(project.assertProjectReady(projectDir)).resolves.toBeDefined();
    },
  );

  it("leaves the publication byte-identical when design-gate invalidation fails", async () => {
    const { projectDir } = await initializeDemoProject();
    const before = await publicationSnapshot(projectDir);
    vi.spyOn(fs, "removeFileIfPresent").mockRejectedValueOnce(
      new Error("controlled design-gate invalidation failure"),
    );

    await expect(applyOperation(projectDir, makeOperation())).rejects.toThrow(
      "controlled design-gate invalidation failure",
    );

    expect(await publicationSnapshot(projectDir)).toEqual(before);
    await expect(project.assertProjectReady(projectDir)).resolves.toBeDefined();
  });

  it("removes the clone and leaves the original ready when manifest finalization fails", async () => {
    const { projectDir } = await initializeDemoProject();
    const before = await publicationSnapshot(projectDir);
    vi.spyOn(project, "writePublicationManifest").mockRejectedValueOnce(
      new Error("controlled finalize failure"),
    );

    await expect(applyOperation(projectDir, makeOperation())).rejects.toThrow(
      "controlled finalize failure",
    );

    expect(await publicationSnapshot(projectDir)).toEqual(before);
    await expect(project.assertProjectReady(projectDir)).resolves.toBeDefined();
  });

  it("removes the clone and leaves the original ready when pointer publication fails", async () => {
    const { projectDir } = await initializeDemoProject();
    const before = await publicationSnapshot(projectDir);
    vi.spyOn(project, "compareAndSwapPublicationPointer").mockRejectedValueOnce(
      new Error("controlled publish failure"),
    );

    await expect(applyOperation(projectDir, makeOperation())).rejects.toThrow(
      "controlled publish failure",
    );

    expect(await publicationSnapshot(projectDir)).toEqual(before);
    await expect(project.assertProjectReady(projectDir)).resolves.toBeDefined();
  });
});

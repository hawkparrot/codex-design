import {
  cp,
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  readlink,
  readdir,
  realpath,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import { readJson } from "../../src/fs.js";
import { sha256 } from "../../src/fs.js";
import {
  assertProjectReady,
  commitProjectTree,
  writePublicationManifest,
} from "../../src/project.js";
import { renderProject } from "../../src/renderer.js";
import { validateDesign, validateVerificationReport } from "../../src/schema.js";
import { applyWorkspaceOperation } from "../../src/workspace-operations.js";
import { validateWorkspaceOperation } from "../../src/workspace-schema.js";
import {
  addWebDirection,
  addWebDirectionInternal,
  getDirectionPaths,
  initializeWebWorkspace,
  reviseWebDirection,
} from "../../src/workspace.js";
import { materializeWebProject } from "../../src/web-renderer.js";

const copyMutation = vi.hoisted<{
  sourcePath: string;
  replacement: string;
  used: boolean;
  mutate?: () => Promise<void>;
}>(() => ({ sourcePath: "", replacement: "", used: false }));
const casMutation = vi.hoisted<{
  projectPath: string;
  used: boolean;
  error?: Error;
}>(() => ({ projectPath: "", used: false }));
const rootSwap = vi.hoisted<{
  requestedPath: string;
  replacementPath: string;
  used: boolean;
}>(() => ({ requestedPath: "", replacementPath: "", used: false }));

vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  return {
    ...actual,
    copyFile: async (source: string, destination: string) => {
      if (!copyMutation.used && copyMutation.sourcePath === source) {
        copyMutation.used = true;
        if (copyMutation.mutate) await copyMutation.mutate();
        else await actual.writeFile(source, copyMutation.replacement, "utf8");
      }
      return actual.copyFile(source, destination);
    },
    rename: async (source: string, destination: string) => {
      if (!casMutation.used && casMutation.error && destination === casMutation.projectPath) {
        casMutation.used = true;
        throw casMutation.error;
      }
      return actual.rename(source, destination);
    },
    realpath: async (pathname: string) => {
      if (!rootSwap.used && rootSwap.requestedPath === pathname) {
        rootSwap.used = true;
        await actual.rm(pathname, { recursive: true, force: true });
        await actual.symlink(rootSwap.replacementPath, pathname, "dir");
      }
      return actual.realpath(pathname);
    },
  };
});

const fixture = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../fixtures/web-app-source",
);
const legacyFixture = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../fixtures/legacy-v2-publication/object",
);

const temporaryRoots: string[] = [];

async function copyFixture(): Promise<string> {
  const root = await mkdtemp(path.join(os.tmpdir(), "codex-design-web-source-"));
  temporaryRoots.push(root);
  await cp(fixture, root, { recursive: true });
  return root;
}

async function materializeLegacyPublication(): Promise<string> {
  const controlDir = await mkdtemp(path.join(os.tmpdir(), "codex-design-legacy-v2-"));
  temporaryRoots.push(controlDir);
  const publicationId = "6ad4ca22-449c-4b88-a883-f71ef1624e64";
  const objectName = `.legacy-v2.${publicationId}.object`;
  const objectDir = path.join(controlDir, objectName);
  await cp(legacyFixture, objectDir, { recursive: true });
  await Promise.all([
    "assets",
    "comments",
    "handoff",
    "operations",
    "verification/screenshots",
  ].map((relative) => mkdir(path.join(objectDir, ...relative.split("/")), { recursive: true })));
  await writePublicationManifest(objectDir, "legacy-v2", publicationId);
  const projectDir = path.join(controlDir, "legacy-v2");
  await symlink(objectName, projectDir, "dir");
  return projectDir;
}

async function publicationHashes(projectDir: string): Promise<{
  target: string;
  files: Record<string, string>;
}> {
  const objectDir = await realpath(projectDir);
  const files: Record<string, string> = {};
  async function visit(directory: string, prefix = ""): Promise<void> {
    for (const name of (await readdir(directory)).sort()) {
      const absolute = path.join(directory, name);
      const relative = prefix ? `${prefix}/${name}` : name;
      const stats = await lstat(absolute);
      if (stats.isDirectory()) await visit(absolute, relative);
      else if (stats.isFile()) files[relative] = sha256(await readFile(absolute));
    }
  }
  await visit(objectDir);
  return { target: await readlink(projectDir), files };
}

async function publicationEnvelope(projectDir: string): Promise<{
  current: Awaited<ReturnType<typeof publicationHashes>>;
  objects: string[];
  temporaryLinks: string[];
}> {
  const controlDir = path.dirname(projectDir);
  const project = path.basename(projectDir);
  const entries = (await readdir(controlDir)).sort();
  return {
    current: await publicationHashes(projectDir),
    objects: entries.filter((name) => name.startsWith(`.${project}.`) && name.endsWith(".object")),
    temporaryLinks: entries.filter((name) => name.startsWith(`.${project}.`) && name.endsWith(".tmp")),
  };
}

afterEach(async () => {
  copyMutation.sourcePath = "";
  copyMutation.replacement = "";
  copyMutation.used = false;
  copyMutation.mutate = undefined;
  casMutation.projectPath = "";
  casMutation.used = false;
  casMutation.error = undefined;
  rootSwap.requestedPath = "";
  rootSwap.replacementPath = "";
  rootSwap.used = false;
  await Promise.all(temporaryRoots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

describe("initializeWebWorkspace", () => {
  it("opens a complete legacy V2 publication without rewriting immutable history", async () => {
    const projectDir = await materializeLegacyPublication();
    const before = await publicationEnvelope(projectDir);
    const paths = await assertProjectReady(projectDir);
    const design = validateDesign(await readJson(paths.design));
    if (design.surface !== "web/app") throw new Error("expected web/app fixture");

    expect(design.workspace.comments.find(({ id }) => id === "comment-open"))
      .toMatchObject({ status: "pending" });
    expect(design.workspace.comments.find(({ id }) => id === "comment-resolved"))
      .toMatchObject({
        status: "resolved",
        resolvedRevision: 5,
        resolution: "Migrated legacy resolution; exact resolving revision unavailable.",
      });
    expect(design.workspace).toMatchObject({
      workspaceVersion: 2,
      generation: { status: "idle" },
    });
    expect(design.workspace).not.toHaveProperty("approvedDirectionId");
    expect(design.workspace.directions[0]).toMatchObject({
      status: "selected",
      sourcePath: "directions/direction-a/source/index.html",
      artifactPath: "directions/direction-a/canvas.html",
      adjustments: { "hero.title": [{ property: "fontSize", value: 88 }] },
    });
    expect(design.workspace.snapshots).toHaveLength(2);
    expect(await publicationEnvelope(projectDir)).toEqual(before);
  });

  it("publishes a ready web/app project with an isolated selected direction", async () => {
    const sourceDir = await copyFixture();
    const paths = await initializeWebWorkspace({
      sourceDir,
      project: "fixture-web",
      request: "Redesign NEON VOID without changing its content contract",
      directions: [{ id: "direction-a", name: "Signal Chamber", sourceDir }],
      now: () => new Date("2026-07-16T00:00:00.000Z"),
    });

    const design = validateDesign(await readJson(paths.design));
    const report = validateVerificationReport(await readJson(paths.report));
    const direction = design.surface === "web/app" ? design.workspace.directions[0] : undefined;
    const directionPaths = getDirectionPaths(paths.root, "direction-a");

    expect((await lstat(paths.root)).isSymbolicLink()).toBe(true);
    expect(design.surface).toBe("web/app");
    expect(design.workspace?.selectedDirectionId).toBe("direction-a");
    expect(design.workspace?.workspaceVersion).toBe(2);
    expect(direction).toMatchObject({
      id: "direction-a",
      status: "selected",
      revision: 0,
      sourcePath: "directions/direction-a/source/index.html",
      artifactPath: "directions/direction-a/canvas.html",
    });
    expect(direction?.sourceHash).toMatch(/^[a-f0-9]{64}$/);
    expect(direction?.artifactHash).toBe("0".repeat(64));
    expect(report).toMatchObject({ surface: "web/app", status: "not-run", projectRevision: 0 });
    expect(await readFile(directionPaths.sourceIndex, "utf8")).toContain('data-cxd-node="hero.title"');
    expect(await readFile(path.join(directionPaths.sourceRoot, "styles.css"), "utf8")).toContain("--color-accent");
    await expect(assertProjectReady(paths.root)).resolves.toEqual(paths);

    for (const directory of [paths.directions, paths.comments, paths.snapshots, paths.handoff]) {
      expect((await lstat(directory)).isDirectory()).toBe(true);
    }
  });

  it("copies up to three directions without sharing their source trees", async () => {
    const sourceDir = await copyFixture();
    const second = await copyFixture();
    await writeFile(path.join(second, "index.html"), (await readFile(path.join(second, "index.html"), "utf8"))
      .replace("LIGHT HAS MASS.", "THE FIELD ANSWERS."), "utf8");

    const paths = await initializeWebWorkspace({
      sourceDir,
      project: "fixture-web",
      request: "Compare two directions",
      directions: [
        { id: "direction-a", name: "Signal Chamber", sourceDir },
        { id: "direction-b", name: "Cold Reactor", sourceDir: second },
      ],
    });
    const design = validateDesign(await readJson(paths.design));
    expect(design.workspace?.directions).toHaveLength(2);
    expect(await readFile(getDirectionPaths(paths.root, "direction-a").sourceIndex, "utf8"))
      .toContain("LIGHT HAS MASS.");
    expect(await readFile(getDirectionPaths(paths.root, "direction-b").sourceIndex, "utf8"))
      .toContain("THE FIELD ANSWERS.");
  });

  it("rejects duplicate ids and more than three directions before publication", async () => {
    const sourceDir = await copyFixture();
    const base = { id: "direction-a", name: "A", sourceDir };
    await expect(initializeWebWorkspace({
      sourceDir,
      project: "fixture-web",
      request: "duplicate",
      directions: [base, { ...base }],
    })).rejects.toMatchObject({ code: "schema_invalid" });

    await expect(initializeWebWorkspace({
      sourceDir,
      project: "fixture-web",
      request: "too many",
      directions: ["a", "b", "c", "d"].map((suffix) => ({
        id: `direction-${suffix}`,
        name: suffix,
        sourceDir,
      })),
    })).rejects.toMatchObject({ code: "schema_invalid" });

    expect(await readdir(path.join(sourceDir, ".codex-design")).catch(() => [])).toEqual([]);
  });

  it("rejects a symlink, remote script, missing index, and missing stable nodes", async () => {
    const sourceDir = await copyFixture();
    const symlinked = await copyFixture();
    await symlink(path.join(sourceDir, "styles.css"), path.join(symlinked, "linked.css"));
    await expect(initializeWebWorkspace({
      sourceDir,
      project: "symlinked",
      request: "unsafe",
      directions: [{ id: "direction-a", name: "A", sourceDir: symlinked }],
    })).rejects.toMatchObject({ code: "unsafe_source" });

    const remote = await copyFixture();
    await writeFile(path.join(remote, "index.html"), '<html><head><script src="https://evil.example/x.js"></script></head><body data-cxd-node="page"></body></html>', "utf8");
    await expect(initializeWebWorkspace({
      sourceDir,
      project: "remote",
      request: "unsafe",
      directions: [{ id: "direction-a", name: "A", sourceDir: remote }],
    })).rejects.toMatchObject({ code: "unsafe_source" });

    const secondaryRemote = await copyFixture();
    await writeFile(
      path.join(secondaryRemote, "detail.htm"),
      '<html><head></head><body><img src="https://evil.example/secondary.png"></body></html>',
      "utf8",
    );
    await expect(initializeWebWorkspace({
      sourceDir,
      project: "secondary-remote",
      request: "unsafe",
      directions: [{ id: "direction-a", name: "A", sourceDir: secondaryRemote }],
    })).rejects.toMatchObject({ code: "unsafe_source" });

    const missingIndex = await mkdtemp(path.join(os.tmpdir(), "codex-design-no-index-"));
    temporaryRoots.push(missingIndex);
    await expect(initializeWebWorkspace({
      sourceDir,
      project: "missing-index",
      request: "unsafe",
      directions: [{ id: "direction-a", name: "A", sourceDir: missingIndex }],
    })).rejects.toMatchObject({ code: "unsupported_source" });

    const missingNodes = await copyFixture();
    await writeFile(path.join(missingNodes, "index.html"), "<!doctype html><html><head></head><body>no nodes</body></html>", "utf8");
    await expect(initializeWebWorkspace({
      sourceDir,
      project: "missing-nodes",
      request: "unsafe",
      directions: [{ id: "direction-a", name: "A", sourceDir: missingNodes }],
    })).rejects.toMatchObject({ code: "unsupported_source" });
  });

  it("allows only one concurrent publication winner", async () => {
    const sourceDir = await copyFixture();
    const options = {
      sourceDir,
      project: "fixture-web",
      request: "concurrent",
      directions: [{ id: "direction-a", name: "A", sourceDir }],
    };
    const outcomes = await Promise.allSettled([
      initializeWebWorkspace(options),
      initializeWebWorkspace(options),
    ]);
    expect(outcomes.filter(({ status }) => status === "fulfilled")).toHaveLength(1);
    expect(outcomes.filter(({ status }) => status === "rejected")).toHaveLength(1);
  });

  it("rejects a direction source that changes between hashing and publication", async () => {
    const sourceDir = await copyFixture();
    copyMutation.sourcePath = await realpath(path.join(sourceDir, "index.html"));
    copyMutation.replacement = (await readFile(copyMutation.sourcePath, "utf8"))
      .replace("LIGHT HAS MASS.", "MUTATED DURING COPY");

    await expect(initializeWebWorkspace({
      sourceDir,
      project: "mutated-source",
      request: "must be stable",
      directions: [{ id: "direction-a", name: "A", sourceDir }],
    })).rejects.toMatchObject({ code: "unsafe_source" });
    expect(copyMutation.used).toBe(true);
  });
});

describe("addWebDirection", () => {
  async function initializeRendered(
    project: string,
    directions?: Array<{ id: string; name: string; sourceDir: string }>,
  ): Promise<{ sourceDir: string; projectDir: string }> {
    const sourceDir = await copyFixture();
    const paths = await initializeWebWorkspace({
      sourceDir,
      project,
      request: "Add isolated alternatives only on demand",
      directions: directions ?? [{ id: "direction-a", name: "Signal Chamber", sourceDir }],
    });
    await renderProject(paths.root);
    return { sourceDir, projectDir: paths.root };
  }

  async function directionBytes(projectDir: string, directionId: string) {
    const paths = getDirectionPaths(projectDir, directionId);
    return {
      source: sha256(await readFile(paths.sourceIndex)),
      canvas: sha256(await readFile(paths.canvas)),
    };
  }

  it("adds one draft direction without selecting it or changing existing direction bytes", async () => {
    const { projectDir } = await initializeRendered("append-direction");
    const alternate = await copyFixture();
    await writeFile(
      path.join(alternate, "index.html"),
      (await readFile(path.join(alternate, "index.html"), "utf8"))
        .replace("LIGHT HAS MASS.", "THE FIELD ANSWERS."),
      "utf8",
    );
    const before = await directionBytes(projectDir, "direction-a");
    const beforePaths = await assertProjectReady(projectDir);
    await writeFile(beforePaths.designGate, "stale gate", "utf8");
    await writeFile(path.join(beforePaths.screenshots, "stale.png"), "stale screenshot", "utf8");
    await commitProjectTree(projectDir);

    const result = await addWebDirection(projectDir, {
      id: "direction-b",
      name: "Editorial Current",
      sourceDir: alternate,
      baseRevision: 0,
    }, {
      actor: "codex",
      now: () => new Date("2026-07-20T05:00:00.000Z"),
    });

    const paths = await assertProjectReady(projectDir);
    const design = validateDesign(await readJson(paths.design));
    const report = validateVerificationReport(await readJson(paths.report));
    if (design.surface !== "web/app") throw new Error("expected web/app");
    const added = design.workspace.directions.find(({ id }) => id === "direction-b");
    expect(result).toMatchObject({
      revision: 1,
      directionId: "direction-b",
      sourceHash: expect.stringMatching(/^[a-f0-9]{64}$/),
      artifactHash: expect.stringMatching(/^[a-f0-9]{64}$/),
      evidence: {
        actor: "codex",
        createdAt: "2026-07-20T05:00:00.000Z",
        resultRevision: 1,
      },
    });
    expect(design.workspace.selectedDirectionId).toBe("direction-a");
    expect(design.workspace.directions).toHaveLength(2);
    expect(added).toMatchObject({
      name: "Editorial Current",
      status: "draft",
      revision: 0,
      sourceHash: result.sourceHash,
      artifactHash: result.artifactHash,
    });
    expect(await directionBytes(projectDir, "direction-a")).toEqual(before);
    expect(report).toMatchObject({ status: "not-run", projectRevision: 1 });
    await expect(lstat(paths.designGate)).rejects.toMatchObject({ code: "ENOENT" });
    expect(await readdir(paths.screenshots)).toEqual([]);

    const diff = await readJson(result.diffPath) as Record<string, unknown>;
    expect(diff).toMatchObject({
      operation: {
        id: "add-direction-direction-b-r1",
        op: "addDirection",
        target: "direction-b",
        value: { name: "Editorial Current", sourceHash: result.sourceHash },
        baseRevision: 0,
      },
      evidence: { actor: "codex", resultRevision: 1 },
    });
    expect(JSON.stringify(diff)).not.toContain(alternate);
    expect(JSON.stringify(diff)).not.toContain("sourceDir");
  });

  it("rejects a derived operation-id collision before revision checks without changing publication evidence", async () => {
    const { projectDir } = await initializeRendered("direction-operation-collision");
    const alternate = await copyFixture();
    await applyWorkspaceOperation(projectDir, {
      id: "add-direction-direction-b-r1",
      op: "selectDirection",
      target: "direction-a",
      expectedChange: "Reserve the derived id with a different operation",
      verification: { regions: ["full-stage"], viewports: ["desktop"] },
      baseRevision: 0,
    }, { actor: "codex" });
    const before = await publicationEnvelope(projectDir);

    await expect(addWebDirection(projectDir, {
      id: "direction-b",
      name: "Editorial Current",
      sourceDir: alternate,
      baseRevision: 0,
    }, { actor: "codex" })).rejects.toMatchObject({ code: "op_id_conflict" });

    expect(await publicationEnvelope(projectDir)).toEqual(before);
  });

  it("returns validated immutable evidence for an exact retry and conflicts on a changed payload", async () => {
    const { projectDir } = await initializeRendered("direction-exact-retry");
    const alternate = await copyFixture();
    const request = {
      id: "direction-b",
      name: "Editorial Current",
      sourceDir: alternate,
      baseRevision: 0,
    };
    const first = await addWebDirection(projectDir, request, {
      actor: "codex",
      now: () => new Date("2026-07-20T06:00:00.000Z"),
    });
    const afterFirst = await publicationEnvelope(projectDir);

    const retry = await addWebDirection(projectDir, request, {
      actor: "user",
      now: () => new Date("2026-07-20T07:00:00.000Z"),
    });

    expect(retry).toEqual(first);
    expect(retry).toMatchObject({
      revision: 1,
      directionId: "direction-b",
      sourceHash: first.sourceHash,
      artifactHash: first.artifactHash,
      evidence: {
        actor: "codex",
        createdAt: "2026-07-20T06:00:00.000Z",
        resultRevision: 1,
      },
    });
    expect(await publicationEnvelope(projectDir)).toEqual(afterFirst);

    await expect(addWebDirection(projectDir, {
      ...request,
      name: "Changed Payload",
    }, { actor: "codex" })).rejects.toMatchObject({ code: "op_id_conflict" });
    expect(await publicationEnvelope(projectDir)).toEqual(afterFirst);
  });

  it("keeps explicit legacy multi-direction initialization readable and refuses a fourth", async () => {
    const first = await copyFixture();
    const second = await copyFixture();
    const third = await copyFixture();
    const { projectDir } = await initializeRendered("direction-cap", [
      { id: "direction-a", name: "A", sourceDir: first },
      { id: "direction-b", name: "B", sourceDir: second },
      { id: "direction-c", name: "C", sourceDir: third },
    ]);
    const before = await publicationEnvelope(projectDir);
    const fourth = await copyFixture();

    await expect(addWebDirection(projectDir, {
      id: "direction-d",
      name: "D",
      sourceDir: fourth,
      baseRevision: 0,
    }, { actor: "codex" })).rejects.toMatchObject({ code: "schema_invalid" });
    expect(await publicationEnvelope(projectDir)).toEqual(before);
    const design = validateDesign(await readJson((await assertProjectReady(projectDir)).design));
    expect(design.workspace?.directions.map(({ id }) => id)).toEqual([
      "direction-a",
      "direction-b",
      "direction-c",
    ]);
  });

  it.each([
    ["duplicate id", async (alternate: string) => undefined, "direction-a", "schema_invalid"],
    ["remote asset", async (alternate: string) => {
      const indexPath = path.join(alternate, "index.html");
      await writeFile(
        indexPath,
        (await readFile(indexPath, "utf8")).replace("</body>", '<img alt="remote" src="https://evil.example/x.png"></body>'),
        "utf8",
      );
    }, "direction-b", "unsafe_source"],
    ["nested srcdoc remote asset", async (alternate: string) => {
      const indexPath = path.join(alternate, "index.html");
      await writeFile(
        indexPath,
        (await readFile(indexPath, "utf8")).replace(
          "</body>",
          '<iframe srcdoc="&lt;iframe srcdoc=&quot;&amp;lt;img src=&amp;quot;https://evil.example/nested.png&amp;quot;&amp;gt;&quot;&gt;&lt;/iframe&gt;"></iframe></body>',
        ),
        "utf8",
      );
    }, "direction-b", "unsafe_source"],
    ["missing required stable node", async (alternate: string) => {
      await writeFile(path.join(alternate, "index.html"), '<html><head></head><body><main data-cxd-node="only.other">Other</main></body></html>', "utf8");
    }, "direction-b", "unsupported_source"],
    ["duplicate stable node", async (alternate: string) => {
      await writeFile(path.join(alternate, "index.html"), '<html><head></head><body><p data-cxd-node="hero.title"></p><p data-cxd-node="hero.title"></p></body></html>', "utf8");
    }, "direction-b", "unsupported_source"],
  ] as const)("rejects %s without moving or polluting the publication", async (
    label,
    mutate,
    id,
    code,
  ) => {
    const { projectDir } = await initializeRendered(`reject-${label.replaceAll(" ", "-")}`);
    const alternate = await copyFixture();
    await mutate(alternate);
    const before = await publicationEnvelope(projectDir);

    await expect(addWebDirection(projectDir, {
      id,
      name: "Rejected",
      sourceDir: alternate,
      baseRevision: 0,
    }, { actor: "codex" })).rejects.toMatchObject({ code });
    expect(await publicationEnvelope(projectDir)).toEqual(before);
  });

  it("rejects symlinks, source mutation, stale revisions, and render failure atomically", async () => {
    const cases: Array<{
      project: string;
      prepare(alternate: string): Promise<void>;
      baseRevision?: number;
      code: string;
    }> = [
      {
        project: "reject-symlink",
        prepare: async (alternate) => symlink(path.join(alternate, "styles.css"), path.join(alternate, "linked.css")),
        code: "unsafe_source",
      },
      {
        project: "reject-mutating-copy",
        prepare: async (alternate) => {
          copyMutation.sourcePath = await realpath(path.join(alternate, "index.html"));
          copyMutation.replacement = (await readFile(copyMutation.sourcePath, "utf8"))
            .replace("LIGHT HAS MASS.", "MUTATED DURING COPY");
        },
        code: "unsafe_source",
      },
      {
        project: "reject-stale-revision",
        prepare: async () => undefined,
        baseRevision: 9,
        code: "revision_conflict",
      },
      {
        project: "reject-render-failure",
        prepare: async (alternate) => writeFile(
          path.join(alternate, "styles.css"),
          "body{background:url(https://evil.example/x.png)}",
          "utf8",
        ),
        code: "unsafe_source",
      },
    ];

    for (const item of cases) {
      const { projectDir } = await initializeRendered(item.project);
      const alternate = await copyFixture();
      await item.prepare(alternate);
      const before = await publicationEnvelope(projectDir);
      await expect(addWebDirection(projectDir, {
        id: "direction-b",
        name: "Rejected",
        sourceDir: alternate,
        baseRevision: item.baseRevision ?? 0,
      }, { actor: "codex" })).rejects.toMatchObject({ code: item.code });
      expect(await publicationEnvelope(projectDir)).toEqual(before);
      copyMutation.sourcePath = "";
      copyMutation.replacement = "";
      copyMutation.used = false;
    }
  });

  it("rejects a source-directory symlink before resolving its target", async () => {
    const { projectDir } = await initializeRendered("reject-source-root-symlink");
    const alternate = await copyFixture();
    const linkParent = await mkdtemp(path.join(os.tmpdir(), "codex-design-source-link-"));
    temporaryRoots.push(linkParent);
    const linkedSource = path.join(linkParent, "linked-source");
    await symlink(alternate, linkedSource, "dir");
    const before = await publicationEnvelope(projectDir);

    await expect(addWebDirection(projectDir, {
      id: "direction-b",
      name: "Linked Source",
      sourceDir: linkedSource,
      baseRevision: 0,
    }, { actor: "codex" })).rejects.toMatchObject({ code: "unsafe_source" });

    expect(await publicationEnvelope(projectDir)).toEqual(before);
  });

  it("rejects a source root replaced by a symlink between lstat and realpath", async () => {
    const { projectDir } = await initializeRendered("reject-source-root-swap");
    const alternate = await copyFixture();
    const replacement = await copyFixture();
    rootSwap.requestedPath = path.resolve(alternate);
    rootSwap.replacementPath = replacement;
    const before = await publicationEnvelope(projectDir);

    await expect(addWebDirection(projectDir, {
      id: "direction-b",
      name: "Swapped Root",
      sourceDir: alternate,
      baseRevision: 0,
    }, { actor: "codex" })).rejects.toMatchObject({ code: "unsafe_source" });

    expect(rootSwap.used).toBe(true);
    expect(await publicationEnvelope(projectDir)).toEqual(before);
  });

  it.each(["added file", "removed file", "same-byte symlink replacement"] as const)(
    "rejects post-copy source drift: %s without leaving a sibling object or temp link",
    async (kind) => {
      const { projectDir } = await initializeRendered(`reject-post-copy-${kind.replaceAll(" ", "-")}`);
      const alternate = await copyFixture();
      const trigger = await realpath(path.join(alternate, "styles.css"));
      if (kind === "same-byte symlink replacement") {
        await cp(path.join(alternate, "styles.css"), path.join(alternate, "styles-copy.css"));
      }
      copyMutation.sourcePath = trigger;
      copyMutation.mutate = async () => {
        if (kind === "added file") {
          await writeFile(path.join(alternate, "late-added.txt"), "late", "utf8");
        } else if (kind === "removed file") {
          await rm(path.join(alternate, "index.html"));
        } else {
          await rm(path.join(alternate, "styles.css"));
          await symlink("styles-copy.css", path.join(alternate, "styles.css"));
        }
      };
      const before = await publicationEnvelope(projectDir);

      await expect(addWebDirection(projectDir, {
        id: "direction-b",
        name: "Drifting Source",
        sourceDir: alternate,
        baseRevision: 0,
      }, { actor: "codex" })).rejects.toMatchObject({ code: "unsafe_source" });

      expect(copyMutation.used).toBe(true);
      expect(await publicationEnvelope(projectDir)).toEqual(before);
    },
  );

  it("rejects a same-manifest source-root identity replacement before final publication", async () => {
    const { projectDir } = await initializeRendered("reject-final-root-identity");
    const alternate = await copyFixture();
    const replacement = await copyFixture();
    const before = await publicationEnvelope(projectDir);

    await expect(addWebDirectionInternal(projectDir, {
      id: "direction-b",
      name: "Replaced Root",
      sourceDir: alternate,
      baseRevision: 0,
    }, { actor: "codex" }, {
      materializeWebProject: async (...args) => {
        const result = await materializeWebProject(...args);
        await rm(alternate, { recursive: true, force: true });
        await cp(replacement, alternate, { recursive: true });
        return result;
      },
    })).rejects.toMatchObject({ code: "unsafe_source" });

    expect(await publicationEnvelope(projectDir)).toEqual(before);
  });

  it("keeps addDirection filesystem import behind the dedicated importer", async () => {
    const { projectDir } = await initializeRendered("dedicated-direction-import");
    const normalized = {
      id: "add-direction-direction-b-r1",
      op: "addDirection" as const,
      target: "direction-b",
      value: { name: "Editorial Current", sourceHash: "a".repeat(64) },
      expectedChange: "Add isolated direction Editorial Current",
      verification: { regions: ["full-stage"], viewports: ["desktop", "mobile"] as const },
      baseRevision: 0,
    };
    expect(validateWorkspaceOperation(normalized)).toEqual(normalized);
    expect(() => validateWorkspaceOperation({
      ...normalized,
      value: { ...normalized.value, sourceDir: "/tmp/external" },
    })).toThrow();
    const before = await publicationEnvelope(projectDir);
    await expect(applyWorkspaceOperation(projectDir, normalized, { actor: "codex" }))
      .rejects.toMatchObject({ code: "schema_invalid" });
    expect(await publicationEnvelope(projectDir)).toEqual(before);
  });

  it("removes its cloned object and CAS temporary link when the atomic pointer rename fails", async () => {
    const { projectDir } = await initializeRendered("reject-direction-cas");
    const alternate = await copyFixture();
    const before = await publicationEnvelope(projectDir);
    casMutation.projectPath = projectDir;
    casMutation.error = Object.assign(new Error("injected CAS rename failure"), { code: "EIO" });

    await expect(addWebDirection(projectDir, {
      id: "direction-b",
      name: "CAS Failure",
      sourceDir: alternate,
      baseRevision: 0,
    }, { actor: "codex" })).rejects.toThrow(/injected CAS rename failure/);

    expect(casMutation.used).toBe(true);
    expect(await publicationEnvelope(projectDir)).toEqual(before);
  });

  it("removes its cloned object when real post-clone materialization fails", async () => {
    const { projectDir } = await initializeRendered("reject-direction-materialize");
    const alternate = await copyFixture();
    const before = await publicationEnvelope(projectDir);

    await expect(addWebDirectionInternal(projectDir, {
      id: "direction-b",
      name: "Materialize Failure",
      sourceDir: alternate,
      baseRevision: 0,
    }, { actor: "codex" }, {
      materializeWebProject: async () => {
        throw new Error("injected post-clone materialization failure");
      },
    })).rejects.toThrow(/injected post-clone materialization failure/);

    expect(await publicationEnvelope(projectDir)).toEqual(before);
  });
});

describe("reviseWebDirection", () => {
  it("replaces only one current direction source atomically and records immutable evidence", async () => {
    const sourceDir = await copyFixture();
    const alternative = await copyFixture();
    await writeFile(
      path.join(alternative, "index.html"),
      (await readFile(path.join(alternative, "index.html"), "utf8"))
        .replace("LIGHT HAS MASS.", "THE FIELD ANSWERS."),
      "utf8",
    );
    const paths = await initializeWebWorkspace({
      sourceDir,
      project: "revise-current-direction",
      request: "Revise the current direction without adding another one",
      directions: [{ id: "direction-a", name: "Signal Chamber", sourceDir }],
    });
    await renderProject(paths.root);
    const before = await publicationEnvelope(paths.root);

    const result = await reviseWebDirection(paths.root, {
      directionId: "direction-a",
      sourceDir: alternative,
      baseRevision: 0,
    }, { actor: "codex", now: () => new Date("2026-08-12T00:00:00.000Z") });

    const design = validateDesign(await readJson((await assertProjectReady(paths.root)).design));
    if (design.surface !== "web/app") throw new Error("expected web/app");
    const revised = design.workspace.directions.find(({ id }) => id === "direction-a")!;
    expect(result).toMatchObject({ revision: 1, directionId: "direction-a" });
    expect(revised).toMatchObject({ revision: 1, sourceHash: result.sourceHash });
    expect(await readFile(getDirectionPaths(paths.root, "direction-a").sourceIndex, "utf8"))
      .toContain("THE FIELD ANSWERS.");
    expect(await publicationEnvelope(paths.root)).not.toEqual(before);
    await expect(reviseWebDirection(paths.root, {
      directionId: "direction-a",
      sourceDir: alternative,
      baseRevision: 0,
    }, { actor: "codex" })).rejects.toMatchObject({ code: "revision_conflict" });
  });
});

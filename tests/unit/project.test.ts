import {
  access,
  cp,
  mkdir,
  mkdtemp,
  lstat,
  readFile,
  readdir,
  realpath,
  rename,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  acquireProjectOperationLock,
  assertProjectReady,
  clonePublicationObject,
  commitProjectTree,
  compareAndSwapPublicationPointer,
  initializeProject,
  publicationObjectName,
  resolveProjectPublication,
  resolveProjectRuntimePaths,
  validatePublicationObject,
  writePublicationManifest,
} from "../../src/project.js";
import { sha256 } from "../../src/fs.js";
import { validateDesign, validateVerificationReport } from "../../src/schema.js";

const fixture = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../fixtures/animation-demo-source",
);
const temporaryRoots: string[] = [];

interface CopyFileControl {
  implementation?: (
    source: string,
    destination: string,
    fallback: () => Promise<void>,
  ) => Promise<void>;
}

interface PublicationBoundaryControl {
  finalDir?: string;
  started?: () => void;
  release?: Promise<void>;
  error?: Error;
  failOnce?: boolean;
}

interface AtomicOpenControl {
  suffix?: string;
  error?: Error;
  failOnce?: boolean;
}

const copyFileControl = vi.hoisted<CopyFileControl>(() => ({}));
const publicationBoundary = vi.hoisted<PublicationBoundaryControl>(() => ({}));
const atomicOpenControl = vi.hoisted<AtomicOpenControl>(() => ({}));

vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  return {
    ...actual,
    open: async (pathname: string, flags: string) => {
      if (
        atomicOpenControl.error
        && atomicOpenControl.suffix
        && pathname.includes(atomicOpenControl.suffix)
      ) {
        const error = atomicOpenControl.error;
        if (atomicOpenControl.failOnce) atomicOpenControl.error = undefined;
        throw error;
      }
      return actual.open(pathname, flags);
    },
    copyFile: async (source: string, destination: string): Promise<void> => {
      if (copyFileControl.implementation) {
        return copyFileControl.implementation(
          source,
          destination,
          async () => actual.copyFile(source, destination),
        );
      }
      await actual.copyFile(source, destination);
    },
    symlink: async (target: string, pathname: string, type?: "dir" | "file" | "junction") => {
      if (publicationBoundary.finalDir === pathname) {
        const release = publicationBoundary.release;
        publicationBoundary.started?.();
        if (release) await release;
        const error = publicationBoundary.error;
        if (error) {
          if (publicationBoundary.failOnce) publicationBoundary.error = undefined;
          throw error;
        }
      }
      await actual.symlink(target, pathname, type);
    },
  };
});

async function copyFixture(): Promise<string> {
  const root = await mkdtemp(path.join(os.tmpdir(), "codex-design-project-"));
  temporaryRoots.push(root);
  await cp(fixture, root, { recursive: true });
  return root;
}

afterEach(async () => {
  copyFileControl.implementation = undefined;
  publicationBoundary.finalDir = undefined;
  publicationBoundary.started = undefined;
  publicationBoundary.release = undefined;
  publicationBoundary.error = undefined;
  publicationBoundary.failOnce = undefined;
  atomicOpenControl.suffix = undefined;
  atomicOpenControl.error = undefined;
  atomicOpenControl.failOnce = undefined;
  await Promise.all(
    temporaryRoots.splice(0).map((root) => rm(root, { recursive: true, force: true })),
  );
});

async function exists(pathname: string): Promise<boolean> {
  try {
    await access(pathname);
    return true;
  } catch {
    return false;
  }
}

function deferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve = (): void => undefined;
  const promise = new Promise<void>((settle) => {
    resolve = settle;
  });
  return { promise, resolve };
}

describe("initializeProject", () => {
  it("creates a valid animation project with imported assets", async () => {
    const sourceDir = await copyFixture();
    const result = await initializeProject({
      sourceDir,
      project: "demo",
      request: "做一个四段式动画 demo，主体是一张持续展开的学习报告",
      now: () => new Date("2026-07-15T00:00:00.000Z"),
    });

    const design = validateDesign(JSON.parse(await readFile(result.design, "utf8")));
    const report = validateVerificationReport(JSON.parse(await readFile(result.report, "utf8")));

    expect(design.surface).toBe("animation-demo");
    expect(design.meta.revision).toBe(0);
    expect(report).toMatchObject({ surface: "animation-demo", status: "not-run" });
    await expect(assertProjectReady(result.root)).resolves.toEqual(result);
    expect((await lstat(result.root)).isSymbolicLink()).toBe(true);
    expect(await readFile(path.join(result.assets, "assets-logo.svg"), "utf8")).toContain(
      "Fixture mark",
    );
  });

  it("does not overwrite an existing project", async () => {
    const sourceDir = await copyFixture();
    const options = {
      sourceDir,
      project: "demo",
      request: "animation demo",
      surface: "animation-demo" as const,
      now: () => new Date("2026-07-15T00:00:00.000Z"),
    };

    await initializeProject(options);

    await expect(initializeProject(options)).rejects.toEqual(
      expect.objectContaining({ code: "project_exists" }),
    );
  });

  it("claims a project root atomically under concurrent initialization", async () => {
    const sourceDir = await copyFixture();
    const options = {
      sourceDir,
      project: "demo",
      request: "animation demo",
      surface: "animation-demo" as const,
      now: () => new Date("2026-07-15T00:00:00.000Z"),
    };

    const outcomes = await Promise.allSettled([
      initializeProject(options),
      initializeProject(options),
    ]);
    const fulfilled = outcomes.filter((outcome) => outcome.status === "fulfilled");
    const rejected = outcomes.filter((outcome) => outcome.status === "rejected");

    expect(fulfilled).toHaveLength(1);
    expect(rejected).toHaveLength(1);
    expect(rejected[0]).toMatchObject({
      reason: expect.objectContaining({ code: "project_exists" }),
    });
  });

  it("rejects a symlinked control directory without writing through it", async () => {
    const sourceDir = await copyFixture();
    const external = await mkdtemp(path.join(os.tmpdir(), "codex-design-external-"));
    temporaryRoots.push(external);
    await symlink(external, path.join(sourceDir, ".codex-design"), "dir");

    await expect(
      initializeProject({
        sourceDir,
        project: "demo",
        request: "animation demo",
        surface: "animation-demo",
      }),
    ).rejects.toEqual(expect.objectContaining({ code: "schema_invalid" }));

    expect(await exists(path.join(external, "demo"))).toBe(false);
  });

  it("keeps the final project invisible and cleans only staging after a write failure", async () => {
    const sourceDir = await copyFixture();
    const started = deferred();
    const release = deferred();
    copyFileControl.implementation = async () => {
      started.resolve();
      await release.promise;
      throw new Error("controlled copy failure");
    };

    const initialization = initializeProject({
      sourceDir,
      project: "demo",
      request: "animation demo",
      surface: "animation-demo",
    });
    await started.promise;

    const controlDir = path.join(sourceDir, ".codex-design");
    const finalDir = path.join(controlDir, "demo");
    const finalWasVisible = await exists(finalDir);
    const entriesDuringWrite = await readdir(controlDir);
    release.resolve();

    await expect(initialization).rejects.toThrow("controlled copy failure");
    expect(finalWasVisible).toBe(false);
    expect(entriesDuringWrite).toHaveLength(1);
    expect(entriesDuringWrite[0]).toMatch(/^\.demo\..+\.object$/);
    expect(await exists(finalDir)).toBe(false);
    expect(await readdir(controlDir)).toEqual([]);
  });

  it("preserves a replacement project that wins the final publication race", async () => {
    const sourceDir = await copyFixture();
    const started = deferred();
    const release = deferred();
    copyFileControl.implementation = async (_source, _destination, fallback) => {
      started.resolve();
      await release.promise;
      await fallback();
    };

    const initialization = initializeProject({
      sourceDir,
      project: "demo",
      request: "animation demo",
      surface: "animation-demo",
    });
    await started.promise;

    const finalDir = path.join(await realpath(sourceDir), ".codex-design", "demo");
    await rm(finalDir, { recursive: true, force: true });
    await mkdir(finalDir, { recursive: true });
    const marker = path.join(finalDir, "replacement.txt");
    await writeFile(marker, "replacement", "utf8");
    release.resolve();

    const outcome = await initialization.then(
      () => undefined,
      (error: unknown) => error,
    );
    expect(outcome).toEqual(expect.objectContaining({ code: "project_exists" }));
    expect(await readFile(marker, "utf8")).toBe("replacement");
    expect(await readdir(finalDir)).toEqual(["replacement.txt"]);
  });

  it("does not clobber an empty directory that wins at the publication boundary", async () => {
    const sourceDir = await copyFixture();
    const started = deferred();
    const release = deferred();
    const finalDir = path.join(await realpath(sourceDir), ".codex-design", "demo");
    publicationBoundary.finalDir = finalDir;
    publicationBoundary.started = started.resolve;
    publicationBoundary.release = release.promise;

    const initialization = initializeProject({
      sourceDir,
      project: "demo",
      request: "animation demo",
      surface: "animation-demo",
    });
    await started.promise;

    publicationBoundary.finalDir = undefined;
    await mkdir(finalDir);
    const before = await lstat(finalDir);
    release.resolve();

    const outcome = await initialization.then(
      () => undefined,
      (error: unknown) => error,
    );
    const after = await lstat(finalDir);
    expect(outcome).toEqual(expect.objectContaining({ code: "project_exists" }));
    expect(after.ino).toBe(before.ino);
    expect(after.mode).toBe(before.mode);
    expect(await readdir(finalDir)).toEqual([]);
  });

  it("keeps a completed object invisible when atomic pointer publication fails, then retries", async () => {
    const sourceDir = await copyFixture();
    const finalDir = path.join(await realpath(sourceDir), ".codex-design", "demo");
    publicationBoundary.finalDir = finalDir;
    publicationBoundary.error = new Error("controlled pointer publication failure");
    publicationBoundary.failOnce = true;

    await expect(
      initializeProject({
        sourceDir,
        project: "demo",
        request: "animation demo",
        surface: "animation-demo",
      }),
    ).rejects.toThrow("controlled pointer publication failure");

    const controlDir = path.dirname(finalDir);
    expect(await exists(finalDir)).toBe(false);
    const orphanedObjects = (await readdir(controlDir)).filter((entry) => entry.endsWith(".object"));
    expect(orphanedObjects).toHaveLength(1);
    expect(
      JSON.parse(
        await readFile(
          path.join(controlDir, orphanedObjects[0], ".codex-design-complete.json"),
          "utf8",
        ),
      ),
    ).toMatchObject({ status: "complete", project: "demo" });

    const result = await initializeProject({
      sourceDir,
      project: "demo",
      request: "animation demo",
      surface: "animation-demo",
    });
    await expect(assertProjectReady(result.root)).resolves.toEqual(result);
  });

  it("requires a positive complete manifest and exact committed tree before reading", async () => {
    const sourceDir = await copyFixture();
    const controlDir = path.join(await realpath(sourceDir), ".codex-design");
    await mkdir(controlDir);
    const incomplete = path.join(controlDir, ".demo.incomplete.object");
    await mkdir(incomplete);
    const finalDir = path.join(controlDir, "demo");
    await symlink(path.basename(incomplete), finalDir, "dir");

    await expect(assertProjectReady(finalDir)).rejects.toEqual(
      expect.objectContaining({ code: "schema_invalid" }),
    );

    await rm(finalDir);
    const result = await initializeProject({
      sourceDir,
      project: "demo",
      request: "animation demo",
      surface: "animation-demo",
    });
    await writeFile(result.canvas, "<!doctype html><title>committed render</title>", "utf8");
    await expect(assertProjectReady(result.root)).rejects.toEqual(
      expect.objectContaining({ code: "schema_invalid" }),
    );
    await expect(commitProjectTree(result.root)).resolves.toEqual(result);
    await expect(assertProjectReady(result.root)).resolves.toEqual(result);
  });

  it("rejects escaping publication pointers and unmanifested object entries", async () => {
    const sourceDir = await copyFixture();
    const controlDir = path.join(await realpath(sourceDir), ".codex-design");
    await mkdir(controlDir);
    const external = await mkdtemp(path.join(os.tmpdir(), "codex-design-published-external-"));
    temporaryRoots.push(external);
    const finalDir = path.join(controlDir, "demo");
    await symlink(path.relative(controlDir, external), finalDir, "dir");

    await expect(assertProjectReady(finalDir)).rejects.toEqual(
      expect.objectContaining({ code: "schema_invalid" }),
    );

    await rm(finalDir);
    const result = await initializeProject({
      sourceDir,
      project: "demo",
      request: "animation demo",
      surface: "animation-demo",
    });
    await writeFile(path.join(result.root, "unmanifested.txt"), "external", "utf8");
    await expect(assertProjectReady(result.root)).rejects.toEqual(
      expect.objectContaining({ code: "schema_invalid" }),
    );
  });

  it("rejects a complete manifest symlinked outside the publication object", async () => {
    const sourceDir = await copyFixture();
    const result = await initializeProject({
      sourceDir,
      project: "demo",
      request: "animation demo",
      surface: "animation-demo",
    });
    const objectDir = await realpath(result.root);
    const manifest = path.join(objectDir, ".codex-design-complete.json");
    const externalManifest = path.join(sourceDir, "external-complete.json");
    await rename(manifest, externalManifest);
    await symlink(externalManifest, manifest, "file");

    await expect(assertProjectReady(result.root)).rejects.toEqual(
      expect.objectContaining({ code: "schema_invalid" }),
    );
    await expect(commitProjectTree(result.root)).rejects.toEqual(
      expect.objectContaining({ code: "schema_invalid" }),
    );
  });

  it("rejects a self-consistent empty object and refuses to commit a missing design", async () => {
    const sourceDir = await copyFixture();
    const controlDir = path.join(await realpath(sourceDir), ".codex-design");
    await mkdir(controlDir);
    const publicationId = "6ad4ca22-449c-4b88-a883-f71ef1624e64";
    const objectDir = path.join(controlDir, `.demo.${publicationId}.object`);
    await mkdir(objectDir);
    await writeFile(
      path.join(objectDir, ".codex-design-complete.json"),
      `${JSON.stringify({
        schema: "codex-design.publication",
        schemaVersion: "0.1.0",
        status: "complete",
        project: "demo",
        publicationId,
        inputDigest: sha256(JSON.stringify([])),
        entries: [],
      })}\n`,
      "utf8",
    );
    const finalDir = path.join(controlDir, "demo");
    await symlink(path.basename(objectDir), finalDir, "dir");
    await expect(assertProjectReady(finalDir)).rejects.toEqual(
      expect.objectContaining({ code: "schema_invalid" }),
    );

    await rm(finalDir);
    const result = await initializeProject({
      sourceDir,
      project: "demo",
      request: "animation demo",
      surface: "animation-demo",
    });
    await rm(result.design);
    await expect(commitProjectTree(result.root)).rejects.toEqual(
      expect.objectContaining({ code: "schema_invalid" }),
    );
    await expect(assertProjectReady(result.root)).rejects.toEqual(
      expect.objectContaining({ code: "schema_invalid" }),
    );
  });

  it("rejects render contracts not implemented by this slice", async () => {
    const sourceDir = await copyFixture();

    await expect(
      initializeProject({ sourceDir, project: "web", request: "dashboard" }),
    ).rejects.toEqual(expect.objectContaining({ code: "unsupported_surface" }));
  });

  it("rejects a project slug that could escape the project directory", async () => {
    const sourceDir = await copyFixture();

    await expect(
      initializeProject({ sourceDir, project: "../escape", request: "animation demo" }),
    ).rejects.toEqual(expect.objectContaining({ code: "schema_invalid" }));
  });
});

describe("resolveProjectRuntimePaths", () => {
  it("confines transient runtime paths to a sibling under the canonical control directory", async () => {
    const sourceDir = await copyFixture();
    const project = await initializeProject({
      sourceDir,
      project: "runtime-paths",
      request: "animation demo",
      surface: "animation-demo",
    });

    const publication = await resolveProjectPublication(project.root);
    const runtime = await resolveProjectRuntimePaths(project.root);
    expect(runtime).toEqual({
      root: path.join(publication.controlDir, ".runtime-paths.runtime"),
      watchers: path.join(publication.controlDir, ".runtime-paths.runtime", "watchers"),
    });
    expect(runtime.root.startsWith(`${publication.objectDir}${path.sep}`)).toBe(false);
  });
});

describe("project publication primitives", () => {
  it("resolves the current publication and control directory", async () => {
    const sourceDir = await copyFixture();
    const result = await initializeProject({
      sourceDir,
      project: "demo",
      request: "animation demo",
      surface: "animation-demo",
    });

    const publication = await resolveProjectPublication(result.root);

    expect(publication.project).toBe("demo");
    expect(publication.requested).toBe(result.root);
    expect(publication.controlDir).toBe(path.dirname(publication.requested));
    expect(publication.target).toMatch(/^\.demo\..+\.object$/);
    expect(await realpath(publication.objectDir)).toBe(await realpath(result.root));
  });

  it("clones a complete publication object without symlinks", async () => {
    const sourceDir = await copyFixture();
    const result = await initializeProject({
      sourceDir,
      project: "demo",
      request: "animation demo",
      surface: "animation-demo",
    });
    const publication = await resolveProjectPublication(result.root);

    const clone = await clonePublicationObject(
      publication.objectDir,
      publication.controlDir,
      publication.project,
    );

    expect(clone.objectDir).not.toBe(publication.objectDir);
    expect(path.basename(clone.objectDir)).toMatch(/^\.demo\..+\.object$/);
    await writePublicationManifest(clone.objectDir, "demo", clone.publicationId);
    await expect(validatePublicationObject(clone.objectDir, "demo")).resolves.toBeDefined();
  });

  it("cleans up a partial clone when a regular file copy fails", async () => {
    const sourceDir = await copyFixture();
    const result = await initializeProject({
      sourceDir,
      project: "demo",
      request: "animation demo",
      surface: "animation-demo",
    });
    const publication = await resolveProjectPublication(result.root);
    const controlDir = publication.controlDir;
    const beforeObjects = (await readdir(controlDir)).filter((entry) => entry.endsWith(".object"));
    const beforeTarget = publication.target;
    const beforeManifest = await readFile(
      path.join(publication.objectDir, ".codex-design-complete.json"),
      "utf8",
    );

    copyFileControl.implementation = async () => {
      throw new Error("controlled clone copy failure");
    };

    await expect(
      clonePublicationObject(publication.objectDir, controlDir, publication.project),
    ).rejects.toThrow("controlled clone copy failure");

    const afterObjects = (await readdir(controlDir)).filter((entry) => entry.endsWith(".object"));
    expect(afterObjects).toHaveLength(beforeObjects.length);
    expect(afterObjects).toEqual(expect.arrayContaining(beforeObjects));
    const after = await resolveProjectPublication(result.root);
    expect(after.target).toBe(beforeTarget);
    expect(await readFile(path.join(after.objectDir, ".codex-design-complete.json"), "utf8"))
      .toBe(beforeManifest);
    await expect(assertProjectReady(result.root)).resolves.toBeDefined();
  });

  it("rejects a source object that contains a symlink", async () => {
    const sourceDir = await copyFixture();
    const result = await initializeProject({
      sourceDir,
      project: "demo",
      request: "animation demo",
      surface: "animation-demo",
    });
    const publication = await resolveProjectPublication(result.root);
    const external = await mkdtemp(path.join(os.tmpdir(), "codex-design-external-"));
    temporaryRoots.push(external);
    await symlink(external, path.join(publication.objectDir, "escape"), "dir");

    await expect(
      clonePublicationObject(publication.objectDir, publication.controlDir, publication.project),
    ).rejects.toEqual(expect.objectContaining({ code: "schema_invalid" }));
  });

  it("swaps the publication pointer with compare-and-swap semantics", async () => {
    const sourceDir = await copyFixture();
    const result = await initializeProject({
      sourceDir,
      project: "demo",
      request: "animation demo",
      surface: "animation-demo",
    });
    const publication = await resolveProjectPublication(result.root);
    const winner = await clonePublicationObject(
      publication.objectDir,
      publication.controlDir,
      publication.project,
    );
    await writePublicationManifest(winner.objectDir, "demo", winner.publicationId);

    const lock = await acquireProjectOperationLock(result.root, "swap-winner");
    try {
      await compareAndSwapPublicationPointer(
        result.root,
        publication.target,
        winner.objectDir,
        lock,
      );
    } finally {
      await lock.release();
    }

    const after = await resolveProjectPublication(result.root);
    expect(await realpath(after.objectDir)).toBe(await realpath(winner.objectDir));
    await expect(assertProjectReady(result.root)).resolves.toBeDefined();
  });

  it("runs the pointer-swap hook after temp-link preparation and cleans it on failure", async () => {
    const sourceDir = await copyFixture();
    const result = await initializeProject({
      sourceDir,
      project: "demo",
      request: "animation demo",
      surface: "animation-demo",
    });
    const publication = await resolveProjectPublication(result.root);
    const candidate = await clonePublicationObject(
      publication.objectDir,
      publication.controlDir,
      publication.project,
    );
    await writePublicationManifest(candidate.objectDir, "demo", candidate.publicationId);
    let sawPreparedTempLink = false;

    const lock = await acquireProjectOperationLock(result.root, "swap-hook-failure");
    try {
      await expect(compareAndSwapPublicationPointer(
        result.root,
        publication.target,
        candidate.objectDir,
        lock,
        {
          beforePointerSwap: async () => {
            const entries = await readdir(publication.controlDir, { withFileTypes: true });
            sawPreparedTempLink = entries.some((entry) => (
              entry.isSymbolicLink()
              && entry.name.startsWith(".demo.")
              && entry.name.endsWith(".tmp")
            ));
            throw new Error("controlled pointer-swap hook failure");
          },
        },
      )).rejects.toThrow("controlled pointer-swap hook failure");
    } finally {
      await lock.release();
    }

    expect(sawPreparedTempLink).toBe(true);
    expect((await resolveProjectPublication(result.root)).target).toBe(publication.target);
    expect((await readdir(publication.controlDir)).filter((name) => name.endsWith(".tmp")))
      .toEqual([]);
  });

  it("fails CAS and preserves the winner when the pointer changes", async () => {
    const sourceDir = await copyFixture();
    const result = await initializeProject({
      sourceDir,
      project: "demo",
      request: "animation demo",
      surface: "animation-demo",
    });
    const publication = await resolveProjectPublication(result.root);

    const winner = await clonePublicationObject(
      publication.objectDir,
      publication.controlDir,
      publication.project,
    );
    await writePublicationManifest(winner.objectDir, "demo", winner.publicationId);
    const winnerLock = await acquireProjectOperationLock(result.root, "swap-winner");
    try {
      await compareAndSwapPublicationPointer(
        result.root,
        publication.target,
        winner.objectDir,
        winnerLock,
      );
    } finally {
      await winnerLock.release();
    }

    const loser = await clonePublicationObject(
      winner.objectDir,
      publication.controlDir,
      publication.project,
    );
    await writePublicationManifest(loser.objectDir, "demo", loser.publicationId);

    const loserLock = await acquireProjectOperationLock(result.root, "swap-loser");
    try {
      await expect(
        compareAndSwapPublicationPointer(
          result.root,
          publication.target,
          loser.objectDir,
          loserLock,
        ),
      ).rejects.toEqual(expect.objectContaining({ code: "revision_conflict" }));
    } finally {
      await loserLock.release();
    }

    const after = await resolveProjectPublication(result.root);
    expect(await realpath(after.objectDir)).toBe(await realpath(winner.objectDir));
  });

  it("rejects a missing or non-sibling publication object without changing the pointer", async () => {
    const sourceDir = await copyFixture();
    const result = await initializeProject({
      sourceDir,
      project: "demo",
      request: "animation demo",
      surface: "animation-demo",
    });
    const publication = await resolveProjectPublication(result.root);
    const invalid = path.join(
      os.tmpdir(),
      ".demo.00000000-0000-4000-8000-000000000000.object",
    );

    const lock = await acquireProjectOperationLock(result.root, "swap-invalid");
    try {
      await expect(
        compareAndSwapPublicationPointer(result.root, publication.target, invalid, lock),
      ).rejects.toEqual(expect.objectContaining({ code: "schema_invalid" }));
    } finally {
      await lock.release();
    }

    expect((await resolveProjectPublication(result.root)).target).toBe(publication.target);
    await expect(assertProjectReady(result.root)).resolves.toBeDefined();
  });

  it("rejects a ready publication object from another control directory", async () => {
    const firstSource = await copyFixture();
    const secondSource = await copyFixture();
    const first = await initializeProject({
      sourceDir: firstSource,
      project: "demo",
      request: "animation demo",
      surface: "animation-demo",
    });
    const second = await initializeProject({
      sourceDir: secondSource,
      project: "demo",
      request: "animation demo",
      surface: "animation-demo",
    });
    const firstPublication = await resolveProjectPublication(first.root);
    const secondPublication = await resolveProjectPublication(second.root);
    const lock = await acquireProjectOperationLock(first.root, "swap-external");
    try {
      await expect(
        compareAndSwapPublicationPointer(
          first.root,
          firstPublication.target,
          secondPublication.objectDir,
          lock,
        ),
      ).rejects.toEqual(expect.objectContaining({ code: "schema_invalid" }));
    } finally {
      await lock.release();
    }

    expect((await resolveProjectPublication(first.root)).target).toBe(firstPublication.target);
    await expect(assertProjectReady(first.root)).resolves.toBeDefined();
  });

  it("rejects a publication swap when the supplied project lock was released", async () => {
    const sourceDir = await copyFixture();
    const result = await initializeProject({
      sourceDir,
      project: "demo",
      request: "animation demo",
      surface: "animation-demo",
    });
    const publication = await resolveProjectPublication(result.root);
    const clone = await clonePublicationObject(
      publication.objectDir,
      publication.controlDir,
      publication.project,
    );
    await writePublicationManifest(clone.objectDir, publication.project, clone.publicationId);
    const lock = await acquireProjectOperationLock(result.root, "released-owner");
    await lock.release();

    await expect(
      compareAndSwapPublicationPointer(result.root, publication.target, clone.objectDir, lock),
    ).rejects.toEqual(expect.objectContaining({ code: "schema_invalid" }));
    expect((await resolveProjectPublication(result.root)).target).toBe(publication.target);
  });

  it("acquires an exclusive operation lock and serializes concurrent callers", async () => {
    const sourceDir = await copyFixture();
    const result = await initializeProject({
      sourceDir,
      project: "demo",
      request: "animation demo",
      surface: "animation-demo",
    });

    const first = await acquireProjectOperationLock(result.root, "owner-a", {
      maxAttempts: 1,
      delayMs: 0,
    });
    const secondPromise = acquireProjectOperationLock(result.root, "owner-b", {
      maxAttempts: 2,
      delayMs: 10,
    });

    await first.release();
    const second = await secondPromise;
    await second.release();
  });

  it("removes a newly-created lock when owner metadata cannot be written", async () => {
    const sourceDir = await copyFixture();
    const result = await initializeProject({
      sourceDir,
      project: "demo",
      request: "animation demo",
      surface: "animation-demo",
    });
    const publication = await resolveProjectPublication(result.root);
    const lockDir = path.join(publication.controlDir, ".demo.operations.lock");
    atomicOpenControl.suffix = ".owner.json.";
    atomicOpenControl.error = new Error("controlled owner metadata failure");
    atomicOpenControl.failOnce = true;

    await expect(
      acquireProjectOperationLock(result.root, "owner-a", { maxAttempts: 1, delayMs: 0 }),
    ).rejects.toThrow("controlled owner metadata failure");
    expect(await exists(lockDir)).toBe(false);

    const next = await acquireProjectOperationLock(result.root, "owner-b", {
      maxAttempts: 1,
      delayMs: 0,
    });
    await next.release();
  });
});

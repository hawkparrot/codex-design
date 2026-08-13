import { mkdir, mkdtemp, readdir, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { writeTextAtomic } from "../../src/fs.js";

const roots: string[] = [];

interface OpenControl {
  implementation?: (
    pathname: string,
    flags: string,
    fallback: () => Promise<Awaited<ReturnType<typeof import("node:fs/promises")["open"]>>>,
  ) => Promise<Awaited<ReturnType<typeof import("node:fs/promises")["open"]>>>;
}

const openControl = vi.hoisted<OpenControl>(() => ({}));

vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  return {
    ...actual,
    open: async (pathname: string, flags: string) => {
      if (openControl.implementation) {
        return openControl.implementation(
          pathname,
          flags,
          async () => actual.open(pathname, flags),
        );
      }
      return actual.open(pathname, flags);
    },
  };
});

afterEach(async () => {
  openControl.implementation = undefined;
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

describe("atomic filesystem writes", () => {
  it("removes its owned temporary file when publication fails", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "codex-design-fs-"));
    roots.push(root);
    const destination = path.join(root, "destination");
    await mkdir(destination);

    await expect(writeTextAtomic(destination, "content")).rejects.toBeDefined();

    expect(await readdir(root)).toEqual(["destination"]);
  });

  it("removes an exclusively opened temporary file after a partial write failure", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "codex-design-fs-"));
    roots.push(root);
    const destination = path.join(root, "destination.txt");
    openControl.implementation = async (_pathname, _flags, fallback) => {
      const handle = await fallback();
      return {
        writeFile: async () => {
          await handle.writeFile("partial", "utf8");
          throw new Error("controlled partial write failure");
        },
        close: async () => handle.close(),
      } as Awaited<ReturnType<typeof import("node:fs/promises")["open"]>>;
    };

    await expect(writeTextAtomic(destination, "complete")).rejects.toThrow(
      "controlled partial write failure",
    );

    expect(await readdir(root)).toEqual([]);
  });
});

import { createHash, randomUUID } from "node:crypto";
import { mkdir, open, readFile, rename, rm, unlink } from "node:fs/promises";
import path from "node:path";

export function sha256(value: string | Uint8Array): string {
  return createHash("sha256").update(value).digest("hex");
}

export async function readJson(pathname: string): Promise<unknown> {
  return JSON.parse(await readFile(pathname, "utf8"));
}

export async function writeTextAtomic(pathname: string, value: string): Promise<void> {
  await mkdir(path.dirname(pathname), { recursive: true });
  const temporary = path.join(
    path.dirname(pathname),
    `.${path.basename(pathname)}.${process.pid}.${randomUUID()}.tmp`,
  );
  let handle: Awaited<ReturnType<typeof open>> | undefined;
  let ownsTemporary = false;
  try {
    handle = await open(temporary, "wx");
    ownsTemporary = true;
    await handle.writeFile(value, "utf8");
    await handle.close();
    handle = undefined;
    await rename(temporary, pathname);
  } catch (error) {
    if (handle) {
      try {
        await handle.close();
      } catch {
        // Cleanup below still owns the temporary pathname.
      }
    }
    if (ownsTemporary) {
      try {
        await unlink(temporary);
      } catch {
        // Never mask the original write or publication error.
      }
    }
    throw error;
  }
}

export async function writeJsonAtomic(pathname: string, value: unknown): Promise<void> {
  await writeTextAtomic(pathname, `${JSON.stringify(value, null, 2)}\n`);
}

export async function removeFileIfPresent(pathname: string): Promise<void> {
  await rm(pathname, { force: true });
}

function sortValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortValue);
  if (value !== null && typeof value === "object") {
    const entries = Object.entries(value as Record<string, unknown>);
    entries.sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0));
    return Object.fromEntries(
      entries.map(([key, nested]) => [key, sortValue(nested)]),
    );
  }
  return value;
}

export function canonicalHash(value: unknown): string {
  return sha256(JSON.stringify(sortValue(value)));
}

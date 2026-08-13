import { randomUUID } from "node:crypto";
import { chmod, lstat, mkdir, open, readFile, rename, rm, unlink } from "node:fs/promises";
import path from "node:path";
import { resolveProjectPublication } from "./project.js";

const SESSION_SCHEMA = "codex-design.workbench-session";
const SESSION_VERSION = 1;

export interface WorkbenchSession {
  schema: typeof SESSION_SCHEMA;
  version: typeof SESSION_VERSION;
  id: string;
  project: string;
  pid: number;
  url: string;
  token: string;
  startedAt: string;
}

export interface SavedWorkbenchSession extends WorkbenchSession {
  path: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parseSession(input: unknown, expectedProject: string): WorkbenchSession | null {
  if (!isRecord(input)) return null;
  if (
    input.schema !== SESSION_SCHEMA
    || input.version !== SESSION_VERSION
    || input.project !== expectedProject
    || typeof input.id !== "string"
    || !/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(input.id)
    || !Number.isSafeInteger(input.pid)
    || (input.pid as number) < 1
    || typeof input.url !== "string"
    || !/^http:\/\/127\.0\.0\.1:\d+\/\?token=/.test(input.url)
    || typeof input.token !== "string"
    || input.token.length < 1
    || input.token.length > 512
    || typeof input.startedAt !== "string"
    || !Number.isFinite(Date.parse(input.startedAt))
  ) return null;
  return input as unknown as WorkbenchSession;
}

async function sessionPath(projectDir: string): Promise<{ path: string; project: string }> {
  const publication = await resolveProjectPublication(projectDir);
  return {
    path: path.join(publication.controlDir, `.${publication.project}.workbench-session.json`),
    project: publication.project,
  };
}

export async function readWorkbenchSession(projectDir: string): Promise<SavedWorkbenchSession | null> {
  const location = await sessionPath(projectDir);
  try {
    const stats = await lstat(location.path);
    if (stats.isSymbolicLink() || !stats.isFile()) return null;
    const parsed = parseSession(JSON.parse(await readFile(location.path, "utf8")), location.project);
    return parsed === null ? null : { ...parsed, path: location.path };
  } catch {
    return null;
  }
}

export async function writeWorkbenchSession(
  projectDir: string,
  input: Omit<WorkbenchSession, "schema" | "version" | "id" | "project" | "pid" | "startedAt"> & {
    id?: string;
    pid?: number;
    startedAt?: string;
  },
): Promise<SavedWorkbenchSession> {
  const location = await sessionPath(projectDir);
  const session: WorkbenchSession = {
    schema: SESSION_SCHEMA,
    version: SESSION_VERSION,
    id: input.id ?? `workbench-${randomUUID()}`,
    project: location.project,
    pid: input.pid ?? process.pid,
    url: input.url,
    token: input.token,
    startedAt: input.startedAt ?? new Date().toISOString(),
  };
  if (parseSession(session, location.project) === null) throw new Error("Invalid Workbench session");
  await mkdir(path.dirname(location.path), { recursive: true });
  const temporary = path.join(
    path.dirname(location.path),
    `.${path.basename(location.path)}.${process.pid}.${randomUUID()}.tmp`,
  );
  let handle: Awaited<ReturnType<typeof open>> | undefined;
  try {
    handle = await open(temporary, "wx", 0o600);
    await handle.writeFile(`${JSON.stringify(session)}\n`, "utf8");
    await handle.close();
    handle = undefined;
    await rename(temporary, location.path);
    await chmod(location.path, 0o600);
  } catch (error) {
    await handle?.close().catch(() => undefined);
    await unlink(temporary).catch(() => undefined);
    throw error;
  }
  return { ...session, path: location.path };
}

export async function removeWorkbenchSession(projectDir: string, id: string): Promise<void> {
  const session = await readWorkbenchSession(projectDir);
  if (session === null || session.id !== id) return;
  await rm(session.path, { force: true });
}

function processAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

export async function findHealthyWorkbenchSession(projectDir: string): Promise<SavedWorkbenchSession | null> {
  const session = await readWorkbenchSession(projectDir);
  if (session === null) return null;
  if (!processAlive(session.pid)) {
    await removeWorkbenchSession(projectDir, session.id);
    return null;
  }
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 1_000);
  try {
    const response = await fetch(session.url, {
      headers: { "x-codex-design-token": session.token },
      signal: controller.signal,
    });
    if (response.ok) return session;
  } catch {
    // A nonresponsive local server is stale for present purposes.
  } finally {
    clearTimeout(timer);
  }
  await removeWorkbenchSession(projectDir, session.id);
  return null;
}

import { randomUUID } from "node:crypto";
import { lstat, mkdir, open, readFile, readdir, rm } from "node:fs/promises";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { CodexDesignError } from "./errors.js";
import { writeJsonAtomic } from "./fs.js";
import { resolveProjectRuntimePaths } from "./project.js";

export type WatcherPurpose = "collaboration" | "verification";

export interface WatcherLease {
  schema: "codex-design.watcher-lease";
  id: string;
  pid: number;
  purpose: WatcherPurpose;
  connectedAt: string;
  expiresAt: string;
}

export interface ReadWatcherOptions {
  now?: () => Date;
  isProcessAlive?: (pid: number) => boolean;
}

export interface WatcherLeaseOptions extends ReadWatcherOptions {
  id?: string;
  pid?: number;
  purpose: WatcherPurpose;
  timeoutMs: number;
}

export interface VerificationWatcherLeaseOptions {
  timeoutMs?: number;
  renewalIntervalMs?: number;
  now?: () => Date;
  writeLeaseAtomic?: (pathname: string, lease: WatcherLease) => Promise<void>;
}

export interface VerificationWatcherLeaseControl {
  enterCommitWindow(): Promise<void>;
}

const WATCHER_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const MIN_TIMEOUT_MS = 100;
const MAX_TIMEOUT_MS = 60_000;
export const VERIFICATION_WATCHER_TIMEOUT_MS = MAX_TIMEOUT_MS;
const VERIFICATION_WATCHER_RENEWAL_INTERVAL_MS = 20_000;

function isErrno(error: unknown, code: string): error is NodeJS.ErrnoException {
  return error instanceof Error && "code" in error && error.code === code;
}

function watcherError(message: string): CodexDesignError {
  return new CodexDesignError("schema_invalid", message);
}

function validDate(now: (() => Date) | undefined): Date {
  const value = now?.() ?? new Date();
  if (!(value instanceof Date) || !Number.isFinite(value.getTime())) {
    throw watcherError("Watcher time is invalid");
  }
  return value;
}

function validateTimeout(timeoutMs: number): void {
  if (
    !Number.isInteger(timeoutMs)
    || timeoutMs < MIN_TIMEOUT_MS
    || timeoutMs > MAX_TIMEOUT_MS
  ) {
    throw watcherError("Watcher timeout must be from 100 to 60000 milliseconds");
  }
}

function validateWatcherId(id: string): void {
  if (!WATCHER_ID.test(id) || id === "." || id === "..") {
    throw watcherError(`Watcher id is invalid: ${id}`);
  }
}

async function ensureRealDirectory(pathname: string): Promise<void> {
  try {
    await mkdir(pathname);
  } catch (error) {
    if (!isErrno(error, "EEXIST")) throw error;
  }
  const stats = await lstat(pathname);
  if (stats.isSymbolicLink() || !stats.isDirectory()) {
    throw watcherError(`Watcher runtime path must be a real directory: ${pathname}`);
  }
}

async function ensureWatcherDirectory(projectDir: string): Promise<string> {
  const runtime = await resolveProjectRuntimePaths(projectDir);
  await ensureRealDirectory(runtime.root);
  await ensureRealDirectory(runtime.watchers);
  return runtime.watchers;
}

function parseWatcherLease(input: unknown): WatcherLease | undefined {
  if (typeof input !== "object" || input === null || Array.isArray(input)) return undefined;
  const value = input as Record<string, unknown>;
  if (
    JSON.stringify(Object.keys(value).sort())
      !== JSON.stringify(["connectedAt", "expiresAt", "id", "pid", "purpose", "schema"])
    || value.schema !== "codex-design.watcher-lease"
    || typeof value.id !== "string"
    || !WATCHER_ID.test(value.id)
    || !Number.isInteger(value.pid)
    || (value.pid as number) <= 0
    || (value.purpose !== "collaboration" && value.purpose !== "verification")
    || typeof value.connectedAt !== "string"
    || typeof value.expiresAt !== "string"
  ) {
    return undefined;
  }
  const connectedAt = Date.parse(value.connectedAt);
  const expiresAt = Date.parse(value.expiresAt);
  if (!Number.isFinite(connectedAt) || !Number.isFinite(expiresAt) || expiresAt <= connectedAt) {
    return undefined;
  }
  return value as unknown as WatcherLease;
}

function localProcessAlive(pid: number): boolean {
  if (pid === process.pid) return true;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    if (isErrno(error, "ESRCH")) return false;
    // EPERM and unfamiliar platform errors do not prove that the process is dead.
    return true;
  }
}

export async function readActiveWatcherLeases(
  projectDir: string,
  options: ReadWatcherOptions = {},
): Promise<WatcherLease[]> {
  const now = validDate(options.now);
  const isProcessAlive = options.isProcessAlive ?? localProcessAlive;
  const runtime = await resolveProjectRuntimePaths(projectDir);
  let rootStats;
  try {
    rootStats = await lstat(runtime.root);
  } catch (error) {
    if (isErrno(error, "ENOENT")) return [];
    throw error;
  }
  if (rootStats.isSymbolicLink() || !rootStats.isDirectory()) {
    throw watcherError(`Watcher runtime path must be a real directory: ${runtime.root}`);
  }
  let watcherStats;
  try {
    watcherStats = await lstat(runtime.watchers);
  } catch (error) {
    if (isErrno(error, "ENOENT")) return [];
    throw error;
  }
  if (watcherStats.isSymbolicLink() || !watcherStats.isDirectory()) {
    throw watcherError(`Watcher runtime path must be a real directory: ${runtime.watchers}`);
  }

  const output: WatcherLease[] = [];
  for (const name of (await readdir(runtime.watchers)).sort()) {
    const pathname = path.join(runtime.watchers, name);
    try {
      const stats = await lstat(pathname);
      if (stats.isSymbolicLink() || !stats.isFile()) continue;
      const lease = parseWatcherLease(JSON.parse(await readFile(pathname, "utf8")));
      if (
        lease === undefined
        || name !== `${lease.id}.json`
        || Date.parse(lease.expiresAt) <= now.getTime()
        || !isProcessAlive(lease.pid)
      ) {
        continue;
      }
      output.push(lease);
    } catch {
      // Runtime presence is advisory. Malformed or concurrently removed entries are ignored read-only.
    }
  }
  return output.sort((left, right) => left.id.localeCompare(right.id));
}

export async function withWatcherLease<T>(
  projectDir: string,
  options: WatcherLeaseOptions,
  callback: (lease: WatcherLease) => Promise<T>,
): Promise<T> {
  validateTimeout(options.timeoutMs);
  if (options.purpose !== "collaboration" && options.purpose !== "verification") {
    throw watcherError(`Watcher purpose is invalid: ${String(options.purpose)}`);
  }
  const id = options.id ?? randomUUID();
  validateWatcherId(id);
  const pid = options.pid ?? process.pid;
  if (!Number.isInteger(pid) || pid <= 0) throw watcherError("Watcher pid is invalid");
  const connected = validDate(options.now);
  const lease: WatcherLease = {
    schema: "codex-design.watcher-lease",
    id,
    pid,
    purpose: options.purpose,
    connectedAt: connected.toISOString(),
    expiresAt: new Date(connected.getTime() + options.timeoutMs).toISOString(),
  };
  const watchers = await ensureWatcherDirectory(projectDir);
  const leasePath = path.join(watchers, `${id}.json`);
  let handle;
  let created = false;
  try {
    handle = await open(leasePath, "wx", 0o600);
    created = true;
    await handle.writeFile(`${JSON.stringify(lease, null, 2)}\n`, "utf8");
    await handle.close();
    handle = undefined;
  } catch (error) {
    await handle?.close().catch(() => undefined);
    if (created) await rm(leasePath, { force: true }).catch(() => undefined);
    if (isErrno(error, "EEXIST")) {
      throw new CodexDesignError("revision_conflict", `Watcher lease already exists: ${id}`);
    }
    throw error;
  }

  try {
    return await callback(lease);
  } finally {
    await rm(leasePath, { force: true }).catch(() => undefined);
  }
}

export async function withVerificationWatcherLease<T>(
  projectDir: string,
  callback: (
    lease: WatcherLease,
    control: VerificationWatcherLeaseControl,
  ) => Promise<T>,
  options: VerificationWatcherLeaseOptions = {},
): Promise<T> {
  const timeoutMs = options.timeoutMs ?? VERIFICATION_WATCHER_TIMEOUT_MS;
  const renewalIntervalMs = options.renewalIntervalMs
    ?? VERIFICATION_WATCHER_RENEWAL_INTERVAL_MS;
  validateTimeout(timeoutMs);
  if (
    !Number.isInteger(renewalIntervalMs)
    || renewalIntervalMs < 10
    || renewalIntervalMs >= timeoutMs
  ) {
    throw watcherError("Verification watcher renewal interval must be from 10 milliseconds to less than its timeout");
  }

  return withWatcherLease(projectDir, {
    purpose: "verification",
    timeoutMs,
    ...(options.now === undefined ? {} : { now: options.now }),
  }, async (lease) => {
    const runtime = await resolveProjectRuntimePaths(projectDir);
    const leasePath = path.join(runtime.watchers, `${lease.id}.json`);
    const writeLeaseAtomic = options.writeLeaseAtomic ?? writeJsonAtomic;
    const renewalController = new AbortController();
    let renewalFailure: unknown;
    const renewalTask = (async () => {
      while (!renewalController.signal.aborted) {
        try {
          await delay(renewalIntervalMs, undefined, { signal: renewalController.signal });
        } catch (error) {
          if (renewalController.signal.aborted) return;
          renewalFailure = error;
          return;
        }
        if (renewalController.signal.aborted) return;
        try {
          const renewedAt = validDate(options.now);
          const renewedLease: WatcherLease = {
            ...lease,
            expiresAt: new Date(renewedAt.getTime() + timeoutMs).toISOString(),
          };
          await writeLeaseAtomic(leasePath, renewedLease);
          lease.expiresAt = renewedLease.expiresAt;
        } catch (error) {
          renewalFailure = error;
          return;
        }
      }
    })();

    const renewalError = (error: unknown): CodexDesignError => new CodexDesignError(
      "verification_failed",
      `Verification watcher lease renewal failed: ${error instanceof Error ? error.message : String(error)}`,
    );
    let commitWindow: Promise<void> | undefined;
    const control: VerificationWatcherLeaseControl = {
      enterCommitWindow: () => {
        commitWindow ??= (async () => {
          renewalController.abort();
          await renewalTask;
          if (renewalFailure !== undefined) {
            const failure = renewalFailure;
            renewalFailure = undefined;
            throw renewalError(failure);
          }
          const refreshedAt = validDate(options.now);
          const refreshedLease: WatcherLease = {
            ...lease,
            expiresAt: new Date(refreshedAt.getTime() + timeoutMs).toISOString(),
          };
          try {
            await writeLeaseAtomic(leasePath, refreshedLease);
          } catch (error) {
            throw renewalError(error);
          }
          lease.expiresAt = refreshedLease.expiresAt;
        })();
        return commitWindow;
      },
    };

    let callbackResult: T | undefined;
    let callbackFailure: unknown;
    try {
      callbackResult = await callback(lease, control);
    } catch (error) {
      callbackFailure = error;
    } finally {
      renewalController.abort();
      await renewalTask;
    }

    if (callbackFailure !== undefined && renewalFailure !== undefined) {
      throw new AggregateError(
        [callbackFailure, renewalError(renewalFailure)],
        "Verification callback and watcher lease renewal both failed",
      );
    }
    if (callbackFailure !== undefined) throw callbackFailure;
    if (renewalFailure !== undefined) {
      throw renewalError(renewalFailure);
    }
    return callbackResult as T;
  });
}

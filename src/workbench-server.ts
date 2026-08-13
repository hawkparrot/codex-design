import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { Socket } from "node:net";
import { lstat, readFile, realpath } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { CodexDesignError } from "./errors.js";
import { readJson } from "./fs.js";
import {
  createVerificationIntent,
  diffWorkbenchEventDigests,
  readCollaborationStatus,
  workbenchEventDigest,
  type WorkbenchEventDigest,
  type WorkbenchEventType,
} from "./collaboration.js";
import {
  assertProjectReady,
  getProjectPaths,
  resolveProjectPublication,
  validatePublicationObject,
  type ResolvedProjectPublication,
} from "./project.js";
import { applyOperation } from "./operations.js";
import { validateDesign } from "./schema.js";
import {
  createGenerateRequest,
  getGenerateReadiness,
  readTargetBaseline,
} from "./workspace.js";

const MAX_JSON_BYTES = 64 * 1024;
const EVENT_SCAN_MS = 250;
const EVENT_HEARTBEAT_MS = 15_000;
const LOOPBACK_HOST = "127.0.0.1";
const ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
const WORKBENCH_ROOT = fileURLToPath(new URL("../workbench/", import.meta.url));

const API_CSP = "default-src 'none'; frame-ancestors 'none'; base-uri 'none'";
const WORKBENCH_CSP = [
  "default-src 'self'",
  "script-src 'self'",
  "style-src 'self'",
  "img-src 'self' data:",
  "font-src 'self' data:",
  "connect-src 'self'",
  "frame-src 'self'",
  "object-src 'none'",
  "base-uri 'none'",
  "frame-ancestors 'none'",
].join("; ");
const CANVAS_CSP = [
  "default-src 'self'",
  "script-src 'self' 'unsafe-inline'",
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data:",
  "font-src 'self' data:",
  "media-src 'self' data:",
  "connect-src 'none'",
  "frame-src 'none'",
  "object-src 'none'",
  "base-uri 'self'",
  "frame-ancestors 'self'",
].join("; ");

const MIME_TYPES: ReadonlyMap<string, string> = new Map([
  [".html", "text/html; charset=utf-8"],
  [".css", "text/css; charset=utf-8"],
  [".js", "text/javascript; charset=utf-8"],
  [".json", "application/json; charset=utf-8"],
  [".svg", "image/svg+xml"],
  [".png", "image/png"],
  [".webp", "image/webp"],
  [".jpg", "image/jpeg"],
  [".jpeg", "image/jpeg"],
  [".woff2", "font/woff2"],
]);

class HttpError extends Error {
  constructor(
    readonly status: number,
    message: string,
    readonly code = "http_error",
    readonly allow?: string,
  ) {
    super(message);
  }
}

export interface StartWorkbenchServerOptions {
  projectDir: string;
  port: number;
  host?: string;
  token?: string;
  pinPublication?: boolean | ResolvedProjectPublication;
}

export interface WorkbenchServer {
  url: string;
  origin: string;
  port: number;
  token: string;
  close(): Promise<void>;
}

export interface WorkbenchServerEventDiagnostics {
  clients: number;
  scanTimerActive: boolean;
  heartbeatTimerActive: boolean;
  provisionalConnections: number;
  epoch: number;
}

export interface WorkbenchServerInternalDependencies {
  beforeEventSnapshot?(phase: "connect" | "scan"): Promise<void>;
  onEventDiagnostics?(state: WorkbenchServerEventDiagnostics): void;
}

export interface WorkbenchEventResponse {
  destroyed: boolean;
  writableEnded: boolean;
  write(chunk: string): boolean;
  end(): void;
  once(event: "drain" | "error" | "close", listener: () => void): unknown;
  removeListener(event: "drain" | "error" | "close", listener: () => void): unknown;
}

export interface WorkbenchEventClientInternal {
  connected(): void;
  send(event: WorkbenchEventType, revision: number): void;
  heartbeat(now: number): void;
  close(): void;
  diagnostics(): { blocked: boolean; pending: number; closed: boolean };
}

export function createWorkbenchEventClientInternal(
  response: WorkbenchEventResponse,
  nextEventId: () => number,
  onClose: () => void = () => undefined,
): WorkbenchEventClientInternal {
  let closed = false;
  let blocked = false;
  let blockedCount = 0;
  const pending = new Map<WorkbenchEventType, number>();
  const order: readonly WorkbenchEventType[] = [
    "revision-changed",
    "feedback-changed",
    "directions-changed",
    "watcher-changed",
    "verification-changed",
    "handoff-changed",
  ];
  const finish = (endResponse: boolean) => {
    if (closed) return;
    closed = true;
    blocked = false;
    pending.clear();
    response.removeListener("drain", onDrain);
    response.removeListener("error", onTransportClose);
    response.removeListener("close", onTransportClose);
    if (endResponse && !response.destroyed && !response.writableEnded) response.end();
    onClose();
  };
  const markBlocked = () => {
    blocked = true;
    blockedCount += 1;
    if (blockedCount >= 2) {
      finish(true);
      return;
    }
    response.once("drain", onDrain);
  };
  const write = (chunk: string): boolean => {
    if (closed || response.destroyed || response.writableEnded) {
      finish(false);
      return false;
    }
    if (!response.write(chunk)) {
      markBlocked();
      return false;
    }
    return true;
  };
  function onDrain() {
    if (closed) return;
    blocked = false;
    for (const event of order) {
      const revision = pending.get(event);
      if (revision === undefined) continue;
      pending.delete(event);
      const message = `id: ${nextEventId()}\nevent: ${event}\ndata: ${JSON.stringify({ revision })}\n\n`;
      if (!write(message)) return;
    }
  }
  function onTransportClose() {
    finish(false);
  }
  response.once("error", onTransportClose);
  response.once("close", onTransportClose);
  return {
    connected() {
      if (!closed && !blocked) write(": connected\n\n");
    },
    send(event, revision) {
      if (closed) return;
      if (blocked) {
        pending.set(event, Math.max(pending.get(event) ?? 0, revision));
        return;
      }
      write(`id: ${nextEventId()}\nevent: ${event}\ndata: ${JSON.stringify({ revision })}\n\n`);
    },
    heartbeat(now) {
      if (!closed && !blocked) write(`: heartbeat ${now}\n\n`);
    },
    close: () => finish(true),
    diagnostics: () => ({ blocked, pending: pending.size, closed }),
  };
}

function commonHeaders(csp: string): Record<string, string> {
  return {
    "cache-control": "no-store",
    "content-security-policy": csp,
    "referrer-policy": "no-referrer",
    "x-content-type-options": "nosniff",
  };
}

function sendJson(
  response: ServerResponse,
  status: number,
  value: unknown,
  extraHeaders: Record<string, string> = {},
): void {
  response.writeHead(status, {
    ...commonHeaders(API_CSP),
    "content-type": "application/json; charset=utf-8",
    ...extraHeaders,
  });
  response.end(`${JSON.stringify(value)}\n`);
}

function sendError(response: ServerResponse, error: unknown): void {
  if (response.destroyed || response.writableEnded) return;
  if (response.headersSent) {
    response.end();
    return;
  }
  if (error instanceof HttpError) {
    sendJson(
      response,
      error.status,
      { error: error.code, message: error.message },
      error.allow ? { allow: error.allow } : {},
    );
    return;
  }
  if (error instanceof CodexDesignError) {
    const status = error.code === "revision_conflict" || error.code === "op_id_conflict"
      ? 409
      : error.code === "target_drift" || error.code === "verification_failed"
        ? 412
        : error.code === "project_not_found"
          ? 404
          : 422;
    sendJson(response, status, { error: error.code, message: error.message });
    return;
  }
  sendJson(response, 500, { error: "internal_error", message: "Workbench request failed" });
}

function cookieValue(request: IncomingMessage, name: string): string | undefined {
  const cookie = request.headers.cookie?.split(";").map((entry) => entry.trim())
    .find((entry) => entry.startsWith(`${name}=`));
  if (!cookie) return undefined;
  try {
    return decodeURIComponent(cookie.slice(name.length + 1));
  } catch {
    return undefined;
  }
}

function readToken(request: IncomingMessage, url: URL, pathname: string): string | undefined {
  const query = url.searchParams.get("token");
  if (query !== null) return query;
  const header = request.headers["x-codex-design-token"];
  if (header !== undefined) return Array.isArray(header) ? header[0] : header;
  if (pathname === "/" || pathname === "/index.html" || pathname === "/api/events") {
    return cookieValue(request, "cxd_workbench_session");
  }
  if (pathname.startsWith("/canvas/")) {
    return cookieValue(request, "cxd_canvas_session");
  }
  return undefined;
}

function tokenMatches(actual: string | undefined, expected: string): boolean {
  if (actual === undefined) return false;
  const actualBytes = Buffer.from(actual);
  const expectedBytes = Buffer.from(expected);
  return actualBytes.length === expectedBytes.length && timingSafeEqual(actualBytes, expectedBytes);
}

function requireToken(request: IncomingMessage, url: URL, pathname: string, token: string): void {
  if (!tokenMatches(readToken(request, url, pathname), token)) {
    throw new HttpError(401, "A valid Workbench session token is required", "unauthorized");
  }
}

function requireSameOrigin(request: IncomingMessage, origin: string): void {
  if (request.headers.origin !== origin) {
    throw new HttpError(403, "Workbench mutations require the exact same Origin", "forbidden");
  }
}

async function readJsonBody(request: IncomingMessage): Promise<unknown> {
  if (request.headers["content-type"]?.split(";", 1)[0]?.trim().toLowerCase() !== "application/json") {
    throw new HttpError(415, "Workbench mutations require application/json", "unsupported_media_type");
  }
  const declared = Number(request.headers["content-length"] ?? 0);
  if (Number.isFinite(declared) && declared > MAX_JSON_BYTES) {
    request.resume();
    throw new HttpError(413, "Workbench JSON body exceeds 64 KiB", "body_too_large");
  }
  const chunks: Buffer[] = [];
  let total = 0;
  let oversized = false;
  for await (const chunk of request) {
    const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += bytes.length;
    if (total > MAX_JSON_BYTES) {
      oversized = true;
      chunks.length = 0;
    } else if (!oversized) {
      chunks.push(bytes);
    }
  }
  if (oversized) throw new HttpError(413, "Workbench JSON body exceeds 64 KiB", "body_too_large");
  try {
    return JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    throw new HttpError(400, "Workbench JSON body is invalid", "invalid_json");
  }
}

function record(input: unknown, label: string): Record<string, unknown> {
  if (typeof input !== "object" || input === null || Array.isArray(input)) {
    throw new CodexDesignError("schema_invalid", `${label} must be an object`);
  }
  return input as Record<string, unknown>;
}

function exactKeys(input: Record<string, unknown>, expected: string[], label: string): void {
  if (JSON.stringify(Object.keys(input).sort()) !== JSON.stringify([...expected].sort())) {
    throw new CodexDesignError("schema_invalid", `${label} fields are invalid`);
  }
}

function requiredId(value: unknown, label: string): string {
  if (typeof value !== "string" || !ID_PATTERN.test(value)) {
    throw new CodexDesignError("schema_invalid", `${label} must be a safe id`);
  }
  return value;
}

function requiredRevision(value: unknown): number {
  if (!Number.isInteger(value) || (value as number) < 0) {
    throw new CodexDesignError("schema_invalid", "baseRevision must be a non-negative integer");
  }
  return value as number;
}

async function readWebDesign(projectDir: string, publicationRoot?: string) {
  const paths = publicationRoot === undefined
    ? await assertProjectReady(projectDir)
    : getProjectPaths(publicationRoot);
  const design = validateDesign(await readJson(paths.design));
  if (design.surface !== "web/app") {
    throw new CodexDesignError("unsupported_surface", `Workbench cannot serve ${design.surface}`);
  }
  return design;
}

async function currentState(projectDir: string, origin: string, token: string): Promise<unknown> {
  for (let attempt = 0; attempt < 4; attempt += 1) {
    const before = await resolveProjectPublication(projectDir);
    await validatePublicationObject(before.objectDir, before.project);
    const design = await readWebDesign(projectDir, before.objectDir);
    const selected = design.workspace.directions.find(
      ({ id }) => id === design.workspace.selectedDirectionId,
    );
    if (!selected) throw new CodexDesignError("schema_invalid", "Selected direction is missing");
    const [generateReadiness, collaboration] = await Promise.all([
      getGenerateReadiness(projectDir),
      readCollaborationStatus(projectDir),
    ]);
    const after = await resolveProjectPublication(projectDir);
    if (before.objectDir !== after.objectDir || collaboration.revision !== design.meta.revision) continue;
    return {
      project: design.meta.project,
      revision: design.meta.revision,
      surface: design.surface,
      selectedDirectionId: design.workspace.selectedDirectionId,
      directions: design.workspace.directions,
      comments: design.workspace.comments,
      snapshots: design.workspace.snapshots,
      generation: design.workspace.generation,
      generateReadiness,
      collaboration,
      verification: design.verification,
      canvas: {
        directionId: selected.id,
        artifactHash: selected.artifactHash,
        url: `${origin}/canvas/${encodeURIComponent(selected.id)}/canvas.html?artifact=${selected.artifactHash}`,
      },
    };
  }
  throw new CodexDesignError(
    "revision_conflict",
    "Workbench state changed repeatedly during authoritative refresh",
  );
}

interface WorkbenchEventSnapshot {
  revision: number;
  digest: WorkbenchEventDigest;
}

async function readWorkbenchEventSnapshot(projectDir: string): Promise<WorkbenchEventSnapshot> {
  for (let attempt = 0; attempt < 4; attempt += 1) {
    const before = await resolveProjectPublication(projectDir);
    await validatePublicationObject(before.objectDir, before.project);
    const paths = getProjectPaths(before.objectDir);
    const design = validateDesign(await readJson(paths.design));
    if (design.surface !== "web/app") {
      throw new CodexDesignError("unsupported_surface", `Workbench cannot serve ${design.surface}`);
    }
    const status = await readCollaborationStatus(projectDir);
    const after = await resolveProjectPublication(projectDir);
    if (before.objectDir !== after.objectDir || status.revision !== design.meta.revision) continue;
    return {
      revision: status.revision,
      digest: workbenchEventDigest(status, design.workspace.directions),
    };
  }
  throw new CodexDesignError(
    "revision_conflict",
    "Workbench event state changed repeatedly during authoritative refresh",
  );
}

function safeRelativePath(value: string): string {
  const segments = value.split("/");
  if (
    value.length === 0
    || path.posix.isAbsolute(value)
    || segments.some((segment) => !/^[A-Za-z0-9._-]+$/.test(segment) || segment === "." || segment === "..")
  ) {
    throw new HttpError(403, "Static path escapes its allowed root", "forbidden");
  }
  return segments.join("/");
}

async function confinedFile(root: string, relative: string): Promise<{ bytes: Buffer; mime: string }> {
  const safe = safeRelativePath(relative);
  const extension = path.extname(safe).toLowerCase();
  const mime = MIME_TYPES.get(extension);
  if (!mime) throw new HttpError(404, "Static resource type is not served", "not_found");
  let canonicalRoot: string;
  let candidate: string;
  try {
    canonicalRoot = await realpath(root);
    candidate = await realpath(path.join(canonicalRoot, ...safe.split("/")));
  } catch {
    throw new HttpError(404, "Static resource not found", "not_found");
  }
  if (candidate !== canonicalRoot && !candidate.startsWith(`${canonicalRoot}${path.sep}`)) {
    throw new HttpError(403, "Static resource escapes its allowed root", "forbidden");
  }
  const stats = await lstat(candidate);
  if (!stats.isFile() || stats.isSymbolicLink()) {
    throw new HttpError(404, "Static resource not found", "not_found");
  }
  return { bytes: await readFile(candidate), mime };
}

function sendFile(
  response: ServerResponse,
  file: { bytes: Buffer; mime: string },
  csp: string,
): void {
  response.writeHead(200, {
    ...commonHeaders(csp),
    "content-length": String(file.bytes.length),
    "content-type": file.mime,
  });
  response.end(file.bytes);
}

function canvasAssetCapability(
  token: string,
  project: string,
  directionId: string,
  sourceHash: string,
): string {
  return createHmac("sha256", token)
    .update(`${project}\0${directionId}\0${sourceHash}`)
    .digest("hex");
}

async function serveCanvas(
  projectDir: string,
  pathname: string,
  response: ServerResponse,
  token: string,
  publicationRoot?: string,
): Promise<boolean> {
  const canvasMatch = /^\/canvas\/([A-Za-z0-9][A-Za-z0-9._-]*)\/canvas\.html$/.exec(pathname);
  const sourceMatch = /^\/canvas\/([A-Za-z0-9][A-Za-z0-9._-]*)\/source\/(.+)$/.exec(pathname);
  if (!canvasMatch && !sourceMatch) return false;
  const directionId = (canvasMatch?.[1] ?? sourceMatch?.[1])!;
  const paths = getProjectPaths(
    publicationRoot ?? (await resolveProjectPublication(projectDir)).objectDir,
  );
  const design = validateDesign(await readJson(paths.design));
  if (design.surface !== "web/app") {
    throw new CodexDesignError("unsupported_surface", `Workbench cannot serve ${design.surface}`);
  }
  const direction = design.workspace.directions.find(({ id }) => id === directionId);
  if (!direction) throw new HttpError(404, "Direction not found", "not_found");
  if (canvasMatch) {
    const file = await confinedFile(paths.root, direction.artifactPath);
    const assetCapability = canvasAssetCapability(
      token,
      design.meta.project,
      direction.id,
      direction.sourceHash,
    );
    const html = file.bytes.toString("utf8");
    if (!html.includes('<base href="./source/">')) {
      throw new CodexDesignError("schema_invalid", "Canvas is missing its local source base");
    }
    const runtimeMarker = '<script data-cxd-runtime="web-app">';
    if (!html.includes(runtimeMarker)) {
      throw new CodexDesignError("schema_invalid", "Canvas is missing its local bridge runtime");
    }
    sendFile(response, {
      mime: file.mime,
      bytes: Buffer.from(html
        .replace(
          '<base href="./source/">',
          `<base href="/canvas-assets/${assetCapability}/${direction.id}/">`,
        )
        .replace(
          runtimeMarker,
          `${runtimeMarker.slice(0, -1)} data-cxd-project-revision="${design.meta.revision}" data-cxd-direction-revision="${direction.revision}">`,
        )),
    }, CANVAS_CSP);
    return true;
  }
  const sourceRelative = safeRelativePath(sourceMatch![2]!);
  const sourceRoot = path.posix.dirname(direction.sourcePath);
  sendFile(
    response,
    await confinedFile(paths.root, path.posix.join(sourceRoot, sourceRelative)),
    CANVAS_CSP,
  );
  return true;
}

async function serveCanvasAsset(
  projectDir: string,
  pathname: string,
  response: ServerResponse,
  token: string,
  publicationRoot?: string,
): Promise<boolean> {
  const match = /^\/canvas-assets\/([a-f0-9]{64})\/([A-Za-z0-9][A-Za-z0-9._-]*)\/(.+)$/.exec(pathname);
  if (!match) return false;
  const [, providedCapability, directionId, rawRelative] = match;
  const paths = getProjectPaths(
    publicationRoot ?? (await resolveProjectPublication(projectDir)).objectDir,
  );
  const design = validateDesign(await readJson(paths.design));
  if (design.surface !== "web/app") {
    throw new CodexDesignError("unsupported_surface", `Workbench cannot serve ${design.surface}`);
  }
  const direction = design.workspace.directions.find(({ id }) => id === directionId);
  if (!direction) throw new HttpError(404, "Direction not found", "not_found");
  const expectedCapability = canvasAssetCapability(
    token,
    design.meta.project,
    direction.id,
    direction.sourceHash,
  );
  if (!tokenMatches(providedCapability, expectedCapability)) {
    throw new HttpError(403, "Canvas asset capability is invalid", "forbidden");
  }
  const relative = safeRelativePath(rawRelative!);
  const sourceRoot = path.posix.dirname(direction.sourcePath);
  sendFile(
    response,
    await confinedFile(paths.root, path.posix.join(sourceRoot, relative)),
    CANVAS_CSP,
  );
  return true;
}

function escapeHtmlAttribute(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll('"', "&quot;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;");
}

async function serveWorkbenchAsset(
  pathname: string,
  response: ServerResponse,
  sessionToken?: string,
): Promise<boolean> {
  const assets = new Map([
    ["/", "index.html"],
    ["/index.html", "index.html"],
    ["/styles.css", "styles.css"],
    ["/app.js", "app.js"],
  ]);
  const relative = assets.get(pathname);
  if (!relative) return false;
  const file = await confinedFile(WORKBENCH_ROOT, relative);
  if (relative === "index.html" && sessionToken !== undefined) {
    const html = file.bytes.toString("utf8");
    const marker = '<meta name="cxd-session" content="">';
    if (!html.includes(marker)) {
      throw new CodexDesignError("schema_invalid", "Workbench index lacks its session marker");
    }
    sendFile(response, {
      mime: file.mime,
      bytes: Buffer.from(html.replace(
        marker,
        `<meta name="cxd-session" content="${escapeHtmlAttribute(sessionToken)}">`,
      )),
    }, WORKBENCH_CSP);
    return true;
  }
  sendFile(response, file, WORKBENCH_CSP);
  return true;
}

async function applyMutation(projectDir: string, pathname: string, body: unknown): Promise<unknown> {
  const userBoundary = { actor: "user" as const };
  if (pathname === "/api/verification-intent") {
    const input = record(body, "verification intent request");
    exactKeys(input, ["id", "baseRevision"], "verification intent request");
    requiredId(input.id, "id");
    return createVerificationIntent(projectDir, {
      baseRevision: requiredRevision(input.baseRevision),
    });
  }
  if (pathname === "/api/operations") return applyOperation(projectDir, body, userBoundary);
  if (pathname === "/api/comments") {
    const input = record(body, "comment operation");
    if (
      input.op !== "addComment"
      && input.op !== "resolveComment"
      && input.op !== "reopenComment"
    ) {
      throw new CodexDesignError("schema_invalid", "comments API accepts only comment operations");
    }
    return applyOperation(projectDir, input, userBoundary);
  }
  if (pathname === "/api/select-direction") {
    const input = record(body, "select direction request");
    exactKeys(input, ["id", "directionId", "baseRevision"], "select direction request");
    return applyOperation(projectDir, {
      id: requiredId(input.id, "id"),
      op: "selectDirection",
      target: requiredId(input.directionId, "directionId"),
      expectedChange: "Select one isolated design direction",
      verification: { regions: ["full-stage"], viewports: ["desktop", "mobile"] },
      baseRevision: requiredRevision(input.baseRevision),
    }, userBoundary);
  }
  if (pathname === "/api/snapshots") {
    const input = record(body, "snapshot request");
    exactKeys(input, ["id", "label", "baseRevision"], "snapshot request");
    if (typeof input.label !== "string" || input.label.trim().length === 0) {
      throw new CodexDesignError("schema_invalid", "snapshot label is required");
    }
    const design = await readWebDesign(projectDir);
    return applyOperation(projectDir, {
      id: requiredId(input.id, "id"),
      op: "createSnapshot",
      target: design.workspace.selectedDirectionId,
      label: input.label.trim(),
      expectedChange: `Create immutable snapshot: ${input.label.trim()}`,
      verification: { regions: ["full-stage"], viewports: ["desktop", "mobile"] },
      baseRevision: requiredRevision(input.baseRevision),
    }, userBoundary);
  }
  if (pathname === "/api/rollback") {
    const input = record(body, "rollback request");
    exactKeys(input, ["id", "snapshotId", "baseRevision"], "rollback request");
    const snapshotId = requiredId(input.snapshotId, "snapshotId");
    return applyOperation(projectDir, {
      id: requiredId(input.id, "id"),
      op: "rollbackSnapshot",
      target: snapshotId,
      expectedChange: `Restore ${snapshotId} as a new revision`,
      verification: { regions: ["full-stage"], viewports: ["desktop", "mobile"] },
      baseRevision: requiredRevision(input.baseRevision),
    }, userBoundary);
  }
  if (pathname === "/api/generate-request") {
    const input = record(body, "generate request");
    exactKeys(input, ["id", "baseRevision"], "generate request");
    requiredId(input.id, "id");
    const baseline = await readTargetBaseline(projectDir);
    return createGenerateRequest(projectDir, {
      targetPath: baseline.targetPath,
      baseRevision: requiredRevision(input.baseRevision),
    });
  }
  throw new HttpError(404, "API route not found", "not_found");
}

const MUTATION_PATHS = new Set([
  "/api/verification-intent",
  "/api/select-direction",
  "/api/comments",
  "/api/operations",
  "/api/snapshots",
  "/api/rollback",
  "/api/generate-request",
]);

export async function startWorkbenchServer(
  options: StartWorkbenchServerOptions,
): Promise<WorkbenchServer> {
  return startWorkbenchServerInternal(options);
}

export async function startWorkbenchServerInternal(
  options: StartWorkbenchServerOptions,
  dependencies: WorkbenchServerInternalDependencies = {},
): Promise<WorkbenchServer> {
  const host = options.host ?? LOOPBACK_HOST;
  if (host !== LOOPBACK_HOST) {
    throw new CodexDesignError("schema_invalid", "Workbench server must bind 127.0.0.1");
  }
  if (!Number.isInteger(options.port) || options.port < 0 || options.port > 65_535) {
    throw new CodexDesignError("schema_invalid", "Workbench port must be an integer from 0 to 65535");
  }
  const token = options.token ?? randomBytes(32).toString("hex");
  if (token.length === 0 || token.length > 512 || /[\u0000-\u001f\u007f]/.test(token)) {
    throw new CodexDesignError("schema_invalid", "Workbench token is invalid");
  }
  let pinnedPublication: ResolvedProjectPublication | undefined;
  if (options.pinPublication) {
    pinnedPublication = options.pinPublication === true
      ? await resolveProjectPublication(options.projectDir)
      : options.pinPublication;
    if (
      pinnedPublication.requested !== path.resolve(options.projectDir)
      || pinnedPublication.controlDir !== path.dirname(path.resolve(options.projectDir))
      || pinnedPublication.project !== path.basename(path.resolve(options.projectDir))
      || pinnedPublication.target !== path.basename(pinnedPublication.objectDir)
      || path.dirname(await realpath(pinnedPublication.objectDir)) !== await realpath(pinnedPublication.controlDir)
    ) {
      throw new CodexDesignError("schema_invalid", "Pinned Workbench publication is invalid");
    }
    await validatePublicationObject(pinnedPublication.objectDir, pinnedPublication.project);
  }
  await readWebDesign(options.projectDir, pinnedPublication?.objectDir);

  let origin = "";
  const sockets = new Set<Socket>();
  const eventClients = new Set<{
    request: IncomingMessage;
    response: ServerResponse;
    transport: WorkbenchEventClientInternal;
    close: () => void;
  }>();
  let eventCounter = 0;
  let eventDigest: WorkbenchEventDigest | undefined;
  let eventScanTimer: NodeJS.Timeout | undefined;
  let eventHeartbeatTimer: NodeJS.Timeout | undefined;
  let eventScanActive = false;
  let eventEpoch = 0;
  let closing = false;
  let provisionalConnections = 0;

  const reportEventDiagnostics = () => dependencies.onEventDiagnostics?.({
    clients: eventClients.size,
    scanTimerActive: eventScanTimer !== undefined,
    heartbeatTimerActive: eventHeartbeatTimer !== undefined,
    provisionalConnections,
    epoch: eventEpoch,
  });

  const clearEventTimers = () => {
    if (eventScanTimer !== undefined) clearInterval(eventScanTimer);
    if (eventHeartbeatTimer !== undefined) clearInterval(eventHeartbeatTimer);
    eventScanTimer = undefined;
    eventHeartbeatTimer = undefined;
    reportEventDiagnostics();
  };
  const stopEventClient = (client: {
    request: IncomingMessage;
    response: ServerResponse;
    transport: WorkbenchEventClientInternal;
    close: () => void;
  }) => {
    if (!eventClients.delete(client)) return;
    client.request.removeListener("aborted", client.close);
    client.request.removeListener("close", client.close);
    if (eventClients.size === 0) {
      clearEventTimers();
      eventDigest = undefined;
      eventEpoch += 1;
    }
    reportEventDiagnostics();
  };
  const emitEvent = (event: WorkbenchEventType, revision: number) => {
    for (const client of [...eventClients]) {
      if (client.response.destroyed || client.response.writableEnded) {
        client.close();
        continue;
      }
      client.transport.send(event, revision);
    }
  };
  const scanEvents = async () => {
    if (closing || eventClients.size === 0 || eventScanActive) return;
    eventScanActive = true;
    const epoch = eventEpoch;
    try {
      await dependencies.beforeEventSnapshot?.("scan");
      const current = await readWorkbenchEventSnapshot(options.projectDir);
      if (closing || eventClients.size === 0 || eventEpoch !== epoch) return;
      if (eventDigest === undefined) {
        eventDigest = current.digest;
        return;
      }
      const changes = diffWorkbenchEventDigests(eventDigest, current.digest);
      eventDigest = current.digest;
      for (const event of changes) emitEvent(event, current.revision);
    } catch {
      // SSE is only an invalidation transport. A later scan or /api/state remains authoritative.
    } finally {
      eventScanActive = false;
    }
  };
  const startEventTimers = () => {
    if (eventScanTimer !== undefined || eventClients.size === 0) return;
    eventScanTimer = setInterval(() => void scanEvents(), EVENT_SCAN_MS);
    eventScanTimer.unref();
    eventHeartbeatTimer = setInterval(() => {
      for (const client of [...eventClients]) {
        if (client.response.destroyed || client.response.writableEnded) {
          client.close();
          continue;
        }
        client.transport.heartbeat(Date.now());
      }
    }, EVENT_HEARTBEAT_MS);
    eventHeartbeatTimer.unref();
    reportEventDiagnostics();
  };
  const connectEventClient = async (request: IncomingMessage, response: ServerResponse) => {
    let disconnected = request.aborted || request.destroyed || response.destroyed || response.writableEnded;
    let provisionalActive = true;
    provisionalConnections += 1;
    reportEventDiagnostics();
    const cleanupProvisional = () => {
      if (!provisionalActive) return;
      provisionalActive = false;
      request.removeListener("aborted", onProvisionalDisconnect);
      request.removeListener("close", onProvisionalDisconnect);
      response.removeListener("error", onProvisionalDisconnect);
      response.removeListener("close", onProvisionalDisconnect);
      provisionalConnections -= 1;
      reportEventDiagnostics();
    };
    function onProvisionalDisconnect() {
      disconnected = true;
      cleanupProvisional();
    }
    request.once("aborted", onProvisionalDisconnect);
    request.once("close", onProvisionalDisconnect);
    response.once("error", onProvisionalDisconnect);
    response.once("close", onProvisionalDisconnect);
    let initial: WorkbenchEventSnapshot;
    try {
      await dependencies.beforeEventSnapshot?.("connect");
      initial = await readWorkbenchEventSnapshot(options.projectDir);
    } catch (error) {
      cleanupProvisional();
      if (disconnected) return;
      throw error;
    }
    cleanupProvisional();
    if (
      disconnected
      || request.aborted
      || request.destroyed
      || response.destroyed
      || response.writableEnded
    ) return;
    if (closing) throw new HttpError(503, "Workbench server is closing", "server_closing");
    if (eventDigest === undefined) eventDigest = initial.digest;
    response.writeHead(200, {
      ...commonHeaders(API_CSP),
      "content-type": "text/event-stream; charset=utf-8",
      connection: "keep-alive",
    });
    let client!: {
      request: IncomingMessage;
      response: ServerResponse;
      transport: WorkbenchEventClientInternal;
      close: () => void;
    };
    const transport = createWorkbenchEventClientInternal(
      response,
      () => ++eventCounter,
      () => stopEventClient(client),
    );
    client = {
      request,
      response,
      transport,
      close: () => transport.close(),
    };
    eventClients.add(client);
    reportEventDiagnostics();
    request.once("aborted", client.close);
    request.once("close", client.close);
    transport.connected();
    startEventTimers();
  };
  const server = createServer((request, response) => {
    void (async () => {
      const requestUrl = new URL(request.url ?? "/", origin || `http://${host}`);
      let pathname: string;
      try {
        pathname = decodeURIComponent(requestUrl.pathname);
      } catch {
        throw new HttpError(400, "Request path encoding is invalid", "invalid_path");
      }
      if (
        request.method === "GET"
        && (pathname === "/styles.css" || pathname === "/app.js")
        && await serveWorkbenchAsset(pathname, response)
      ) {
        return;
      }
      if (request.method === "GET" && await serveCanvasAsset(
        options.projectDir,
        pathname,
        response,
        token,
        pinnedPublication?.objectDir,
      )) {
        return;
      }
      requireToken(request, requestUrl, pathname, token);
      if (requestUrl.searchParams.has("token")) {
        response.setHeader(
          "set-cookie",
          [
            `cxd_workbench_session=${encodeURIComponent(token)}; HttpOnly; SameSite=Strict; Path=/`,
            `cxd_canvas_session=${encodeURIComponent(token)}; HttpOnly; SameSite=Strict; Path=/canvas`,
          ],
        );
      }

      if (pathname === "/api/state") {
        if (pinnedPublication) {
          throw new HttpError(403, "Pinned preview servers do not expose live state", "read_only_preview");
        }
        if (request.method !== "GET") {
          throw new HttpError(405, "State API requires GET", "method_not_allowed", "GET");
        }
        sendJson(response, 200, await currentState(options.projectDir, origin, token));
        return;
      }
      if (pathname === "/api/events") {
        if (pinnedPublication) {
          throw new HttpError(403, "Pinned preview servers do not expose live events", "read_only_preview");
        }
        if (request.method !== "GET") {
          throw new HttpError(405, "Events API requires GET", "method_not_allowed", "GET");
        }
        await connectEventClient(request, response);
        return;
      }
      if (MUTATION_PATHS.has(pathname)) {
        if (pinnedPublication) {
          throw new HttpError(403, "Pinned preview servers do not accept mutations", "read_only_preview");
        }
        if (request.method !== "POST") {
          throw new HttpError(405, "Mutation API requires POST", "method_not_allowed", "POST");
        }
        requireSameOrigin(request, origin);
        const body = await readJsonBody(request);
        sendJson(response, 200, await applyMutation(options.projectDir, pathname, body));
        return;
      }
      if (request.method !== "GET") {
        throw new HttpError(405, "Static resources require GET", "method_not_allowed", "GET");
      }
      if (await serveCanvas(
        options.projectDir,
        pathname,
        response,
        token,
        pinnedPublication?.objectDir,
      )) return;
      if (await serveWorkbenchAsset(pathname, response, token)) return;
      throw new HttpError(404, "Workbench route not found", "not_found");
    })().catch((error: unknown) => sendError(response, error));
  });
  server.on("connection", (socket) => {
    sockets.add(socket);
    socket.once("close", () => sockets.delete(socket));
  });

  await new Promise<void>((resolve, reject) => {
    const onError = (error: Error) => reject(error);
    server.once("error", onError);
    server.listen(options.port, host, () => {
      server.off("error", onError);
      resolve();
    });
  });
  const address = server.address();
  if (address === null || typeof address === "string") {
    server.close();
    throw new CodexDesignError("schema_invalid", "Workbench server did not acquire a TCP port");
  }
  origin = `http://${host}:${address.port}`;
  let closed = false;
  return {
    origin,
    port: address.port,
    token,
    url: `${origin}/?token=${encodeURIComponent(token)}`,
    close: async () => {
      if (closed) return;
      closed = true;
      closing = true;
      clearEventTimers();
      for (const client of [...eventClients]) client.close();
      for (const socket of sockets) socket.destroy();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

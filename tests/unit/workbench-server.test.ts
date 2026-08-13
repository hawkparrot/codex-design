import {
  cp,
  mkdtemp,
  readFile,
  readlink,
  readdir,
  realpath,
  rm,
} from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { EventEmitter } from "node:events";
import { request as httpRequest } from "node:http";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  readCollaborationStatus,
  readCurrentVerificationIntent,
} from "../../src/collaboration.js";
import { readJson, sha256 } from "../../src/fs.js";
import { renderProject } from "../../src/renderer.js";
import {
  createWorkbenchEventClientInternal,
  startWorkbenchServer,
  startWorkbenchServerInternal,
  type WorkbenchEventResponse,
  type WorkbenchServer,
} from "../../src/workbench-server.js";
import { applyWorkspaceOperation } from "../../src/workspace-operations.js";
import { initializeWebWorkspace } from "../../src/workspace.js";

const fixture = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../fixtures/web-app-source",
);
const TOKEN = "test-token";

let sourceDir: string;
let projectDir: string;
const servers: WorkbenchServer[] = [];

class FakeEventResponse extends EventEmitter implements WorkbenchEventResponse {
  destroyed = false;
  writableEnded = false;
  readonly writes: string[] = [];
  endCalls = 0;
  writeResults: boolean[] = [];

  write(chunk: string): boolean {
    if (this.writableEnded) throw new Error("write after end");
    this.writes.push(chunk);
    return this.writeResults.shift() ?? true;
  }

  end(): void {
    this.endCalls += 1;
    this.writableEnded = true;
  }
}

interface OpenEventStream {
  response: Response;
  abort(): void;
  nextEvent(): Promise<{ id: number; event: string; data: { revision: number } }>;
  waitForClose(): Promise<void>;
}

async function within<T>(promise: Promise<T>, timeoutMs: number, message: string): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => reject(new Error(message)), timeoutMs);
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

async function openEventStream(
  server: WorkbenchServer,
  options: { token?: string; headerToken?: string; cookie?: string; lastEventId?: number } = {},
): Promise<OpenEventStream> {
  const controller = new AbortController();
  const headers = new Headers();
  if (options.cookie !== undefined) headers.set("cookie", options.cookie);
  if (options.headerToken !== undefined) headers.set("x-codex-design-token", options.headerToken);
  if (options.lastEventId !== undefined) headers.set("last-event-id", String(options.lastEventId));
  const eventUrl = options.token === undefined
    ? `${server.origin}/api/events`
    : withToken(server, "/api/events");
  const response = await fetch(eventUrl, { headers, signal: controller.signal });
  const reader = response.body?.getReader();
  let buffer = "";
  const decoder = new TextDecoder();
  return {
    response,
    abort() {
      controller.abort();
      void reader?.cancel().catch(() => undefined);
    },
    async waitForClose() {
      if (!reader) return;
      const closed = (async () => {
        try {
          while (!(await reader.read()).done) {
            // Drain the initial comment and any event already queued before shutdown.
          }
        } catch {
          // A destroyed transport is also a closed response.
        }
      })();
      await within(closed, 1_000, "Timed out waiting for SSE response close");
    },
    async nextEvent() {
      if (!reader) throw new Error("SSE response has no body");
      const deadline = Date.now() + 3_000;
      while (Date.now() < deadline) {
        const boundary = buffer.indexOf("\n\n");
        if (boundary >= 0) {
          const block = buffer.slice(0, boundary);
          buffer = buffer.slice(boundary + 2);
          if (block.startsWith(":")) continue;
          const fields = new Map(block.split("\n").map((line) => {
            const separator = line.indexOf(":");
            return [line.slice(0, separator), line.slice(separator + 1).trimStart()];
          }));
          return {
            id: Number(fields.get("id")),
            event: fields.get("event") ?? "message",
            data: JSON.parse(fields.get("data") ?? "{}") as { revision: number },
          };
        }
        const remaining = deadline - Date.now();
        const chunk = await within(reader.read(), remaining, "Timed out waiting for SSE event");
        if (chunk.done) throw new Error("SSE stream ended before an event arrived");
        buffer += decoder.decode(chunk.value, { stream: true }).replaceAll("\r\n", "\n");
      }
      throw new Error("Timed out waiting for SSE event");
    },
  };
}

async function start(): Promise<WorkbenchServer> {
  const server = await startWorkbenchServer({ projectDir, port: 0, token: TOKEN });
  servers.push(server);
  return server;
}

function withToken(server: WorkbenchServer, pathname: string): string {
  const separator = pathname.includes("?") ? "&" : "?";
  return `${server.origin}${pathname}${separator}token=${TOKEN}`;
}

async function publicationEvidence(): Promise<{ target: string; manifestHash: string }> {
  const target = await readlink(projectDir);
  const objectDir = await realpath(projectDir);
  return {
    target,
    manifestHash: sha256(await readFile(path.join(objectDir, ".codex-design-complete.json"))),
  };
}

async function postJson(
  server: WorkbenchServer,
  pathname: string,
  body: unknown,
  origin = server.origin,
): Promise<Response> {
  return fetch(withToken(server, pathname), {
    method: "POST",
    headers: { "content-type": "application/json", origin },
    body: JSON.stringify(body),
  });
}

beforeEach(async () => {
  sourceDir = await mkdtemp(path.join(os.tmpdir(), "codex-design-workbench-server-"));
  await cp(fixture, sourceDir, { recursive: true });
  const paths = await initializeWebWorkspace({
    sourceDir,
    project: `workbench-${Date.now()}-${Math.random().toString(16).slice(2)}`,
    request: "Serve a local editable workbench",
    directions: [{ id: "direction-a", name: "Signal Chamber", sourceDir }],
  });
  projectDir = paths.root;
  await renderProject(projectDir);
});

afterEach(async () => {
  await Promise.all(servers.splice(0).map((server) => server.close()));
  await rm(sourceDir, { recursive: true, force: true });
});

describe("startWorkbenchServer", () => {
  it("bounds a blocked SSE client, flushes categories in fixed order, and isolates healthy clients", () => {
    let nextId = 0;
    const slow = new FakeEventResponse();
    const healthy = new FakeEventResponse();
    slow.writeResults.push(false);
    const slowClient = createWorkbenchEventClientInternal(slow, () => ++nextId);
    const healthyClient = createWorkbenchEventClientInternal(healthy, () => ++nextId);

    slowClient.connected();
    healthyClient.connected();
    for (let index = 0; index < 20; index += 1) {
      slowClient.send("handoff-changed", index);
      slowClient.send("feedback-changed", index);
      slowClient.send("revision-changed", index);
    }
    healthyClient.send("watcher-changed", 20);

    expect(slowClient.diagnostics()).toEqual({ blocked: true, pending: 3, closed: false });
    expect(slow.writes).toHaveLength(1);
    expect(healthy.writes.at(-1)).toContain("event: watcher-changed");

    slow.emit("drain");
    expect(slow.writes.slice(1).map((message) => /event: ([^\n]+)/.exec(message)?.[1]))
      .toEqual(["revision-changed", "feedback-changed", "handoff-changed"]);
    expect(slow.writes.at(-1)).toContain('"revision":19');
    expect(slowClient.diagnostics()).toEqual({ blocked: false, pending: 0, closed: false });

    slowClient.close();
    slowClient.send("revision-changed", 21);
    slow.emit("drain");
    expect(slow.endCalls).toBe(1);
    expect(slow.writes).toHaveLength(4);
    healthyClient.send("revision-changed", 21);
    expect(healthy.writes.at(-1)).toContain("event: revision-changed");
  });

  it("actively closes a client that blocks again while draining", () => {
    let nextId = 0;
    const response = new FakeEventResponse();
    response.writeResults.push(false, false);
    const client = createWorkbenchEventClientInternal(response, () => ++nextId);
    client.connected();
    client.send("revision-changed", 1);
    client.send("feedback-changed", 1);
    response.emit("drain");
    expect(client.diagnostics().closed).toBe(true);
    expect(response.endCalls).toBe(1);
    expect(() => client.heartbeat(Date.now())).not.toThrow();
  });

  it("does not register a client that disconnects while its initial snapshot is pending", async () => {
    let releaseSnapshot = () => undefined;
    let markSnapshotEntered = () => undefined;
    const snapshotEntered = new Promise<void>((resolve) => {
      markSnapshotEntered = resolve;
    });
    const snapshotGate = new Promise<void>((resolve) => {
      releaseSnapshot = resolve;
    });
    const diagnostics: Array<{
      clients: number;
      scanTimerActive: boolean;
      heartbeatTimerActive: boolean;
      provisionalConnections: number;
    }> = [];
    const server = await startWorkbenchServerInternal(
      { projectDir, port: 0, token: TOKEN },
      {
        async beforeEventSnapshot(phase) {
          if (phase !== "connect") return;
          markSnapshotEntered();
          await snapshotGate;
        },
        onEventDiagnostics(state) {
          diagnostics.push(state);
        },
      },
    );
    servers.push(server);
    const request = httpRequest(withToken(server, "/api/events"));
    request.on("error", () => undefined);
    request.end();
    await within(snapshotEntered, 1_000, "Initial SSE snapshot did not start");
    request.destroy();
    await new Promise((resolve) => setTimeout(resolve, 50));
    const disconnectedWhilePending = diagnostics.at(-1);
    releaseSnapshot();

    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(disconnectedWhilePending).toMatchObject({
      clients: 0,
      scanTimerActive: false,
      heartbeatTimerActive: false,
      provisionalConnections: 0,
    });
    expect(diagnostics.at(-1)).toMatchObject({
      clients: 0,
      scanTimerActive: false,
      heartbeatTimerActive: false,
      provisionalConnections: 0,
    });
  });

  it("binds loopback, returns a tokenized URL, and serves current state without caching", async () => {
    const server = await start();
    expect(server.url).toBe(`${server.origin}/?token=${TOKEN}`);
    expect(server.origin).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);
    expect(server.port).toBeGreaterThan(0);

    const response = await fetch(withToken(server, "/api/state"));
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(response.headers.get("x-content-type-options")).toBe("nosniff");
    expect(response.headers.get("content-security-policy")).toContain("default-src 'none'");
    expect(response.headers.get("set-cookie")).toContain("cxd_canvas_session=test-token");
    expect(response.headers.get("set-cookie")).toContain("cxd_workbench_session=test-token");
    expect(response.headers.get("set-cookie")).toContain("HttpOnly");
    expect(response.headers.get("set-cookie")).toContain("SameSite=Strict");
    expect(response.headers.get("set-cookie")).toContain("Path=/canvas");
    const state = await response.json() as {
      canvas: { url: string };
      collaboration: unknown;
      generateReadiness: Record<string, unknown>;
    };
    expect(state).toMatchObject({
      project: expect.any(String),
      revision: 0,
      selectedDirectionId: "direction-a",
      canvas: {
        directionId: "direction-a",
        url: expect.stringContaining("/canvas/direction-a/canvas.html"),
      },
    });
    expect(state.canvas.url).toMatch(/canvas\.html\?artifact=[a-f0-9]{64}$/);
    expect(state).not.toHaveProperty("approvedDirectionId");
    expect(state.generateReadiness).toMatchObject({
      selected: true,
      feedbackReady: true,
      intentReady: false,
      canGenerate: false,
      reason: "intent-not-ready",
    });
    expect(state.collaboration).toEqual(await readCollaborationStatus(projectDir));
  });

  it("authenticates a no-store SSE stream with exact headers and emits ordered invalidations", async () => {
    const server = await start();
    const missing = await fetch(`${server.origin}/api/events`);
    expect(missing.status).toBe(401);

    const stream = await openEventStream(server, { token: TOKEN });
    expect(stream.response.status).toBe(200);
    expect(stream.response.headers.get("content-type")).toBe("text/event-stream; charset=utf-8");
    expect(stream.response.headers.get("cache-control")).toBe("no-store");
    expect(stream.response.headers.get("x-content-type-options")).toBe("nosniff");
    expect(stream.response.headers.get("content-security-policy")).toContain("default-src 'none'");

    try {
      await applyWorkspaceOperation(projectDir, {
        id: "external-sse-adjustment",
        op: "adjustNode",
        target: "hero.title",
        directionId: "direction-a",
        value: [{ property: "fontSize", value: 93 }],
        expectedChange: "Change the canvas outside the Workbench",
        verification: { regions: ["hero"], viewports: ["desktop"] },
        baseRevision: 0,
      }, { actor: "codex" });
      const first = await stream.nextEvent();
      expect(first).toEqual({ id: expect.any(Number), event: "revision-changed", data: { revision: 1 } });

      await applyWorkspaceOperation(projectDir, {
        id: "external-sse-comment",
        op: "addComment",
        target: "external-comment",
        value: {
          directionId: "direction-a",
          target: {
            nodeId: "hero.title",
            bbox: { x: 0.1, y: 0.2, width: 0.5, height: 0.2 },
            viewport: "desktop",
          },
          text: "Refresh this feedback from authoritative state",
          proposedAdjustments: [],
        },
        expectedChange: "Add external feedback",
        verification: { regions: ["hero"], viewports: ["desktop"] },
        baseRevision: 1,
      }, { actor: "codex" });
      const revision = await stream.nextEvent();
      const feedback = await stream.nextEvent();
      expect(revision).toMatchObject({ event: "revision-changed", data: { revision: 2 } });
      expect(feedback).toMatchObject({ event: "feedback-changed", data: { revision: 2 } });
      expect(feedback.id).toBeGreaterThan(revision.id);
      expect(revision.id).toBeGreaterThan(first.id);
    } finally {
      stream.abort();
    }
  });

  it("authenticates events by header and keeps a second client live after the first disconnects", async () => {
    const diagnostics: Array<{ clients: number; scanTimerActive: boolean; heartbeatTimerActive: boolean }> = [];
    const server = await startWorkbenchServerInternal(
      { projectDir, port: 0, token: TOKEN },
      { onEventDiagnostics: (state) => diagnostics.push(state) },
    );
    servers.push(server);
    const first = await openEventStream(server, { headerToken: TOKEN });
    const second = await openEventStream(server, { headerToken: TOKEN });
    first.abort();
    await expect.poll(() => diagnostics.at(-1)?.clients).toBe(1);
    expect(diagnostics.at(-1)).toMatchObject({ scanTimerActive: true, heartbeatTimerActive: true });
    await applyWorkspaceOperation(projectDir, {
      id: "two-client-isolation",
      op: "adjustNode",
      target: "hero.title",
      directionId: "direction-a",
      value: [{ property: "fontSize", value: 96 }],
      expectedChange: "Keep the healthy event client active",
      verification: { regions: ["hero"], viewports: ["desktop"] },
      baseRevision: 0,
    }, { actor: "codex" });
    const event = await second.nextEvent();
    expect(event).toMatchObject({ event: "revision-changed", data: { revision: 1 } });
    second.abort();
  });

  it("invalidates a delayed scan when the last client leaves and starts a clean epoch", async () => {
    let blockFirstScan = true;
    let enterScan = () => undefined;
    let releaseScan = () => undefined;
    const scanEntered = new Promise<void>((resolve) => { enterScan = resolve; });
    const scanGate = new Promise<void>((resolve) => { releaseScan = resolve; });
    const diagnostics: Array<{ clients: number; scanTimerActive: boolean; heartbeatTimerActive: boolean; epoch: number }> = [];
    const server = await startWorkbenchServerInternal(
      { projectDir, port: 0, token: TOKEN },
      {
        async beforeEventSnapshot(phase) {
          if (phase !== "scan" || !blockFirstScan) return;
          blockFirstScan = false;
          enterScan();
          await scanGate;
        },
        onEventDiagnostics: (state) => diagnostics.push(state),
      },
    );
    servers.push(server);
    const first = await openEventStream(server, { token: TOKEN });
    await within(scanEntered, 1_000, "Delayed event scan did not start");
    const epochBefore = diagnostics.at(-1)?.epoch ?? 0;
    first.abort();
    await expect.poll(() => diagnostics.at(-1)?.clients).toBe(0);
    expect(diagnostics.at(-1)).toMatchObject({ scanTimerActive: false, heartbeatTimerActive: false });
    expect(diagnostics.at(-1)?.epoch).toBeGreaterThan(epochBefore);
    releaseScan();

    const second = await openEventStream(server, { token: TOKEN });
    await applyWorkspaceOperation(projectDir, {
      id: "new-event-epoch",
      op: "adjustNode",
      target: "hero.title",
      directionId: "direction-a",
      value: [{ property: "fontSize", value: 97 }],
      expectedChange: "Emit only in the new event epoch",
      verification: { regions: ["hero"], viewports: ["desktop"] },
      baseRevision: 0,
    }, { actor: "codex" });
    expect(await second.nextEvent()).toMatchObject({ event: "revision-changed", data: { revision: 1 } });
    second.abort();
  });

  it("uses the HttpOnly shell session only for native events and recovers through fresh state", async () => {
    const server = await start();
    const bootstrap = await fetch(server.url);
    const cookie = bootstrap.headers.get("set-cookie")?.split(", ")
      .find((entry) => entry.startsWith("cxd_workbench_session="))
      ?.split(";", 1)[0];
    expect(cookie).toBe("cxd_workbench_session=test-token");
    expect((await fetch(`${server.origin}/api/state`, { headers: { cookie: cookie! } })).status).toBe(401);

    const firstStream = await openEventStream(server, { cookie });
    try {
      await applyWorkspaceOperation(projectDir, {
        id: "first-disconnected-adjustment",
        op: "adjustNode",
        target: "hero.title",
        directionId: "direction-a",
        value: [{ property: "fontSize", value: 91 }],
        expectedChange: "Emit one local event before disconnect",
        verification: { regions: ["hero"], viewports: ["desktop"] },
        baseRevision: 0,
      }, { actor: "codex" });
      const prior = await firstStream.nextEvent();
      firstStream.abort();

      await applyWorkspaceOperation(projectDir, {
        id: "missed-disconnected-adjustment",
        op: "adjustNode",
        target: "hero.title",
        directionId: "direction-a",
        value: [{ property: "fontSize", value: 92 }],
        expectedChange: "Mutate while no event client is connected",
        verification: { regions: ["hero"], viewports: ["desktop"] },
        baseRevision: 1,
      }, { actor: "codex" });

      const recovered = await (await fetch(withToken(server, "/api/state"))).json() as {
        revision: number;
      };
      expect(recovered.revision).toBe(2);

      const reconnected = await openEventStream(server, { cookie, lastEventId: prior.id });
      try {
        await applyWorkspaceOperation(projectDir, {
          id: "post-reconnect-adjustment",
          op: "adjustNode",
          target: "hero.title",
          directionId: "direction-a",
          value: [{ property: "fontSize", value: 94 }],
          expectedChange: "Emit after authoritative reconnect recovery",
          verification: { regions: ["hero"], viewports: ["desktop"] },
          baseRevision: 2,
        }, { actor: "codex" });
        const next = await reconnected.nextEvent();
        expect(next).toMatchObject({ event: "revision-changed", data: { revision: 3 } });
        expect(next.id).toBeGreaterThan(prior.id);
      } finally {
        reconnected.abort();
      }
    } finally {
      firstStream.abort();
    }
  });

  it("keeps pinned previews event-free and closes live streams without timer or socket leaks", async () => {
    const pinned = await startWorkbenchServer({
      projectDir,
      port: 0,
      token: TOKEN,
      pinPublication: true,
    });
    servers.push(pinned);
    const pinnedEvents = await fetch(withToken(pinned, "/api/events"));
    expect(pinnedEvents.status).toBe(403);
    expect(await pinnedEvents.json()).toMatchObject({ error: "read_only_preview" });
    const pinnedState = await fetch(withToken(pinned, "/api/state"));
    expect(pinnedState.status).toBe(403);
    expect(await pinnedState.json()).toMatchObject({ error: "read_only_preview" });
    const pinnedMutation = await postJson(pinned, "/api/operations", {
      id: "pinned-write",
      op: "adjustNode",
      target: "hero.title",
      directionId: "direction-a",
      value: [{ property: "fontSize", value: 99 }],
      expectedChange: "Must stay read only",
      verification: { regions: ["hero"], viewports: ["desktop"] },
      baseRevision: 0,
    });
    expect(pinnedMutation.status).toBe(403);
    expect(await pinnedMutation.json()).toMatchObject({ error: "read_only_preview" });

    const live = await start();
    const stream = await openEventStream(live, { token: TOKEN });
    expect(stream.response.status).toBe(200);
    const port = live.port;
    const startedAt = Date.now();
    await live.close();
    expect(Date.now() - startedAt).toBeLessThan(1_000);
    await stream.waitForClose();
    const replacement = await startWorkbenchServer({ projectDir, port, token: TOKEN });
    servers.push(replacement);
    expect(replacement.port).toBe(port);
  });

  it("pins canvas and asset reads to the publication resolved at server start", async () => {
    const server = await startWorkbenchServer({
      projectDir,
      port: 0,
      token: TOKEN,
      pinPublication: true,
    });
    servers.push(server);
    const pathname = "/canvas/direction-a/canvas.html";
    const before = await (await fetch(withToken(server, pathname))).text();

    await applyWorkspaceOperation(projectDir, {
      id: "adjust-after-pin",
      op: "adjustNode",
      target: "hero.title",
      directionId: "direction-a",
      value: [{ property: "fontSize", value: 111 }],
      expectedChange: "Change current publication after preview pin",
      verification: { regions: ["hero"], viewports: ["desktop", "mobile"] },
      baseRevision: 0,
    }, { actor: "codex" });

    const pinned = await (await fetch(withToken(server, pathname))).text();
    expect(pinned).toBe(before);
    expect(pinned).not.toContain("font-size:111px");
  });

  it("requires a valid token and same-origin mutation without changing publication state", async () => {
    const server = await start();
    const before = await publicationEvidence();

    const missing = await fetch(`${server.origin}/api/state`);
    expect(missing.status).toBe(401);
    const shellReload = await fetch(`${server.origin}/`, {
      headers: { cookie: "cxd_workbench_session=test-token" },
    });
    expect(shellReload.status).toBe(200);
    const shellHtml = await shellReload.text();
    expect(shellHtml).toContain("Codex Design");
    expect(shellHtml).toContain('<meta name="cxd-session" content="test-token">');
    const shellCookieOnApi = await fetch(`${server.origin}/api/state`, {
      headers: { cookie: "cxd_workbench_session=test-token" },
    });
    expect(shellCookieOnApi.status).toBe(401);
    const wrongOrigin = await postJson(server, "/api/operations", {
      id: "wrong-origin",
      op: "adjustNode",
      target: "hero.title",
      directionId: "direction-a",
      value: [{ property: "fontSize", value: 88 }],
      expectedChange: "must not apply",
      verification: { regions: ["hero"], viewports: ["desktop"] },
      baseRevision: 0,
    }, "https://evil.example");
    expect(wrongOrigin.status).toBe(403);
    expect(await publicationEvidence()).toEqual(before);
  });

  it("rejects oversized and non-JSON bodies before invoking an operation", async () => {
    const server = await start();
    const before = await publicationEvidence();
    const oversized = await fetch(withToken(server, "/api/operations"), {
      method: "POST",
      headers: { "content-type": "application/json", origin: server.origin },
      body: JSON.stringify({ padding: "x".repeat(70_000) }),
    });
    expect(oversized.status).toBe(413);

    const text = await fetch(withToken(server, "/api/operations"), {
      method: "POST",
      headers: { "content-type": "text/plain", origin: server.origin },
      body: "not json",
    });
    expect(text.status).toBe(415);
    expect(await publicationEvidence()).toEqual(before);
  });

  it("applies an operation, creates a snapshot, and rolls back through exact APIs", async () => {
    const server = await start();
    const initial = await (await fetch(withToken(server, "/api/state"))).json() as {
      canvas: { url: string };
    };
    const adjustedResponse = await postJson(server, "/api/operations", {
      id: "api-adjust-title",
      op: "adjustNode",
      target: "hero.title",
      directionId: "direction-a",
      value: [{ property: "fontSize", value: 88 }],
      expectedChange: "Resize the title",
      verification: { regions: ["hero"], viewports: ["desktop", "mobile"] },
      baseRevision: 0,
    });
    expect(adjustedResponse.status).toBe(200);
    const adjusted = await adjustedResponse.json() as Record<string, unknown>;
    expect(adjusted).toMatchObject({ revision: 1, directionRevision: 1 });
    expect(await readJson(adjusted.diffPath as string)).toMatchObject({
      evidence: {
        actor: "user",
        resultRevision: 1,
      },
    });
    const afterAdjustment = await (await fetch(withToken(server, "/api/state"))).json() as {
      canvas: { url: string };
    };
    expect(afterAdjustment.canvas.url).not.toBe(initial.canvas.url);

    const snapshotResponse = await postJson(server, "/api/snapshots", {
      id: "api-snapshot",
      label: "Before alternate type scale",
      baseRevision: 1,
    });
    expect(snapshotResponse.status).toBe(200);
    await expect(snapshotResponse.json()).resolves.toMatchObject({ revision: 2 });

    const rollbackResponse = await postJson(server, "/api/rollback", {
      id: "api-rollback",
      snapshotId: adjusted.snapshotId,
      baseRevision: 2,
    });
    expect(rollbackResponse.status).toBe(200);
    await expect(rollbackResponse.json()).resolves.toMatchObject({
      revision: 3,
      directionRevision: 2,
    });

    const canvas = await fetch(withToken(server, "/canvas/direction-a/canvas.html?channel=api-test"));
    expect(canvas.status).toBe(200);
    expect(canvas.headers.get("content-security-policy")).toContain("frame-ancestors 'self'");
    expect(await canvas.text()).toContain("font-size:88px");
  });

  it("does not accept a caller-supplied actor in Workbench JSON", async () => {
    const server = await start();
    const before = await publicationEvidence();
    const response = await postJson(server, "/api/operations", {
      id: "forged-actor",
      op: "adjustNode",
      target: "hero.title",
      directionId: "direction-a",
      value: [{ property: "fontSize", value: 88 }],
      expectedChange: "Must not forge Codex activity",
      verification: { regions: ["hero"], viewports: ["desktop"] },
      baseRevision: 0,
      actor: "codex",
    });
    expect(response.status).toBe(422);
    expect(await publicationEvidence()).toEqual(before);
  });

  it("creates verification intent through the exact trusted-user route without handoff evidence", async () => {
    const server = await start();
    const response = await postJson(server, "/api/verification-intent", {
      id: "verify-current-revision",
      baseRevision: 0,
    });
    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({
      idempotent: false,
      revision: 0,
      intentPath: "verification/intent-r0000.json",
    });
    expect(await readCurrentVerificationIntent(projectDir)).toMatchObject({
      path: "verification/intent-r0000.json",
      intent: { projectRevision: 0, directionId: "direction-a" },
    });
    expect(await readCollaborationStatus(projectDir)).toMatchObject({
      verification: { status: "waiting-for-codex" },
      generation: { status: "idle" },
    });
    expect(await readJson(path.join(projectDir, "design.cxd.json"))).toMatchObject({
      meta: { revision: 0 },
      workspace: { generation: { status: "idle" } },
    });
    await expect(readdir(path.join(projectDir, "handoff"))).resolves.toEqual([]);

    const repeat = await postJson(server, "/api/verification-intent", {
      id: "verify-current-revision",
      baseRevision: 0,
    });
    expect(repeat.status).toBe(200);
    await expect(repeat.json()).resolves.toMatchObject({ idempotent: true, revision: 0 });
  });

  it("does not expose an approval mutation path", async () => {
    const server = await start();
    const before = await publicationEvidence();
    const response = await postJson(server, "/api/approve-direction", {
      id: "approve-direction-a",
      directionId: "direction-a",
      baseRevision: 0,
    });
    expect(response.status).toBe(405);
    expect(await publicationEvidence()).toEqual(before);
  });

  it("rejects malformed or excess verification-intent fields without moving publication state", async () => {
    const server = await start();
    for (const body of [
      { id: "verify-current-revision", baseRevision: 0, actor: "codex" },
      { id: "verify-current-revision", baseRevision: "0" },
      { id: "../verify", baseRevision: 0 },
    ]) {
      const before = await publicationEvidence();
      const response = await postJson(server, "/api/verification-intent", body);
      expect(response.status).toBe(422);
      expect(await publicationEvidence()).toEqual(before);
      expect(await readCurrentVerificationIntent(projectDir)).toBeUndefined();
    }
  });

  it("serves only confined allowlisted canvas assets and rejects methods or directory paths", async () => {
    const server = await start();
    const bootstrap = await fetch(withToken(server, "/api/state"));
    const cookie = bootstrap.headers.get("set-cookie")?.split(", ")
      .find((entry) => entry.startsWith("cxd_canvas_session="))
      ?.split(";", 1)[0];
    expect(cookie).toBe("cxd_canvas_session=test-token");
    const canvas = await fetch(`${server.origin}/canvas/direction-a/canvas.html`, {
      headers: { cookie: cookie! },
    });
    expect(canvas.status).toBe(200);
    const html = await canvas.text();
    const assetBase = /<base href="([^"]+)">/.exec(html)?.[1];
    expect(assetBase).toMatch(/^\/canvas-assets\/[a-f0-9]{64}\/direction-a\/$/);
    expect(assetBase).not.toContain(TOKEN);
    const css = await fetch(new URL(`${assetBase}styles.css`, server.origin));
    expect(css.status).toBe(200);
    expect(css.headers.get("content-type")).toMatch(/^text\/css/);

    const directory = await fetch(withToken(server, "/canvas/direction-a/source/"));
    expect(directory.status).toBe(404);
    const escaped = await fetch(withToken(
      server,
      "/canvas/direction-a/source/%252e%252e/%252e%252e/design.cxd.json",
    ));
    expect([403, 404]).toContain(escaped.status);
    const wrongMethod = await fetch(withToken(server, "/api/state"), { method: "POST" });
    expect(wrongMethod.status).toBe(405);
    expect(wrongMethod.headers.get("allow")).toBe("GET");
  });

  it("rejects non-loopback hosts and invalid ports before listening", async () => {
    await expect(startWorkbenchServer({ projectDir, port: 0, host: "0.0.0.0", token: TOKEN }))
      .rejects.toMatchObject({ code: "schema_invalid" });
    await expect(startWorkbenchServer({ projectDir, port: 70_000, token: TOKEN }))
      .rejects.toMatchObject({ code: "schema_invalid" });
  });
});

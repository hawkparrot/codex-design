import {
  cp,
  lstat,
  mkdtemp,
  readFile,
  readlink,
  readdir,
  realpath,
  rm,
  writeFile,
} from "node:fs/promises";
import { createServer, type Server } from "node:http";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { canonicalHash, readJson, sha256, writeJsonAtomic } from "../../src/fs.js";
import { commitProjectTree, getProjectPaths } from "../../src/project.js";
import {
  previewCheckProject,
  previewCheckProjectInternal,
} from "../../src/preview-check.js";
import { renderProject } from "../../src/renderer.js";
import { validateDesign } from "../../src/schema.js";
import { initializeWebWorkspace } from "../../src/workspace.js";
import { applyWorkspaceOperation } from "../../src/workspace-operations.js";

const fixture = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../fixtures/web-app-source",
);
const temporaryRoots: string[] = [];
const temporaryServers: Server[] = [];

async function listen(server: Server, port = 0): Promise<number> {
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, "127.0.0.1", () => {
      server.off("error", reject);
      resolve();
    });
  });
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("expected TCP address");
  return address.port;
}

async function closeServer(server: Server): Promise<void> {
  await new Promise<void>((resolve) => server.close(() => resolve()));
}

async function reservePort(): Promise<number> {
  const server = createServer();
  const port = await listen(server);
  await closeServer(server);
  return port;
}

async function createRenderedProject(
  project: string,
  mutateSource?: (sourceDir: string) => Promise<void>,
): Promise<{ sourceDir: string; projectDir: string }> {
  const sourceDir = await mkdtemp(path.join(os.tmpdir(), "codex-design-preview-check-"));
  temporaryRoots.push(sourceDir);
  await cp(fixture, sourceDir, { recursive: true });
  await mutateSource?.(sourceDir);
  const paths = await initializeWebWorkspace({
    sourceDir,
    project,
    request: "Bound the first visible draft without publishing final evidence",
    directions: [{ id: "direction-a", name: "Signal Chamber", sourceDir }],
  });
  await renderProject(paths.root);
  return { sourceDir, projectDir: paths.root };
}

function directionQualityContract(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    schemaVersion: 1,
    primaryNodeId: "hero.title",
    primarySubject: "The title is the single first-viewport focal object",
    compositionArchetype: "Typographic hero with one compact evidence rail",
    firstViewportGoal: "The product claim reads before supporting evidence",
    zoneBudget: 3,
    density: "sparse",
    materialLanguage: "One dark editorial field with a single signal accent",
    assetStrategy: "typographic",
    mobilePreservation: "Keep the title dominant and move evidence below it",
    priorityOrder: ["hero.title", "metric.primary", "hero.body"],
    mustRemove: ["process narration", "decorative card grid"],
    ...overrides,
  };
}

async function writeDirectionQualityContract(
  sourceDir: string,
  overrides: Record<string, unknown> = {},
): Promise<void> {
  await writeFile(
    path.join(sourceDir, "direction-contract.json"),
    `${JSON.stringify(directionQualityContract(overrides), null, 2)}\n`,
    "utf8",
  );
}

async function makeQualitySource(
  sourceDir: string,
  mutateHtml: (html: string) => string = (html) => html,
  contractOverrides: Record<string, unknown> = {},
): Promise<void> {
  const indexPath = path.join(sourceDir, "index.html");
  const withZones = (await readFile(indexPath, "utf8"))
    .replace("<header ", '<header data-cxd-zone="identity" ')
    .replace("<main>", '<main data-cxd-zone="hero">')
    .replace(
      'data-cxd-node="hero.title"',
      'data-cxd-node="hero.title" style="display:block;width:min(82vw,840px);min-height:38vh;font-size:96px"',
    );
  await writeFile(indexPath, mutateHtml(withZones), "utf8");
  await writeDirectionQualityContract(sourceDir, contractOverrides);
}

async function rewriteSelectedArtifact(
  projectDir: string,
  mutate: (html: string) => string,
): Promise<void> {
  const paths = getProjectPaths(projectDir);
  const design = validateDesign(await readJson(paths.design));
  if (design.surface !== "web/app") throw new Error("expected web/app");
  const direction = design.workspace.directions.find(
    ({ id }) => id === design.workspace.selectedDirectionId,
  );
  if (!direction) throw new Error("selected direction missing");
  const artifactPath = path.join(paths.root, ...direction.artifactPath.split("/"));
  const nextHtml = mutate(await readFile(artifactPath, "utf8"));
  await writeFile(artifactPath, nextHtml, "utf8");
  direction.artifactHash = sha256(nextHtml);
  const report = await readJson(paths.report) as Record<string, unknown>;
  report.artifactHash = direction.artifactHash;
  await writeJsonAtomic(paths.design, design);
  await writeJsonAtomic(paths.report, report);
  await commitProjectTree(projectDir);
}

async function sourceTreeHash(root: string): Promise<string> {
  const entries: Array<{ relativePath: string; hash: string }> = [];
  async function visit(directory: string): Promise<void> {
    for (const entry of (await readdir(directory, { withFileTypes: true }))
      .sort((left, right) => left.name.localeCompare(right.name))) {
      const absolute = path.join(directory, entry.name);
      if (entry.isDirectory()) {
        await visit(absolute);
      } else if (entry.isFile()) {
        entries.push({
          relativePath: path.relative(root, absolute).split(path.sep).join("/"),
          hash: sha256(await readFile(absolute)),
        });
      }
    }
  }
  await visit(root);
  return canonicalHash(entries);
}

async function evidenceSnapshot(projectDir: string): Promise<unknown> {
  const paths = getProjectPaths(projectDir);
  const optionalHash = async (pathname: string) => readFile(pathname)
    .then((bytes) => sha256(bytes))
    .catch((error: NodeJS.ErrnoException) => error.code === "ENOENT" ? null : Promise.reject(error));
  const screenshots = (await readdir(paths.screenshots)).sort();
  const root = await realpath(projectDir);
  const tree: Array<{ path: string; type: string; hash?: string }> = [];
  async function visit(directory: string, prefix = ""): Promise<void> {
    for (const name of (await readdir(directory)).sort()) {
      const absolute = path.join(directory, name);
      const relative = prefix ? `${prefix}/${name}` : name;
      const stats = await lstat(absolute);
      if (stats.isDirectory()) {
        tree.push({ path: relative, type: "directory" });
        await visit(absolute, relative);
      } else if (stats.isFile()) {
        tree.push({ path: relative, type: "file", hash: sha256(await readFile(absolute)) });
      } else {
        tree.push({ path: relative, type: stats.isSymbolicLink() ? "symlink" : "other" });
      }
    }
  }
  await visit(root);
  const design = validateDesign(await readJson(paths.design));
  const verificationFiles = (await readdir(paths.verification)).sort();
  const handoffFiles = (await readdir(paths.handoff)).sort();
  return {
    pointer: await readlink(projectDir),
    treeHash: canonicalHash(tree),
    designHash: await optionalHash(paths.design),
    generation: design.surface === "web/app" ? design.workspace.generation : undefined,
    intents: await Promise.all(verificationFiles
      .filter((name) => name.startsWith("intent-") && name.endsWith(".json"))
      .map(async (name) => ({ name, hash: await optionalHash(path.join(paths.verification, name)) }))),
    requests: await Promise.all(handoffFiles
      .filter((name) => name.startsWith("generate-request-") && name.endsWith(".json"))
      .map(async (name) => ({ name, hash: await optionalHash(path.join(paths.handoff, name)) }))),
    report: await optionalHash(paths.report),
    gate: await optionalHash(paths.designGate),
    screenshots: await Promise.all(screenshots.map(async (name) => ({
      name,
      hash: await optionalHash(path.join(paths.screenshots, name)),
    }))),
  };
}

async function seedFinalEvidenceSentinels(projectDir: string): Promise<void> {
  const paths = getProjectPaths(projectDir);
  await Promise.all([
    writeFile(paths.designGate, "existing gate bytes", "utf8"),
    writeFile(path.join(paths.screenshots, "existing.png"), "existing screenshot bytes", "utf8"),
    writeFile(path.join(paths.verification, "intent-r0000.json"), "existing intent bytes", "utf8"),
    writeFile(path.join(paths.handoff, "generate-request-r0000.json"), "existing request bytes", "utf8"),
  ]);
  await commitProjectTree(projectDir);
}

afterEach(async () => {
  await Promise.all(temporaryServers.splice(0).map((server) => closeServer(server)));
  await Promise.all(temporaryRoots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

describe("previewCheckProject", () => {
  it("passes a safe selected local canvas without publishing final evidence", async () => {
    const { projectDir } = await createRenderedProject("preview-pass");
    await seedFinalEvidenceSentinels(projectDir);
    const before = await evidenceSnapshot(projectDir);

    const result = await previewCheckProject(projectDir);

    expect(result).toMatchObject({ status: "pass", revision: 0, findings: [] });
    expect(result.directionId).toBe("direction-a");
    expect(result.artifactHash).toMatch(/^[a-f0-9]{64}$/);
    expect(await evidenceSnapshot(projectDir)).toEqual(before);
  }, 30_000);

  it("passes a valid positive composition contract at desktop and mobile", async () => {
    const { projectDir } = await createRenderedProject(
      "preview-quality-contract-pass",
      (sourceDir) => makeQualitySource(sourceDir),
    );

    const result = await previewCheckProject(projectDir);

    expect(result).toMatchObject({ status: "pass", findings: [] });
  }, 30_000);

  it("rejects a malformed direction quality contract", async () => {
    const { projectDir } = await createRenderedProject(
      "preview-quality-contract-invalid",
      (sourceDir) => makeQualitySource(sourceDir, (html) => html, {
        primaryNodeId: "missing.node",
        priorityOrder: ["missing.node", "hero.title"],
      }),
    );

    const result = await previewCheckProject(projectDir);

    expect(result.status).toBe("reject");
    expect(result.findings).toEqual(expect.arrayContaining([
      expect.objectContaining({
        code: "quality-contract-invalid",
        target: "direction-contract.json",
      }),
    ]));
  }, 30_000);

  it("rejects a page shell declared as the primary visual subject", async () => {
    const { projectDir } = await createRenderedProject(
      "preview-quality-contract-shell-primary",
      (sourceDir) => makeQualitySource(sourceDir, (html) => html.replace(
        "<body>",
        '<body data-cxd-node="app.shell">',
      ), {
        primaryNodeId: "app.shell",
        priorityOrder: ["app.shell", "hero.title"],
      }),
    );

    const result = await previewCheckProject(projectDir);

    expect(result.status).toBe("reject");
    expect(result.findings).toEqual(expect.arrayContaining([
      expect.objectContaining({
        code: "quality-contract-invalid",
        target: "direction-contract.json",
      }),
    ]));
  }, 30_000);

  it("rejects a declared primary subject that loses desktop dominance", async () => {
    const { projectDir } = await createRenderedProject(
      "preview-primary-not-dominant",
      (sourceDir) => makeQualitySource(sourceDir, (html) => html
        .replace(
          /style="display:block;width:min\(82vw,840px\);min-height:38vh;font-size:96px"/,
          'style="display:block;width:20px;height:20px;font-size:10px"',
        )
        .replace(
          'data-cxd-node="metric.primary"',
          'data-cxd-node="metric.primary" style="display:block;width:70vw;height:50vh"',
        )),
    );

    const result = await previewCheckProject(projectDir);

    expect(result.status).toBe("reject");
    expect(result.findings).toEqual(expect.arrayContaining([
      expect.objectContaining({
        code: "primary-subject-not-dominant",
        target: "hero.title",
      }),
    ]));
  }, 30_000);

  it("rejects a mobile layout that drops the declared primary subject", async () => {
    const { projectDir } = await createRenderedProject(
      "preview-mobile-primary-lost",
      (sourceDir) => makeQualitySource(sourceDir, (html) => html.replace(
        "</head>",
        '<style>@media(max-width:600px){[data-cxd-node="hero.title"]{display:none!important}}</style></head>',
      )),
    );

    const result = await previewCheckProject(projectDir);

    expect(result.status).toBe("reject");
    expect(result.findings).toEqual(expect.arrayContaining([
      expect.objectContaining({
        code: "mobile-primary-subject-lost",
        target: "hero.title",
      }),
    ]));
  }, 30_000);

  it("rejects a first viewport that exceeds its declared zone budget", async () => {
    const { projectDir } = await createRenderedProject(
      "preview-zone-budget",
      (sourceDir) => makeQualitySource(sourceDir, (html) => html
        .replace(
          'data-cxd-node="hero.eyebrow"',
          'data-cxd-zone="eyebrow" data-cxd-node="hero.eyebrow"',
        )
        .replace(
          'data-cxd-node="metric.primary"',
          'data-cxd-zone="metric" data-cxd-node="metric.primary"',
        )
        .replace(
          'data-cxd-node="hero.body"',
          'data-cxd-zone="body" data-cxd-node="hero.body"',
        ), {
        zoneBudget: 2,
      }),
    );

    const result = await previewCheckProject(projectDir);

    expect(result.status).toBe("reject");
    expect(result.findings).toEqual(expect.arrayContaining([
      expect.objectContaining({
        code: "zone-budget-exceeded",
        target: "direction-contract.json",
      }),
    ]));
  }, 30_000);

  it("statically rejects a remote reference in a secondary source document", async () => {
    const { projectDir } = await createRenderedProject("preview-secondary-source");
    const paths = getProjectPaths(projectDir);
    const design = validateDesign(await readJson(paths.design));
    if (design.surface !== "web/app") throw new Error("expected web/app");
    const direction = design.workspace.directions[0]!;
    const sourceRoot = path.join(paths.root, "directions", direction.id, "source");
    await writeFile(
      path.join(sourceRoot, "detail.htm"),
      '<html><head></head><body><img src="https://evil.example/secondary.png"></body></html>',
      "utf8",
    );
    direction.sourceHash = await sourceTreeHash(sourceRoot);
    await writeJsonAtomic(paths.design, design);
    await commitProjectTree(projectDir);

    const result = await previewCheckProject(projectDir);

    expect(result.status).toBe("reject");
    expect(result.findings).toEqual(expect.arrayContaining([
      expect.objectContaining({ code: "unsafe-source", target: "detail.htm" }),
    ]));
  }, 30_000);

  it("deterministically rejects a nested srcdoc remote without publishing evidence", async () => {
    const { projectDir } = await createRenderedProject("preview-srcdoc-source");
    const paths = getProjectPaths(projectDir);
    const design = validateDesign(await readJson(paths.design));
    if (design.surface !== "web/app") throw new Error("expected web/app");
    const direction = design.workspace.directions[0]!;
    const sourceRoot = path.join(paths.root, "directions", direction.id, "source");
    const indexPath = path.join(sourceRoot, "index.html");
    await writeFile(indexPath, (await readFile(indexPath, "utf8")).replace(
      "</body>",
      '<iframe srcdoc="&lt;iframe srcdoc=&quot;&amp;lt;img src=&amp;quot;https://evil.example/nested.png&amp;quot;&amp;gt;&quot;&gt;&lt;/iframe&gt;"></iframe></body>',
    ), "utf8");
    direction.sourceHash = await sourceTreeHash(sourceRoot);
    await writeJsonAtomic(paths.design, design);
    await commitProjectTree(projectDir);
    const before = await evidenceSnapshot(projectDir);

    const first = await previewCheckProject(projectDir);
    const second = await previewCheckProject(projectDir);

    expect(first).toEqual(second);
    expect(first.status).toBe("reject");
    expect(first.findings).toEqual(expect.arrayContaining([
      expect.objectContaining({ code: "unsafe-source", target: "index.html" }),
    ]));
    expect(await evidenceSnapshot(projectDir)).toEqual(before);
  }, 30_000);

  it("rejects a fatal console error", async () => {
    const { projectDir } = await createRenderedProject("preview-console", async (sourceDir) => {
      const indexPath = path.join(sourceDir, "index.html");
      await writeFile(
        indexPath,
        (await readFile(indexPath, "utf8")).replace("</body>", '<script>console.error("fatal draft error")</script></body>'),
        "utf8",
      );
    });
    await seedFinalEvidenceSentinels(projectDir);
    const before = await evidenceSnapshot(projectDir);
    const result = await previewCheckProject(projectDir);
    expect(result.status).toBe("reject");
    expect(result.findings).toEqual(expect.arrayContaining([
      expect.objectContaining({ code: "fatal-console", message: expect.stringContaining("fatal draft error") }),
    ]));
    expect(await evidenceSnapshot(projectDir)).toEqual(before);
  }, 30_000);

  it("rejects a missing required stable node", async () => {
    const { projectDir } = await createRenderedProject("preview-node");
    await rewriteSelectedArtifact(projectDir, (html) => html.replace('data-cxd-node="hero.title"', "data-preview-node=\"hero.title\""));
    const result = await previewCheckProject(projectDir);
    expect(result.status).toBe("reject");
    expect(result.findings).toEqual(expect.arrayContaining([
      expect.objectContaining({ code: "stable-node-count", target: "hero.title" }),
    ]));
  }, 30_000);

  it("rejects bridge channel and revision disagreement", async () => {
    const { projectDir } = await createRenderedProject("preview-bridge");
    await rewriteSelectedArtifact(projectDir, (html) => html.replace(
      '<script data-cxd-runtime="web-app">',
      '<script>history.replaceState(null,"",location.pathname+"?channel=wrong-channel&revision=999")</script>\n<script data-cxd-runtime="web-app">',
    ));
    await seedFinalEvidenceSentinels(projectDir);
    const result = await previewCheckProject(projectDir);
    expect(result.status).toBe("reject");
    expect(result.findings).toEqual(expect.arrayContaining([
      expect.objectContaining({ code: "bridge-mismatch" }),
    ]));
  }, 30_000);

  it("rejects a remote resource request", async () => {
    const { projectDir } = await createRenderedProject("preview-remote");
    await rewriteSelectedArtifact(projectDir, (html) => html.replace(
      "</body>",
      '<img alt="remote" src="https://evil.example/preview.png"></body>',
    ));
    const result = await previewCheckProject(projectDir);
    expect(result.status).toBe("reject");
    expect(result.findings).toEqual(expect.arrayContaining([
      expect.objectContaining({ code: "external-request", target: "https://evil.example/preview.png" }),
    ]));
  }, 30_000);

  it("rejects a failed local asset", async () => {
    const { projectDir } = await createRenderedProject("preview-asset", async (sourceDir) => {
      const indexPath = path.join(sourceDir, "index.html");
      await writeFile(
        indexPath,
        (await readFile(indexPath, "utf8")).replace("</body>", '<img alt="missing" src="missing.png"></body>'),
        "utf8",
      );
    });
    const result = await previewCheckProject(projectDir);
    expect(result.status).toBe("reject");
    expect(result.findings).toEqual(expect.arrayContaining([
      expect.objectContaining({ code: "asset-load-failed", target: expect.stringContaining("missing.png") }),
    ]));
  }, 30_000);

  it("captures a delayed fatal error during the bounded quiet window", async () => {
    const { projectDir } = await createRenderedProject("preview-delayed-console", async (sourceDir) => {
      const indexPath = path.join(sourceDir, "index.html");
      await writeFile(
        indexPath,
        (await readFile(indexPath, "utf8")).replace(
          "</body>",
          '<script>setTimeout(()=>console.error("delayed preview failure"),120)</script></body>',
        ),
        "utf8",
      );
    });
    const result = await previewCheckProject(projectDir, { quietWindowMs: 300 });
    expect(result).toMatchObject({ status: "reject" });
    expect(result.findings).toEqual(expect.arrayContaining([
      expect.objectContaining({ code: "fatal-console", message: expect.stringContaining("delayed preview failure") }),
    ]));
  }, 30_000);

  it("serves one pinned publication and reports a concurrent revision as stale", async () => {
    const { projectDir } = await createRenderedProject("preview-stale-publication");
    const mutation = new Promise<void>((resolve, reject) => {
      setTimeout(() => {
        void applyWorkspaceOperation(projectDir, {
          id: "select-during-preview",
          op: "selectDirection",
          target: "direction-a",
          expectedChange: "Advance revision while preview remains pinned",
          verification: { regions: ["full-stage"], viewports: ["desktop"] },
          baseRevision: 0,
        }, { actor: "codex" }).then(() => resolve(), reject);
      }, 120);
    });
    const result = await previewCheckProject(projectDir, { quietWindowMs: 350 });
    await mutation;
    expect(result).toMatchObject({ status: "reject", revision: 0 });
    expect(result.findings).toEqual(expect.arrayContaining([
      expect.objectContaining({ code: "stale-publication" }),
    ]));
  }, 30_000);

  it("blocks exact-origin bypasses across the network API matrix without reaching a trap server", async () => {
    const hits: string[] = [];
    const trap = createServer((request, response) => {
      hits.push(`http:${request.url ?? ""}`);
      if (request.url === "/redirect") {
        response.writeHead(302, { location: "/redirect-final" });
        response.end();
        return;
      }
      response.writeHead(200, { "content-type": request.url?.endsWith(".js") ? "text/javascript" : "text/plain" });
      response.end("ok");
    });
    trap.on("upgrade", (request, socket) => {
      hits.push(`ws:${request.url ?? ""}`);
      socket.destroy();
    });
    temporaryServers.push(trap);
    const trapPort = await listen(trap);
    const { projectDir } = await createRenderedProject("preview-network-matrix");
    await rewriteSelectedArtifact(projectDir, (html) => html.replace("</body>", `<script>
      const authority = location.host + "@127.0.0.1:${trapPort}";
      const prefixed = "http://" + authority;
      const http = "http://127.0.0.1:${trapPort}";
      const ws = "ws://127.0.0.1:${trapPort}";
      const attempt = (label, run) => { try { run(); } catch (error) { console.debug(label, error); } };
      attempt("navigation", () => { const frame=document.createElement("iframe"); frame.src=http+"/navigation"; document.body.append(frame); });
      attempt("redirect", () => { fetch(http+"/redirect").catch(()=>{}); });
      attempt("fetch", () => { fetch(http+"/fetch").catch(()=>{}); });
      attempt("xhr", () => { const xhr=new XMLHttpRequest(); xhr.open("GET",prefixed+"/xhr"); xhr.send(); });
      attempt("websocket", () => { new WebSocket(ws+"/websocket"); });
      attempt("eventsource", () => { new EventSource(http+"/eventsource"); });
      attempt("worker", () => { new Worker(http+"/worker.js"); });
      attempt("css", () => { const link=document.createElement("link"); link.rel="stylesheet"; link.href=http+"/styles.css"; document.head.append(link); });
      attempt("font", () => { const style=document.createElement("style"); style.textContent="@font-face{font-family:Trap;src:url("+http+"/font.woff2)} body{font-family:Trap}"; document.head.append(style); });
      attempt("image", () => { const image=new Image(); image.src=http+"/image.png"; document.body.append(image); });
    </script></body>`));

    const result = await previewCheckProject(projectDir, { quietWindowMs: 400 });
    const externalTargets = result.findings
      .filter(({ code }) => code === "external-request")
      .map(({ target }) => target);
    const expectedPaths = [
      "/navigation", "/redirect", "/fetch", "/xhr", "/websocket",
      "/eventsource", "/worker.js", "/styles.css", "/font.woff2", "/image.png",
    ];
    expect(expectedPaths.filter(
      (pathname) => !externalTargets.some((target) => target.includes(pathname)),
    )).toEqual([]);
    expect(hits).toEqual([]);
  }, 30_000);

  it("collects preconnection constructor attempts from a local child frame", async () => {
    const { projectDir } = await createRenderedProject("preview-frame-network");
    const frameSource = `<script>
      for (const [name, target] of [
        ["Worker", "https://frame.invalid/frame-worker.js"],
        ["EventSource", "https://frame.invalid/frame-events"],
        ["WebSocket", "wss://frame.invalid/frame-socket"],
      ]) {
        try { new globalThis[name](target); } catch {}
      }
    </script>`;
    const serializedFrameSource = JSON.stringify(frameSource)
      .replaceAll("</script>", "<\\u002fscript>");
    await rewriteSelectedArtifact(projectDir, (html) => html.replace("</body>", `<script>
      const frame = document.createElement("iframe");
      frame.srcdoc = ${serializedFrameSource};
      document.body.append(frame);
    </script></body>`));

    const result = await previewCheckProject(projectDir, { quietWindowMs: 400 });
    const externalTargets = result.findings
      .filter(({ code }) => code === "external-request")
      .map(({ target }) => target);

    expect(externalTargets).toEqual(expect.arrayContaining([
      "https://frame.invalid/frame-worker.js",
      "https://frame.invalid/frame-events",
      "wss://frame.invalid/frame-socket",
    ]));
  }, 30_000);

  it("enforces one overall timeout and releases its requested loopback port", async () => {
    const { projectDir } = await createRenderedProject("preview-overall-timeout");
    await rewriteSelectedArtifact(projectDir, (html) => html.replace(
      /<script data-cxd-runtime="web-app">[\s\S]*?<\/script>/,
      "",
    ));
    await seedFinalEvidenceSentinels(projectDir);
    const port = await reservePort();
    const before = await evidenceSnapshot(projectDir);
    const startedAt = Date.now();
    await expect(previewCheckProject(projectDir, {
      deadlineMs: 250,
      quietWindowMs: 300,
      serverPort: port,
    })).rejects.toMatchObject({ code: "verification_failed" });
    expect(Date.now() - startedAt).toBeLessThan(1_500);
    expect(await evidenceSnapshot(projectDir)).toEqual(before);

    const proof = createServer();
    await listen(proof, port);
    await closeServer(proof);
  }, 10_000);

  it("bounds a hanging resource close while releasing all other resources and timers", async () => {
    const { projectDir } = await createRenderedProject("preview-hanging-close");
    const port = await reservePort();
    const cleanupCalls: string[] = [];
    const activeTimers = new Set<ReturnType<typeof setTimeout>>();
    const startedAt = Date.now();

    const result = await previewCheckProjectInternal(projectDir, {
      deadlineMs: 3_000,
      quietWindowMs: 50,
      serverPort: port,
    }, {
      cleanupBudgetMs: 150,
      cleanupResource: async (name, close) => {
        cleanupCalls.push(name);
        if (name === "page") await new Promise<never>(() => undefined);
        else await close();
      },
      setTimer: (callback, delayMs) => {
        const timer = setTimeout(() => {
          activeTimers.delete(timer);
          callback();
        }, delayMs);
        activeTimers.add(timer);
        return timer;
      },
      clearTimer: (timer) => {
        clearTimeout(timer);
        activeTimers.delete(timer);
      },
    });

    expect(result.status).toBe("pass");
    expect(Date.now() - startedAt).toBeLessThan(3_500);
    expect(cleanupCalls).toEqual(expect.arrayContaining(["page", "context", "browser", "server"]));
    expect(activeTimers.size).toBe(0);

    const proof = createServer();
    await listen(proof, port);
    await closeServer(proof);
  }, 10_000);

  it("leaves the full publication and final evidence unchanged on an infrastructure throw", async () => {
    const { projectDir } = await createRenderedProject("preview-infrastructure-throw");
    await seedFinalEvidenceSentinels(projectDir);
    const occupied = createServer();
    temporaryServers.push(occupied);
    const port = await listen(occupied);
    const before = await evidenceSnapshot(projectDir);

    await expect(previewCheckProject(projectDir, {
      serverPort: port,
      deadlineMs: 2_000,
    })).rejects.toMatchObject({ code: "verification_failed" });

    expect(await evidenceSnapshot(projectDir)).toEqual(before);
  }, 10_000);
});

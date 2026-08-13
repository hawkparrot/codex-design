import {
  access,
  cp,
  mkdtemp,
  readdir,
  readFile,
  readlink,
  rm,
  writeFile,
} from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { chromium, type Browser, type BrowserContext, type Page } from "@playwright/test";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { readJson, sha256, writeJsonAtomic, writeTextAtomic } from "../../src/fs.js";
import {
  acquireProjectOperationLock,
  assertProjectReady,
  clonePublicationObject,
  commitProjectTree,
  compareAndSwapPublicationPointer,
  getProjectPaths,
  initializeProject,
  resolveProjectPublication,
  validatePublicationObject,
  writePublicationManifest,
} from "../../src/project.js";
import { renderProject } from "../../src/renderer.js";
import { validateDesign, validateVerificationReport } from "../../src/schema.js";
import {
  isAllowedRuntimeRequest,
  lintArtifact,
  verifyProject,
} from "../../src/verifier.js";
import * as fsModule from "../../src/fs.js";
import * as projectModule from "../../src/project.js";
import { assertDesignGateReady, publishDesignGate } from "../../src/design-gate.js";
import { applyOperation } from "../../src/operations.js";
import {
  DESIGN_GATE_REGIONS,
  DESIGN_GATE_SCREENSHOTS,
  DESIGN_GATE_STATES_OR_BEATS,
  DESIGN_GATE_VIEWPORTS,
  type DesignGateVerdictInput,
  type VerificationReport,
} from "../../src/types.js";
import { makeOperation } from "../helpers/factories.js";

const fixture = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../fixtures/animation-demo-source",
);

let root: string;

beforeEach(async () => {
  root = await mkdtemp(path.join(os.tmpdir(), "codex-design-verify-"));
  const sourceDir = path.join(root, "source");
  await cp(fixture, sourceDir, { recursive: true });
  const paths = await initializeProject({
    sourceDir,
    project: "demo",
    request: "四段式动画 demo",
    surface: "animation-demo",
  });
  await renderProject(paths.root);
});

afterEach(async () => {
  restoreBrowser();
  vi.restoreAllMocks();
  await rm(root, { recursive: true, force: true });
});

async function exists(pathname: string): Promise<boolean> {
  try {
    await access(pathname);
    return true;
  } catch {
    return false;
  }
}

async function projectPaths(): Promise<ReturnType<typeof getProjectPaths>> {
  return getProjectPaths(path.join(root, "source", ".codex-design", "demo"));
}

async function publicationSnapshot(projectDir: string): Promise<{ target: string; canvasHash: string }> {
  const publication = await resolveProjectPublication(projectDir);
  const canvasPath = path.join(publication.objectDir, "canvas.html");
  const canvasHash = sha256(await readFile(canvasPath, "utf8"));
  return { target: publication.target, canvasHash };
}

async function objectTreeHashes(objectDir: string): Promise<Map<string, string>> {
  const hashes = new Map<string, string>();
  const visit = async (directory: string, prefix: string): Promise<void> => {
    const entries = await readdir(directory, { withFileTypes: true });
    entries.sort((left, right) => left.name.localeCompare(right.name));
    for (const entry of entries) {
      const relativePath = prefix ? path.posix.join(prefix, entry.name) : entry.name;
      const filePath = path.join(directory, entry.name);
      if (entry.isDirectory()) {
        hashes.set(`${relativePath}/`, "directory");
        await visit(filePath, relativePath);
      } else if (entry.isSymbolicLink()) {
        hashes.set(relativePath, `symlink:${await readlink(filePath)}`);
      } else if (entry.isFile()) {
        hashes.set(relativePath, sha256(await readFile(filePath)));
      } else {
        hashes.set(relativePath, "other");
      }
    }
  };
  await visit(objectDir, "");
  return hashes;
}

async function hiddenObjectNames(controlDir: string, project: string): Promise<string[]> {
  const entries = await readdir(controlDir, { withFileTypes: true });
  const prefix = `.${project}.`;
  const suffix = ".object";
  return entries
    .filter((entry) => entry.isDirectory() && entry.name.startsWith(prefix) && entry.name.endsWith(suffix))
    .map((entry) => entry.name)
    .sort();
}

async function assertPublicationInvariant(
  projectDir: string,
  before: {
    target: string;
    objectHashes: Map<string, string>;
    hiddenObjects: string[];
  },
): Promise<void> {
  const publication = await resolveProjectPublication(projectDir);
  expect(publication.target).toBe(before.target);

  const afterHashes = await objectTreeHashes(publication.objectDir);
  expect(afterHashes).toEqual(before.objectHashes);

  const afterHidden = await hiddenObjectNames(publication.controlDir, publication.project);
  expect(afterHidden).toEqual(before.hiddenObjects);

  await expect(assertProjectReady(projectDir)).resolves.toBeDefined();
}

async function readyPaths(): Promise<ReturnType<typeof getProjectPaths>> {
  const paths = await projectPaths();
  await commitProjectTree(paths.root);
  return paths;
}

// --- Playwright mocking for failure-boundary tests ---

interface FakeBrowser {
  browser: Browser;
  context: BrowserContext;
  page: Page;
  screenshotPaths: string[];
}

interface FakeBrowserOptions {
  screenshotContent?: string;
  screenshotError?: string;
  newContextError?: string;
  newPageError?: string;
  gotoError?: string;
  evaluateError?: string;
  decodeFailures?: string[];
  missingDesignNodeAtInspection?: number;
  horizontalScrollAtInspection?: number;
  primaryLossAtInspection?: number;
  runtimeApplyOperationAvailable?: boolean;
  runtimeOperationNoop?: boolean;
  runtimeMarkerDistinct?: boolean;
  runtimeRestoreMalformed?: boolean;
  reducedMotionTransitionDuration?: string;
  captureTargetCount?: number;
  captureTargetVisible?: boolean;
  failedStep?: number;
  pageCloseError?: string;
  contextCloseError?: string;
  browserCloseError?: string;
}

let activeFake: FakeBrowser | undefined;
let launchSpy: ReturnType<typeof vi.spyOn> | undefined;

function createFakeBrowser(overrides?: FakeBrowserOptions): { browser: Browser; fake: FakeBrowser } {
  const screenshotPaths: string[] = [];
  let designNodeInspection = 0;
  let layoutInspection = 0;
  let regionInspection = 0;

  const locator = {
    count: vi.fn().mockResolvedValue(overrides?.captureTargetCount ?? 1),
    isVisible: vi.fn().mockResolvedValue(overrides?.captureTargetVisible ?? true),
    screenshot: vi.fn().mockImplementation(async (options: { path?: string }) => {
      if (overrides?.screenshotError) {
        throw new Error(overrides.screenshotError);
      }
      const buffer = Buffer.from(overrides?.screenshotContent ?? "fake-png");
      if (options?.path) {
        screenshotPaths.push(options.path);
        await writeFile(options.path, buffer);
      }
      return buffer;
    }),
  };

  const page = {
    on: vi.fn().mockResolvedValue(undefined),
    route: vi.fn().mockResolvedValue(undefined),
    goto: vi.fn().mockImplementation(async () => {
      if (overrides?.gotoError) {
        throw new Error(overrides.gotoError);
      }
      return undefined;
    }),
    waitForTimeout: vi.fn().mockResolvedValue(undefined),
    evaluate: vi.fn().mockImplementation(async (fn: unknown, argument?: unknown) => {
      if (overrides?.evaluateError) {
        throw new Error(overrides.evaluateError);
      }
      const source = typeof fn === "function" ? fn.toString() : String(fn);
      if (source.includes("document.fonts.ready")) {
        return overrides?.decodeFailures ?? [];
      }
      if (source.includes("nodeIds.map")) {
        designNodeInspection += 1;
        return (argument as string[]).map((id, index) => ({
          id,
          count: overrides?.missingDesignNodeAtInspection === designNodeInspection && index === 0
            ? 0
            : 1,
        }));
      }
      if (source.includes("CodexDesign") && source.includes("applyOperation")) {
        if (overrides?.runtimeApplyOperationAvailable === false) {
          return { available: false };
        }
        return {
          available: true,
          targetReady: true,
          resultOk: true,
          persisted: true,
          revisionMatches: true,
          markerWasDistinct: overrides?.runtimeMarkerDistinct ?? true,
          changed: !(overrides?.runtimeOperationNoop ?? false),
          stateChanged: !(overrides?.runtimeOperationNoop ?? false),
          restoreOk: true,
          restorePersisted: !(overrides?.runtimeRestoreMalformed ?? false),
          restoreRevisionMatches: !(overrides?.runtimeRestoreMalformed ?? false),
          restored: true,
          stateRestored: true,
        };
      }
      if (source.includes("returned === step")) {
        return argument === overrides?.failedStep
          ? { ok: false, issue: `controlled step ${String(argument)} failure` }
          : { ok: true };
      }
      if (
        source.includes("[data-cxd-stage]")
        && source.includes("report.summary")
        && source.includes("regions[2]")
      ) {
        regionInspection += 1;
        return {
          stage: { count: 1, visible: true, area: 1000 },
          sheet: {
            count: 1,
            visible: true,
            area: overrides?.primaryLossAtInspection === regionInspection ? 100 : 400,
          },
          summary: { count: 1, visible: true, area: 100 },
        };
      }
      if (source.includes("playingAfterReplay")) {
        return {
          ok: true,
          pausedAt: 0,
          stillPausedAt: 0,
          replayedAt: 0,
          playingAfterReplay: true,
          afterReplay: 1,
        };
      }
      if (source.includes("prefers-reduced-motion")) {
        return {
          mediaMatches: true,
          styles: [{
            animationName: "none",
            animationDuration: "0s",
            transitionDuration: overrides?.reducedMotionTransitionDuration ?? "0s",
          }],
        };
      }
      if (source.includes("scrollWidth") || source.includes("getBoundingClientRect")) {
        layoutInspection += 1;
        return {
          horizontalScroll: overrides?.horizontalScrollAtInspection === layoutInspection,
          verticalScroll: false,
          clippedNodes: [],
          overflowingText: [],
        };
      }
      return undefined;
    }),
    setViewportSize: vi.fn().mockResolvedValue(undefined),
    emulateMedia: vi.fn().mockResolvedValue(undefined),
    locator: vi.fn().mockReturnValue(locator),
    close: vi.fn().mockImplementation(async () => {
      if (overrides?.pageCloseError) {
        throw new Error(overrides.pageCloseError);
      }
      return undefined;
    }),
  } as unknown as Page;

  const context = {
    newPage: vi.fn().mockImplementation(async () => {
      if (overrides?.newPageError) {
        throw new Error(overrides.newPageError);
      }
      return page;
    }),
    close: vi.fn().mockImplementation(async () => {
      if (overrides?.contextCloseError) {
        throw new Error(overrides.contextCloseError);
      }
      return undefined;
    }),
  } as unknown as BrowserContext;

  const browser = {
    newContext: vi.fn().mockImplementation(async () => {
      if (overrides?.newContextError) {
        throw new Error(overrides.newContextError);
      }
      return context;
    }),
    close: vi.fn().mockImplementation(async () => {
      if (overrides?.browserCloseError) {
        throw new Error(overrides.browserCloseError);
      }
      return undefined;
    }),
  } as unknown as Browser;

  const fake: FakeBrowser = { browser, context, page, screenshotPaths };
  activeFake = fake;
  return { browser, fake };
}

function mockBrowser(overrides?: FakeBrowserOptions): FakeBrowser {
  const { browser, fake } = createFakeBrowser(overrides);
  launchSpy = vi.spyOn(chromium, "launch").mockResolvedValue(browser);
  return fake;
}

function restoreBrowser(): void {
  activeFake = undefined;
  launchSpy?.mockRestore();
  launchSpy = undefined;
}

function designGateVerdict(report: VerificationReport): DesignGateVerdictInput {
  return {
    status: "pass",
    blocking: [],
    warnings: report.warnings,
    evidence: {
      artifact: "canvas.html",
      viewports: [...DESIGN_GATE_VIEWPORTS],
      states_or_beats: [...DESIGN_GATE_STATES_OR_BEATS],
      regions: [...DESIGN_GATE_REGIONS],
      screenshots: [...DESIGN_GATE_SCREENSHOTS],
      console: "clean",
      lint: "clean",
      reference_role: report.evidence.referenceRole,
    },
    next_action: "export",
  };
}

describe("verifyProject", () => {
  it("statically allows only the exact generated data favicon", async () => {
    const paths = await projectPaths();
    const html = await readFile(paths.canvas, "utf8");
    const design = validateDesign(await readJson(paths.design));

    const baseline = lintArtifact(html, design);
    expect(baseline.findings).not.toEqual(
      expect.arrayContaining([
        expect.objectContaining({ issue: expect.stringContaining("data:") }),
      ]),
    );

    const unsafe = lintArtifact(
      html
        .replace("</body>", '<img src="data:,evil"><a href="//evil.example">bad</a></body>'),
      design,
    );
    expect(unsafe.findings).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ issue: expect.stringContaining("data:") }),
        expect.objectContaining({ issue: expect.stringContaining("protocol-relative") }),
      ]),
    );
  });

  it("allows runtime requests only inside the canonical publication root", async () => {
    const paths = await projectPaths();
    const localCanvas = pathToFileURL(path.join(paths.root, "canvas.html")).href;
    const sibling = pathToFileURL(`${paths.root}-evil/secret.txt`).href;

    expect(isAllowedRuntimeRequest(localCanvas, paths.root)).toBe(true);
    expect(isAllowedRuntimeRequest("about:blank", paths.root)).toBe(true);
    expect(isAllowedRuntimeRequest("data:,", paths.root)).toBe(true);
    expect(isAllowedRuntimeRequest("data:,evil", paths.root)).toBe(false);
    expect(isAllowedRuntimeRequest(sibling, paths.root)).toBe(false);
    expect(isAllowedRuntimeRequest("https://evil.example/asset.png", paths.root)).toBe(false);
  });

  it("publishes a reject report when an image cannot decode", async () => {
    mockBrowser({ decodeFailures: ["file:///publication/broken.png"] });
    const paths = await readyPaths();
    const before = await resolveProjectPublication(paths.root);

    const report = await verifyProject(paths.root);

    expect(report.status).toBe("reject");
    expect(report.blocking).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          target: "image",
          issue: expect.stringContaining("broken.png"),
        }),
      ]),
    );
    const after = await resolveProjectPublication(paths.root);
    expect(after.target).not.toBe(before.target);
    expect(validateVerificationReport(await readJson(paths.report))).toEqual(report);
  });

  it("checks real DOM node uniqueness at every desktop beat", async () => {
    mockBrowser({ missingDesignNodeAtInspection: 2 });
    const paths = await readyPaths();

    const report = await verifyProject(paths.root);

    expect(report.status).toBe("reject");
    expect(report.blocking).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          issue: expect.stringContaining("missing from the real DOM"),
        }),
      ]),
    );
  });

  it("checks layout at every desktop beat", async () => {
    mockBrowser({ horizontalScrollAtInspection: 2 });
    const paths = await readyPaths();

    const report = await verifyProject(paths.root);

    expect(report.status).toBe("fixable");
    expect(report.blocking).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          target: "1440x900/evidence",
          issue: expect.stringContaining("horizontal scroll"),
        }),
      ]),
    );
  });

  it("checks primary-subject dominance at every desktop beat", async () => {
    mockBrowser({ primaryLossAtInspection: 2 });
    const paths = await readyPaths();

    const report = await verifyProject(paths.root);

    expect(report.status).toBe("reject");
    expect(report.blocking).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          issue: expect.stringContaining("1440x900/evidence"),
        }),
      ]),
    );
  });

  it("rejects when the real CodexDesign.applyOperation hook is unavailable", async () => {
    mockBrowser({ runtimeApplyOperationAvailable: false });
    const paths = await readyPaths();

    const report = await verifyProject(paths.root);

    expect(report.status).toBe("reject");
    expect(report.blocking).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          target: "window.CodexDesign.applyOperation",
          issue: expect.stringContaining("missing from the real page"),
        }),
      ]),
    );
  });

  it("rejects a CodexDesign.applyOperation hook that is present but does not mutate", async () => {
    mockBrowser({ runtimeOperationNoop: true });
    const paths = await readyPaths();

    const report = await verifyProject(paths.root);

    expect(report.status).toBe("reject");
    expect(report.blocking).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          target: "window.CodexDesign.applyOperation",
          issue: expect.stringContaining("did not apply and restore"),
        }),
      ]),
    );
  });

  it.each([
    ["uses a preview marker that is not distinct", { runtimeMarkerDistinct: false }],
    ["returns an incomplete restore result", { runtimeRestoreMalformed: true }],
  ])("rejects a CodexDesign.applyOperation hook that %s", async (_label, options) => {
    mockBrowser(options);
    const paths = await readyPaths();

    const report = await verifyProject(paths.root);

    expect(report.status).toBe("reject");
    expect(report.blocking).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          target: "window.CodexDesign.applyOperation",
          issue: expect.stringContaining("did not apply and restore"),
        }),
      ]),
    );
  });

  it("rejects a replay probe that exceeds the verification wait budget", async () => {
    mockBrowser();
    const paths = await projectPaths();
    const design = validateDesign(await readJson(paths.design));
    design.animation.beats[1]!.timeMs = 4_900;
    design.animation.beats[2]!.timeMs = 9_400;
    design.animation.beats[3]!.timeMs = 13_900;
    await writeJsonAtomic(paths.design, design);
    await commitProjectTree(paths.root);

    const report = await verifyProject(paths.root);

    expect(report.status).toBe("reject");
    expect(report.blocking).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          target: "animation controls",
          issue: expect.stringContaining("wait budget"),
        }),
      ]),
    );
    expect(report.evidence.statesOrBeats).not.toContain("pause");
    expect(report.evidence.statesOrBeats).not.toContain("replay");
  });

  it("publishes reject evidence for a duplicate capture target instead of throwing", async () => {
    mockBrowser({ captureTargetCount: 2 });
    const paths = await readyPaths();

    const report = await verifyProject(paths.root);

    expect(report.status).toBe("reject");
    expect(report.blocking).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          target: "[data-cxd-stage]",
          issue: expect.stringContaining("2 real elements"),
        }),
      ]),
    );
    expect(report.evidence.viewports).toEqual([]);
  });

  it("publishes reject evidence for a hidden capture target instead of throwing", async () => {
    mockBrowser({ captureTargetVisible: false });
    const paths = await readyPaths();

    const report = await verifyProject(paths.root);

    expect(report.status).toBe("reject");
    expect(report.blocking).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          target: "[data-cxd-stage]",
          issue: expect.stringContaining("not visible"),
        }),
      ]),
    );
  });

  it("reports only beat states that were actually captured", async () => {
    mockBrowser({ failedStep: 1 });
    const paths = await readyPaths();

    const report = await verifyProject(paths.root);

    expect(report.status).toBe("reject");
    expect(report.evidence.statesOrBeats).not.toContain("evidence");
    expect(report.evidence.statesOrBeats).toEqual(
      expect.arrayContaining(["poster", "fold", "final", "pause", "replay", "reduced-motion"]),
    );
  });

  it("detects a nonzero later reduced-motion transition duration", async () => {
    mockBrowser({ reducedMotionTransitionDuration: "0s, 1s" });
    const paths = await readyPaths();

    const report = await verifyProject(paths.root);

    expect(report.status).not.toBe("pass");
    expect(report.blocking).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          target: "reduced-motion",
        }),
      ]),
    );
  });

  it("captures the required animation evidence and passes a sound artifact", async () => {
    const paths = await readyPaths();
    const report = await verifyProject(paths.root);
    const persisted = validateVerificationReport(await readJson(paths.report));
    const design = validateDesign(await readJson(paths.design));

    expect(report.status).toBe("pass");
    expect(report.blocking).toEqual([]);
    expect(report.evidence.viewports).toEqual(["1440x900", "390x844"]);
    expect(report.evidence.statesOrBeats).toEqual([
      "poster",
      "evidence",
      "fold",
      "final",
      "pause",
      "replay",
      "reduced-motion",
    ]);
    expect(report.evidence.screenshots).toHaveLength(8);
    expect(persisted).toEqual(report);
    expect(design.verification.status).toBe("pass");
  });

  it("preserves a design gate when mocked re-verification reproduces every binding", async () => {
    mockBrowser();
    const paths = await readyPaths();
    const firstReport = await verifyProject(paths.root);
    await publishDesignGate(paths.root, designGateVerdict(firstReport));
    const gateBefore = await readFile(paths.designGate, "utf8");

    const secondReport = await verifyProject(paths.root);

    expect(secondReport).toEqual(firstReport);
    expect(await readFile(paths.designGate, "utf8")).toBe(gateBefore);
    await expect(assertDesignGateReady(paths.root)).resolves.toBeDefined();
  });

  it.each([
    ["evidence bytes", { screenshotContent: "changed-fake-png" }, "pass"],
    ["verification report", { runtimeOperationNoop: true }, "reject"],
  ] as const)(
    "removes a design gate when mocked re-verification changes %s",
    async (_label, secondRunOptions, expectedStatus) => {
      mockBrowser();
      const paths = await readyPaths();
      const firstReport = await verifyProject(paths.root);
      await publishDesignGate(paths.root, designGateVerdict(firstReport));
      expect(await exists(paths.designGate)).toBe(true);

      restoreBrowser();
      mockBrowser(secondRunOptions);
      const secondReport = await verifyProject(paths.root);

      expect(secondReport.status).toBe(expectedStatus);
      expect(await exists(paths.designGate)).toBe(false);
      await expect(assertDesignGateReady(paths.root)).rejects.toEqual(
        expect.objectContaining({ code: "schema_invalid" }),
      );
    },
  );

  it("reports horizontal overflow as fixable", async () => {
    const paths = await readyPaths();
    const html = await readFile(paths.canvas, "utf8");
    await writeTextAtomic(
      paths.canvas,
      html.replace("</head>", "<style>body{width:200vw}</style></head>"),
    );
    await commitProjectTree(paths.root);

    const report = await verifyProject(paths.root);

    expect(report.status).toBe("fixable");
    expect(report.nextAction).toBe("patch");
    expect(report.blocking).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          gate: "layout",
          target: "390x844",
          issue: expect.stringContaining("horizontal"),
        }),
      ]),
    );
  });

  it("reports vertical overflow as fixable", async () => {
    const paths = await readyPaths();
    const html = await readFile(paths.canvas, "utf8");
    await writeTextAtomic(
      paths.canvas,
      html.replace("</head>", "<style>body{height:200vh}</style></head>"),
    );
    await commitProjectTree(paths.root);

    const report = await verifyProject(paths.root);

    expect(report.status).toBe("fixable");
    expect(report.blocking).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          gate: "layout",
          target: expect.stringMatching(/1440x900|390x844/),
          issue: expect.stringContaining("vertical"),
        }),
      ]),
    );
  });

  it("reports a clipped node as fixable", async () => {
    const paths = await readyPaths();
    const html = await readFile(paths.canvas, "utf8");
    await writeTextAtomic(
      paths.canvas,
      html.replace(
        "</head>",
        "<style>[data-cxd-node='hero.title']{position:absolute;left:-999px}</style></head>",
      ),
    );
    await commitProjectTree(paths.root);

    const report = await verifyProject(paths.root);

    expect(report.status).toBe("fixable");
    expect(report.blocking).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          gate: "layout",
          target: "hero.title",
          issue: expect.stringContaining("clipped"),
        }),
      ]),
    );
  });

  it("reports overflowing text as fixable", async () => {
    const paths = await readyPaths();
    const html = await readFile(paths.canvas, "utf8");
    await writeTextAtomic(
      paths.canvas,
      html.replace(
        "</head>",
        "<style>.overflow-test{width:20px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}</style></head>",
      ).replace(
        '<div class="beat-status"',
        '<div class="overflow-test" data-cxd-node="overflow.test">this text is intentionally far too long for its tiny box</div><div class="beat-status"',
      ),
    );
    await commitProjectTree(paths.root);

    const report = await verifyProject(paths.root);

    expect(report.status).toBe("fixable");
    expect(report.blocking).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          gate: "layout",
          target: "overflow.test",
          issue: expect.stringContaining("overflow"),
        }),
      ]),
    );
  });

  it("reports ordinary stable-node overflow without nowrap or ellipsis", async () => {
    const paths = await readyPaths();
    const html = await readFile(paths.canvas, "utf8");
    await writeTextAtomic(
      paths.canvas,
      html.replace(
        "</head>",
        "<style>.overflow-plain{position:absolute;top:0;left:0;width:10px;height:10px;font-size:80px;line-height:1;overflow:visible;white-space:normal}</style></head>",
      ).replace(
        /<article class="report-sheet"[^>]*>/,
        (match) => `${match}<div class="overflow-plain" data-cxd-node="overflow.plain">Overflow</div>`,
      ),
    );
    await commitProjectTree(paths.root);

    const report = await verifyProject(paths.root);

    expect(report.status).toBe("fixable");
    expect(report.blocking).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          gate: "layout",
          target: "overflow.plain",
          issue: expect.stringContaining("overflow"),
        }),
      ]),
    );
  });

  it("rejects a design node that only appears in an HTML comment", async () => {
    const paths = await readyPaths();
    const html = await readFile(paths.canvas, "utf8");
    await writeTextAtomic(
      paths.canvas,
      html.replace(
        /data-cxd-node=["']hero\.title["']/g,
        'data-cxd-node="hero.title.gone"',
      ).replace(
        "</body>",
        '<!-- data-cxd-node="hero.title" --></body>',
      ),
    );
    await commitProjectTree(paths.root);

    const report = await verifyProject(paths.root);

    expect(report.status).not.toBe("pass");
    expect(report.blocking).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          target: "hero.title",
          issue: expect.stringContaining("missing"),
        }),
      ]),
    );
  });

  it("rejects duplicate design node elements", async () => {
    const paths = await readyPaths();
    const html = await readFile(paths.canvas, "utf8");
    await writeTextAtomic(
      paths.canvas,
      html.replace(
        "</body>",
        "<div data-cxd-node='hero.title'>duplicate</div></body>",
      ),
    );
    await commitProjectTree(paths.root);

    const report = await verifyProject(paths.root);

    expect(report.status).not.toBe("pass");
    expect(report.blocking.length).toBeGreaterThan(0);
  });

  it("rejects hidden report.sheet or report.summary crop targets", async () => {
    const paths = await readyPaths();
    const html = await readFile(paths.canvas, "utf8");
    await writeTextAtomic(
      paths.canvas,
      html.replace(
        "</head>",
        "<style>[data-cxd-node='report.summary']{display:none}</style></head>",
      ),
    );
    await commitProjectTree(paths.root);

    const report = await verifyProject(paths.root);

    expect(report.status).not.toBe("pass");
    expect(report.blocking).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          target: expect.stringMatching(/report\.(sheet|summary)/),
          issue: expect.stringMatching(/hidden|missing|visible/i),
        }),
      ]),
    );
  }, 30000);

  it("does not claim a required region that is hidden only on mobile", async () => {
    const paths = await readyPaths();
    const html = await readFile(paths.canvas, "utf8");
    await writeTextAtomic(
      paths.canvas,
      html.replace(
        "</head>",
        "<style>@media(max-width:760px){[data-cxd-node='report.sheet']{display:none}}</style></head>",
      ),
    );
    await commitProjectTree(paths.root);

    const report = await verifyProject(paths.root);

    expect(report.status).not.toBe("pass");
    expect(report.evidence.regions).not.toContain("report.sheet");
    expect(report.blocking).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          target: "report.sheet",
          issue: expect.stringContaining("390x844"),
        }),
      ]),
    );
  }, 30000);

  it("rejects a primary subject that no longer dominates the composition", async () => {
    const paths = await readyPaths();
    const html = await readFile(paths.canvas, "utf8");
    await writeTextAtomic(
      paths.canvas,
      html.replace(
        "</head>",
        "<style>[data-cxd-node='report.sheet']{width:80px!important;height:80px!important;min-height:0!important;aspect-ratio:auto!important}</style></head>",
      ),
    );
    await commitProjectTree(paths.root);

    const report = await verifyProject(paths.root);

    expect(report.status).toBe("reject");
    expect(report.blocking).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          target: "student learning report sheet",
          issue: expect.stringContaining("does not dominate"),
        }),
      ]),
    );
  }, 30000);

  it("rejects a missing QA hook", async () => {
    const paths = await readyPaths();
    const html = await readFile(paths.canvas, "utf8");
    await writeTextAtomic(
      paths.canvas,
      html.replace(/window\.setDemoStep/g, "window.missingSetDemoStep"),
    );
    await commitProjectTree(paths.root);

    const report = await verifyProject(paths.root);

    expect(report.status).toBe("reject");
    expect(report.blocking).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          gate: "runtime",
          target: "window.setDemoStep",
          issue: expect.stringContaining("missing"),
        }),
      ]),
    );
  });

  it("reports a missing crop target as blocking", async () => {
    const paths = await readyPaths();
    const html = await readFile(paths.canvas, "utf8");
    await writeTextAtomic(
      paths.canvas,
      html.replace(
        /data-cxd-node=["']report\.sheet["']/g,
        'data-cxd-node="report.sheet.gone"',
      ),
    );
    await commitProjectTree(paths.root);

    const report = await verifyProject(paths.root);

    expect(report.status).not.toBe("pass");
    expect(report.blocking.length).toBeGreaterThan(0);
  });

  it("rejects a non-deterministic poster capture", async () => {
    const paths = await readyPaths();
    const html = await readFile(paths.canvas, "utf8");
    await writeTextAtomic(
      paths.canvas,
      html.replace(
        "</body>",
        "<script>setInterval(() => { const el = document.querySelector(\"[data-cxd-node='hero.title']\"); if (el) el.style.opacity = String(0.5 + Math.random() * 0.5); }, 10);</script></body>",
      ),
    );
    await commitProjectTree(paths.root);

    const report = await verifyProject(paths.root);

    expect(report.status).toBe("reject");
    expect(report.blocking).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          gate: "runtime",
          target: "poster",
          issue: expect.stringContaining("deterministic"),
        }),
      ]),
    );
  });

  it("rejects reduced-motion failure", async () => {
    const paths = await readyPaths();
    const html = await readFile(paths.canvas, "utf8");
    await writeTextAtomic(
      paths.canvas,
      html.replace("@media (prefers-reduced-motion: reduce)", "@media (prefers-reduced-motion: no-preference)"),
    );
    await commitProjectTree(paths.root);

    const report = await verifyProject(paths.root);

    expect(report.status).toBe("reject");
    expect(report.blocking).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          gate: "runtime",
          target: "reduced-motion",
          issue: expect.stringContaining("reduced-motion"),
        }),
      ]),
    );
  });

  it("rejects pause/replay failure", async () => {
    const paths = await readyPaths();
    const html = await readFile(paths.canvas, "utf8");
    await writeTextAtomic(
      paths.canvas,
      html.replace(
        "window.pauseDemo = () => { clearTimers();",
        "window.pauseDemo = () => { clearTimers(); return -1;",
      ),
    );
    await commitProjectTree(paths.root);

    const report = await verifyProject(paths.root);

    expect(report.status).toBe("reject");
    expect(report.blocking).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          gate: "runtime",
          target: "animation controls",
          issue: expect.stringContaining("pause or replay"),
        }),
      ]),
    );
  });

  it("rejects replay that resets to step 0 but does not resume progression", async () => {
    const paths = await readyPaths();
    const html = await readFile(paths.canvas, "utf8");
    await writeTextAtomic(
      paths.canvas,
      html.replace(
        "window.replayDemo = () => { window.setDemoStep(0); return window.playDemo(); }",
        "window.replayDemo = () => { window.setDemoStep(0); return 0; }",
      ),
    );
    await commitProjectTree(paths.root);

    const report = await verifyProject(paths.root);

    expect(report.status).toBe("reject");
    expect(report.blocking).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          gate: "runtime",
          target: "animation controls",
          issue: expect.stringContaining("replay"),
        }),
      ]),
    );
  });

  it("rejects console errors", async () => {
    const paths = await readyPaths();
    const html = await readFile(paths.canvas, "utf8");
    await writeTextAtomic(
      paths.canvas,
      html.replace("</body>", "<script>console.error('render failure')</script></body>"),
    );
    await commitProjectTree(paths.root);

    const report = await verifyProject(paths.root);

    expect(report.status).toBe("reject");
    expect(report.blocking).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ target: "console", issue: expect.stringContaining("render failure") }),
      ]),
    );
  });

  it("rejects console warnings", async () => {
    const paths = await readyPaths();
    const html = await readFile(paths.canvas, "utf8");
    await writeTextAtomic(
      paths.canvas,
      html.replace("</body>", "<script>console.warn('deprecation warning')</script></body>"),
    );
    await commitProjectTree(paths.root);

    const report = await verifyProject(paths.root);

    expect(report.status).toBe("reject");
    expect(report.blocking).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          target: "console",
          issue: expect.stringContaining("deprecation warning"),
        }),
      ]),
    );
  });

  it("rejects page errors", async () => {
    const paths = await readyPaths();
    const html = await readFile(paths.canvas, "utf8");
    await writeTextAtomic(
      paths.canvas,
      html.replace(
        "</body>",
        "<script>setTimeout(() => { throw new Error('canvas exception') }, 0)</script></body>",
      ),
    );
    await commitProjectTree(paths.root);

    const report = await verifyProject(paths.root);

    expect(report.status).toBe("reject");
    expect(report.blocking).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ target: "pageerror", issue: expect.stringContaining("canvas exception") }),
      ]),
    );
  });

  it("rejects failed network requests", async () => {
    const paths = await readyPaths();
    const html = await readFile(paths.canvas, "utf8");
    await writeTextAtomic(
      paths.canvas,
      html.replace("</body>", "<img src='assets/missing-asset.png' alt=''></body>"),
    );
    await commitProjectTree(paths.root);

    const report = await verifyProject(paths.root);

    expect(report.status).toBe("reject");
    expect(report.blocking).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          target: "network",
          issue: expect.stringContaining("missing-asset.png"),
        }),
      ]),
    );
  });

  it("rejects external network requests", async () => {
    const paths = await readyPaths();
    const html = await readFile(paths.canvas, "utf8");
    await writeTextAtomic(
      paths.canvas,
      html.replace("</body>", "<img src='https://tracker.example.com/pixel.png' alt=''></body>"),
    );
    await commitProjectTree(paths.root);

    const report = await verifyProject(paths.root);

    expect(report.status).toBe("reject");
    expect(report.blocking).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          target: "network",
          issue: expect.stringContaining("tracker.example.com"),
        }),
      ]),
    );
  });

  it("allows the exact data-favicon but rejects other data: resources", async () => {
    const paths = await readyPaths();
    const html = await readFile(paths.canvas, "utf8");
    await writeTextAtomic(
      paths.canvas,
      html.replace(
        "</head>",
        "<link rel=\"stylesheet\" href='data:text/html,evil'></head>",
      ).replace(
        "</body>",
        "<a href=\"//evil.example\" style=\"display:none\">bad</a></body>",
      ),
    );
    await commitProjectTree(paths.root);

    const report = await verifyProject(paths.root);

    expect(report.status).not.toBe("pass");
    expect(report.blocking).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          target: "canvas.html",
          issue: expect.stringContaining("data:"),
        }),
        expect.objectContaining({
          target: "canvas.html",
          issue: expect.stringContaining("protocol-relative"),
        }),
      ]),
    );
    // The exact favicon link that the renderer emits must remain allowed.
    expect(html).toContain('<link rel="icon" href="data:,">');
  });

  // --- Failure-boundary tests: any infrastructure failure must leave public tree unchanged ---

  it("leaves the public tree unchanged when screenshot capture fails", async () => {
    mockBrowser({ screenshotError: "selector not visible" });
    const paths = await readyPaths();
    const publication = await resolveProjectPublication(paths.root);
    const before = {
      target: publication.target,
      objectHashes: await objectTreeHashes(publication.objectDir),
      hiddenObjects: await hiddenObjectNames(publication.controlDir, publication.project),
    };

    await expect(verifyProject(paths.root)).rejects.toThrow();

    await assertPublicationInvariant(paths.root, before);
  });

  it("leaves the public tree unchanged when report write fails", async () => {
    mockBrowser();
    const paths = await readyPaths();
    const publication = await resolveProjectPublication(paths.root);
    const before = {
      target: publication.target,
      objectHashes: await objectTreeHashes(publication.objectDir),
      hiddenObjects: await hiddenObjectNames(publication.controlDir, publication.project),
    };
    const originalWriteJsonAtomic = fsModule.writeJsonAtomic;

    const writeJsonAtomicSpy = vi
      .spyOn(fsModule, "writeJsonAtomic")
      .mockImplementation(async (filePath: string, data: unknown) => {
        if (filePath.includes("verification/report.json")) {
          throw new Error("controlled report write failure");
        }
        return originalWriteJsonAtomic(filePath, data);
      });

    await expect(verifyProject(paths.root)).rejects.toThrow("controlled report write failure");
    expect(writeJsonAtomicSpy).toHaveBeenCalled();

    await assertPublicationInvariant(paths.root, before);
  });

  it("leaves the public tree unchanged when design write fails", async () => {
    mockBrowser();
    const paths = await readyPaths();
    const publication = await resolveProjectPublication(paths.root);
    const before = {
      target: publication.target,
      objectHashes: await objectTreeHashes(publication.objectDir),
      hiddenObjects: await hiddenObjectNames(publication.controlDir, publication.project),
    };
    const originalWriteJsonAtomic = fsModule.writeJsonAtomic;

    const writeJsonAtomicSpy = vi
      .spyOn(fsModule, "writeJsonAtomic")
      .mockImplementation(async (filePath: string, data: unknown) => {
        if (filePath.includes("design.cxd.json")) {
          throw new Error("controlled design write failure");
        }
        return originalWriteJsonAtomic(filePath, data);
      });

    await expect(verifyProject(paths.root)).rejects.toThrow("controlled design write failure");
    expect(writeJsonAtomicSpy).toHaveBeenCalled();

    await assertPublicationInvariant(paths.root, before);
  });

  it("leaves the public tree unchanged when finalization fails", async () => {
    mockBrowser();
    const paths = await readyPaths();
    const publication = await resolveProjectPublication(paths.root);
    const before = {
      target: publication.target,
      objectHashes: await objectTreeHashes(publication.objectDir),
      hiddenObjects: await hiddenObjectNames(publication.controlDir, publication.project),
    };

    const validatePublicationObjectSpy = vi
      .spyOn(projectModule, "validatePublicationObject")
      .mockRejectedValueOnce(new Error("controlled finalize failure"));

    await expect(verifyProject(paths.root)).rejects.toThrow("controlled finalize failure");
    expect(validatePublicationObjectSpy).toHaveBeenCalled();

    await assertPublicationInvariant(paths.root, before);
  });

  it("leaves the public tree unchanged when publication swap fails", async () => {
    mockBrowser();
    const paths = await readyPaths();
    const publication = await resolveProjectPublication(paths.root);
    const before = {
      target: publication.target,
      objectHashes: await objectTreeHashes(publication.objectDir),
      hiddenObjects: await hiddenObjectNames(publication.controlDir, publication.project),
    };

    const compareAndSwapPublicationPointerSpy = vi
      .spyOn(projectModule, "compareAndSwapPublicationPointer")
      .mockRejectedValueOnce(new Error("controlled CAS failure"));

    await expect(verifyProject(paths.root)).rejects.toThrow("controlled CAS failure");
    expect(compareAndSwapPublicationPointerSpy).toHaveBeenCalled();

    await assertPublicationInvariant(paths.root, before);
  });

  it("leaves the public tree unchanged when browser launch fails", async () => {
    const paths = await readyPaths();
    const publication = await resolveProjectPublication(paths.root);
    const before = {
      target: publication.target,
      objectHashes: await objectTreeHashes(publication.objectDir),
      hiddenObjects: await hiddenObjectNames(publication.controlDir, publication.project),
    };

    launchSpy = vi.spyOn(chromium, "launch").mockRejectedValueOnce(new Error("controlled launch failure"));

    await expect(verifyProject(paths.root)).rejects.toThrow("controlled launch failure");

    await assertPublicationInvariant(paths.root, before);
  });

  it("leaves the public tree unchanged when browser.newContext fails", async () => {
    mockBrowser({ newContextError: "controlled newContext failure" });
    const paths = await readyPaths();
    const publication = await resolveProjectPublication(paths.root);
    const before = {
      target: publication.target,
      objectHashes: await objectTreeHashes(publication.objectDir),
      hiddenObjects: await hiddenObjectNames(publication.controlDir, publication.project),
    };

    await expect(verifyProject(paths.root)).rejects.toThrow("controlled newContext failure");

    await assertPublicationInvariant(paths.root, before);
  });

  it("leaves the public tree unchanged when context.newPage fails", async () => {
    mockBrowser({ newPageError: "controlled newPage failure" });
    const paths = await readyPaths();
    const publication = await resolveProjectPublication(paths.root);
    const before = {
      target: publication.target,
      objectHashes: await objectTreeHashes(publication.objectDir),
      hiddenObjects: await hiddenObjectNames(publication.controlDir, publication.project),
    };

    await expect(verifyProject(paths.root)).rejects.toThrow("controlled newPage failure");

    await assertPublicationInvariant(paths.root, before);
  });

  it("leaves the public tree unchanged when page.goto fails", async () => {
    mockBrowser({ gotoError: "controlled goto failure" });
    const paths = await readyPaths();
    const publication = await resolveProjectPublication(paths.root);
    const before = {
      target: publication.target,
      objectHashes: await objectTreeHashes(publication.objectDir),
      hiddenObjects: await hiddenObjectNames(publication.controlDir, publication.project),
    };

    await expect(verifyProject(paths.root)).rejects.toThrow("controlled goto failure");

    await assertPublicationInvariant(paths.root, before);
  });

  it("leaves the public tree unchanged when page.evaluate fails", async () => {
    mockBrowser({ evaluateError: "controlled evaluate failure" });
    const paths = await readyPaths();
    const publication = await resolveProjectPublication(paths.root);
    const before = {
      target: publication.target,
      objectHashes: await objectTreeHashes(publication.objectDir),
      hiddenObjects: await hiddenObjectNames(publication.controlDir, publication.project),
    };

    await expect(verifyProject(paths.root)).rejects.toThrow("controlled evaluate failure");

    await assertPublicationInvariant(paths.root, before);
  });

  it("leaves the public tree unchanged when manifest write fails", async () => {
    mockBrowser();
    const paths = await readyPaths();
    const publication = await resolveProjectPublication(paths.root);
    const before = {
      target: publication.target,
      objectHashes: await objectTreeHashes(publication.objectDir),
      hiddenObjects: await hiddenObjectNames(publication.controlDir, publication.project),
    };

    const writePublicationManifestSpy = vi
      .spyOn(projectModule, "writePublicationManifest")
      .mockRejectedValueOnce(new Error("controlled manifest write failure"));

    await expect(verifyProject(paths.root)).rejects.toThrow("controlled manifest write failure");
    expect(writePublicationManifestSpy).toHaveBeenCalled();

    await assertPublicationInvariant(paths.root, before);
  });

  it("closes page, context, and browser independently when one close rejects", async () => {
    mockBrowser({ pageCloseError: "page close failed" });
    const fake = activeFake!;
    const paths = await readyPaths();

    await expect(verifyProject(paths.root)).rejects.toThrow("page close failed");

    expect(fake.page.close).toHaveBeenCalled();
    expect(fake.context.close).toHaveBeenCalled();
    expect(fake.browser.close).toHaveBeenCalled();
  });

  // --- Lock/CAS transaction tests ---

  it("serializes verify-versus-verify so both complete and the final publication is coherent", async () => {
    mockBrowser();
    const paths = await readyPaths();
    const before = await publicationSnapshot(paths.root);

    const [first, second] = await Promise.allSettled([
      verifyProject(paths.root),
      verifyProject(paths.root),
    ]);

    expect(first.status).toBe("fulfilled");
    expect(second.status).toBe("fulfilled");

    const after = await publicationSnapshot(paths.root);
    expect(after.target).not.toBe(before.target);
    expect(after.canvasHash).toBe(before.canvasHash);

    const publication = await resolveProjectPublication(paths.root);
    await validatePublicationObject(publication.objectDir, publication.project);
    const report = validateVerificationReport(await readJson(paths.report));
    expect(report.status).toBe("pass");
  });

  it("serializes verify-versus-patch using real applyOperation and leaves coherent state", async () => {
    mockBrowser();
    const paths = await readyPaths();
    const before = await publicationSnapshot(paths.root);

    const operation = makeOperation({
      op: "setText",
      target: "hero.title",
      value: "Patched title for coherence test",
      baseRevision: 0,
    });

    async function patchOperation(): Promise<void> {
      await applyOperation(paths.root, operation);
    }

    const [verifyOutcome, patchOutcome] = await Promise.allSettled([
      verifyProject(paths.root),
      patchOperation(),
    ]);

    expect(verifyOutcome.status).toBe("fulfilled");
    expect(patchOutcome.status).toBe("fulfilled");

    const after = await publicationSnapshot(paths.root);
    expect(after.target).not.toBe(before.target);

    const finalPublication = await resolveProjectPublication(paths.root);
    await validatePublicationObject(finalPublication.objectDir, finalPublication.project);

    const design = validateDesign(await readJson(paths.design));
    const report = validateVerificationReport(await readJson(paths.report));
    const canvas = await readFile(paths.canvas, "utf8");

    // Coherence: design revision, report artifact hash, and rendered canvas must agree.
    expect(report.projectRevision).toBe(design.meta.revision);
    expect(report.artifactHash).toBe(sha256(canvas));
    expect(design.verification.status).toBe(report.status);
    expect(canvas).toContain("Patched title for coherence test");

    const screenshotFiles = await readdir(finalPublication.objectDir + "/verification/screenshots");
    if (report.status === "not-run") {
      expect(report.evidence.screenshots).toEqual([]);
      expect(screenshotFiles).toEqual([]);
    } else {
      expect(report.status).toBe("pass");
      expect(report.evidence.screenshots).toHaveLength(8);
      expect(screenshotFiles).toHaveLength(8);
    }

    const applied = Object.values(design.meta.appliedOperations);
    expect(applied).toHaveLength(1);
    await expect(readJson(path.join(finalPublication.objectDir, applied[0]!.diffPath)))
      .resolves.toBeDefined();
    for (const objectName of await hiddenObjectNames(
      finalPublication.controlDir,
      finalPublication.project,
    )) {
      await validatePublicationObject(
        path.join(finalPublication.controlDir, objectName),
        finalPublication.project,
      );
    }
  });

  it("removes stale screenshot evidence when patch follows verification", async () => {
    mockBrowser();
    const paths = await readyPaths();

    const verified = await verifyProject(paths.root);
    expect(verified.evidence.screenshots).toHaveLength(8);

    const operation = makeOperation({
      op: "setText",
      target: "hero.title",
      value: "A revision without stale screenshots",
      baseRevision: 0,
    });
    await applyOperation(paths.root, operation);

    const current = await resolveProjectPublication(paths.root);
    const currentPaths = getProjectPaths(current.objectDir);
    const screenshots = await readdir(currentPaths.screenshots);
    const report = validateVerificationReport(await readJson(currentPaths.report));

    expect(report.status).toBe("not-run");
    expect(report.evidence.screenshots).toEqual([]);
    expect(screenshots).toEqual([]);
    await validatePublicationObject(current.objectDir, current.project);
  });
});

describe("verify CLI", () => {
  it("exits 0 on pass", async () => {
    const paths = await readyPaths();
    const { runCli } = await import("../../src/cli.js");
    const stdout: string[] = [];
    const stderr: string[] = [];
    const code = await runCli(["verify", paths.root], {
      stdout: (line) => stdout.push(line),
      stderr: (line) => stderr.push(line),
    });
    expect(code).toBe(0);
    expect(stdout[0]).toContain("\"status\":\"pass\"");
  });

  it("exits 1 on a fixable artifact", async () => {
    const paths = await readyPaths();
    const html = await readFile(paths.canvas, "utf8");
    await writeTextAtomic(
      paths.canvas,
      html.replace("</head>", "<style>body{width:200vw}</style></head>"),
    );
    await commitProjectTree(paths.root);

    const { runCli } = await import("../../src/cli.js");
    const stdout: string[] = [];
    const code = await runCli(["verify", paths.root], {
      stdout: (line) => stdout.push(line),
      stderr: () => undefined,
    });
    expect(code).toBe(1);
    expect(stdout[0]).toContain("\"status\":\"fixable\"");
  });

  it("exits 2 with missing positional", async () => {
    const { runCli } = await import("../../src/cli.js");
    const code = await runCli(["verify"], {
      stdout: () => undefined,
      stderr: () => undefined,
    });
    expect(code).toBe(2);
  });

  it("exits 2 with extra positional", async () => {
    const paths = await readyPaths();
    const { runCli } = await import("../../src/cli.js");
    const code = await runCli(["verify", paths.root, "extra"], {
      stdout: () => undefined,
      stderr: () => undefined,
    });
    expect(code).toBe(2);
  });
});

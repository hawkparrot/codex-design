import { chromium, type Browser, type BrowserContext, type Frame, type Page } from "@playwright/test";
import { lstat, mkdir, readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { randomUUID } from "node:crypto";
import { rm } from "node:fs/promises";
import { CodexDesignError } from "./errors.js";
import { isDesignGateCurrent } from "./design-gate.js";
import { readJson, sha256, writeJsonAtomic } from "./fs.js";
import {
  acquireProjectOperationLock,
  assertProjectReady,
  clonePublicationObject,
  compareAndSwapPublicationPointer,
  getProjectPaths,
  readVerificationIntentRecord,
  resolveProjectPublication,
  validatePublicationObject,
  writePublicationManifest,
  type ProjectLockHandle,
} from "./project.js";
import {
  validateCurrentVerificationReport,
  validateDesign,
  validateVerificationReport,
} from "./schema.js";
import {
  DESIGN_GATE_VIEWPORTS,
  WEB_DESIGN_GATE_REGIONS,
  WEB_DESIGN_GATE_SCREENSHOTS,
  WEB_DESIGN_GATE_STATES_OR_BEATS,
  type DesignCxd,
  type VerificationFinding,
  type VerificationReport,
} from "./types.js";
import { CODEX_DESIGN_VERSION } from "./version.js";
import { startWorkbenchServer, type WorkbenchServer } from "./workbench-server.js";
import {
  withVerificationWatcherLease,
  type VerificationWatcherLeaseControl,
  type VerificationWatcherLeaseOptions,
} from "./watcher.js";

interface LintResult {
  findings: VerificationFinding[];
}

interface LayoutResult {
  horizontalScroll: boolean;
  verticalScroll: boolean;
  clippedNodes: string[];
  overflowingText: string[];
}

type EvidenceRegion = "full-stage" | "report.sheet" | "report.summary";

interface RegionInspection {
  findings: VerificationFinding[];
  verifiedRegions: EvidenceRegion[];
}

export interface CaptureEvidence {
  screenshots: string[];
  viewports: string[];
  statesOrBeats: string[];
  regions: string[];
}

export type WebEvidenceCapture = (
  projectDir: string,
  clonePaths: ReturnType<typeof getProjectPaths>,
  design: Extract<DesignCxd, { surface: "web/app" }>,
  blocking: VerificationFinding[],
) => Promise<CaptureEvidence>;

export interface VerifyProjectInternalOptions {
  captureWebEvidence?: WebEvidenceCapture;
  beforeCompareAndSwap?: () => Promise<void>;
  verificationLease?: VerificationWatcherLeaseOptions;
}

interface CaptureState {
  consoleErrors: string[];
  consoleWarnings: string[];
  pageErrors: string[];
  requestFailures: string[];
  externalRequests: string[];
}

const VIEWPORTS = {
  desktop: { width: 1440, height: 900 },
  mobile: { width: 390, height: 844 },
} as const;

const DESKTOP_BEATS = ["poster", "evidence", "fold", "final"] as const;
const EXPECTED_STATES = [
  "poster",
  "evidence",
  "fold",
  "final",
  "pause",
  "replay",
  "reduced-motion",
] as const;

const MAX_REPLAY_PROBE_MS = 10_000;

export type DeadlineResult<T> =
  | { completed: true; value: T }
  | { completed: false };

export async function runWithDeadline<T>(
  promise: Promise<T>,
  timeoutMs: number,
): Promise<DeadlineResult<T>> {
  let timeout: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise.then((value): DeadlineResult<T> => ({ completed: true, value })),
      new Promise<DeadlineResult<T>>((resolve) => {
        timeout = setTimeout(() => resolve({ completed: false }), timeoutMs);
      }),
    ]);
  } finally {
    if (timeout !== undefined) clearTimeout(timeout);
  }
}

function relative(projectDir: string, absolute: string): string {
  return path.relative(projectDir, absolute).split(path.sep).join("/");
}

function addLint(
  findings: VerificationFinding[],
  target: string,
  issue: string,
  fix: string,
): void {
  findings.push({ gate: "runtime", target, issue, fix });
}

export function lintArtifact(html: string, design: DesignCxd): LintResult {
  const findings: VerificationFinding[] = [];
  const sourceWithoutAllowedFavicon = html.replaceAll(
    '<link rel="icon" href="data:,">',
    "",
  ).replace(
    /<link\s+rel="icon"\s+href="data:image\/svg\+xml,[^"]*">/gi,
    "",
  );
  const sourceWithoutAllowedData = design.surface === "web/app"
    ? sourceWithoutAllowedFavicon.replace(/data:image\/[^)'"\s>]+/gi, "")
    : sourceWithoutAllowedFavicon;

  if (/transition\s*:\s*all/i.test(html)) {
    addLint(
      findings,
      "canvas.html",
      "transition: all is not allowed",
      "Name only the properties that animate",
    );
  }
  if (!html.includes("prefers-reduced-motion: reduce")) {
    addLint(
      findings,
      "canvas.html",
      "reduced-motion contract is missing",
      "Add a reduced-motion media query",
    );
  }
  const requiredHooks = design.surface === "web/app"
    ? ["data-cxd-runtime=\"web-app\"", "cxd:set-mode", "cxd:preview-adjustment"]
    : [
        "window.setDemoStep",
        "window.playDemo",
        "window.pauseDemo",
        "window.replayDemo",
        "window.CodexDesign",
      ];
  for (const hook of requiredHooks) {
    if (!html.includes(hook)) {
      addLint(findings, hook, `${hook} is missing`, "Expose the deterministic QA hook");
    }
  }
  for (const node of design.nodes) {
    if (!html.includes(`data-cxd-node="${node.id}"`)) {
      addLint(
        findings,
        node.id,
        "stable node id is missing from HTML",
        "Render the node with data-cxd-node",
      );
    }
  }

  // External / unsafe resource references.
  if (/\bhttps?:\/\//i.test(sourceWithoutAllowedFavicon)) {
    addLint(
      findings,
      "canvas.html",
      "runtime remote URL detected",
      "Copy the asset locally and use a relative path",
    );
  }
  if (
    /\b(?:href|src|srcset|poster|action|formaction|cite)\s*=\s*["']?\s*\/\/[^/\s"'<>]+/i
      .test(sourceWithoutAllowedFavicon)
  ) {
    addLint(
      findings,
      "canvas.html",
      "protocol-relative URL detected",
      "Use an explicit local file reference",
    );
  }
  // The renderer's exact empty favicon is the sole data: exception.
  if (/\bdata:/i.test(sourceWithoutAllowedData)) {
    addLint(
      findings,
      "canvas.html",
      "embedded data: resource detected",
      "Use a local file instead of a data URI",
    );
  }
  if (/\bfile:\/\//i.test(html)) {
    addLint(
      findings,
      "canvas.html",
      "file: reference detected",
      "Use a canonical local path relative to the publication",
    );
  }
  if (/\bjavascript:/i.test(html)) {
    addLint(
      findings,
      "canvas.html",
      "javascript: reference detected",
      "Remove inline javascript: URLs",
    );
  }
  if (/@import/i.test(html)) {
    addLint(findings, "canvas.html", "@import detected", "Inline all CSS imports");
  }
  if (/url\s*\([^)]*?(?:https?|\/\/|file:|javascript:|data:)/i.test(sourceWithoutAllowedData)) {
    addLint(
      findings,
      "canvas.html",
      "url() with external or unsafe reference detected",
      "Use only local relative paths in url()",
    );
  }

  return { findings };
}

async function setStep(
  page: Page,
  index: number,
  blocking: VerificationFinding[],
): Promise<boolean> {
  const outcome = await page.evaluate((step) => {
    const target = window as unknown as { setDemoStep?: (index: number) => number };
    if (typeof target.setDemoStep !== "function") {
      return { ok: false as const, issue: "window.setDemoStep is missing from the real page" };
    }
    try {
      const returned = target.setDemoStep(step);
      return returned === step
        ? { ok: true as const }
        : { ok: false as const, issue: `window.setDemoStep returned ${returned} for step ${step}` };
    } catch (error) {
      return {
        ok: false as const,
        issue: `window.setDemoStep threw: ${error instanceof Error ? error.message : String(error)}`,
      };
    }
  }, index);
  if (!outcome.ok) {
    blocking.push({
      gate: "runtime",
      target: "window.setDemoStep",
      issue: outcome.issue,
      fix: "Expose a deterministic window.setDemoStep hook that returns the requested step",
    });
    return false;
  }
  // Wait for the longest transition (640 ms) plus a small margin.
  await page.waitForTimeout(800);
  return true;
}

async function inspectLayout(page: Page): Promise<LayoutResult> {
  return page.evaluate(() => {
    const clippedNodes: string[] = [];
    const overflowingText: string[] = [];
    for (const element of document.querySelectorAll<HTMLElement>("[data-cxd-node]")) {
      const id = element.dataset.cxdNode ?? "unknown";
      const box = element.getBoundingClientRect();
      const style = getComputedStyle(element);
      const visible = style.display !== "none"
        && style.visibility !== "hidden"
        && style.visibility !== "collapse"
        && Number.parseFloat(style.opacity || "1") > 0.01
        && box.width > 0
        && box.height > 0;
      if (!visible) continue;
      if (
        box.left < -1
        || box.right > window.innerWidth + 1
        || box.top < -1
        || box.bottom > window.innerHeight + 1
      ) {
        clippedNodes.push(id);
      }
      if (
        element.scrollWidth > element.clientWidth + 4
        || element.scrollHeight > element.clientHeight + 4
      ) {
        overflowingText.push(id);
      }
    }
    return {
      horizontalScroll:
        document.documentElement.scrollWidth > document.documentElement.clientWidth + 1,
      verticalScroll:
        document.documentElement.scrollHeight > document.documentElement.clientHeight + 1,
      clippedNodes,
      overflowingText,
    };
  });
}

async function inspectDesignNodes(
  page: Page,
  design: DesignCxd,
  checkpoint: string,
): Promise<VerificationFinding[]> {
  const observations = await page.evaluate((nodeIds) => {
    const elements = Array.from(document.querySelectorAll<HTMLElement>("[data-cxd-node]"));
    return nodeIds.map((id) => ({
      id,
      count: elements.filter((element) => element.dataset.cxdNode === id).length,
    }));
  }, design.nodes.map((node) => node.id));

  const findings: VerificationFinding[] = [];
  for (const observation of observations) {
    if (observation.count === 1) continue;
    findings.push({
      gate: "runtime",
      target: observation.id,
      issue: observation.count === 0
        ? `stable design node is missing from the real DOM at ${checkpoint}`
        : `stable design node appears ${observation.count} times in the real DOM at ${checkpoint}`,
      fix: "Render exactly one real element for every design node",
    });
  }
  return findings;
}

async function inspectOperationHook(
  page: Page,
  design: DesignCxd,
): Promise<VerificationFinding[]> {
  const previewNode = design.nodes.find(
    (node) => node.type === "text" && typeof node.text === "string",
  );
  if (previewNode === undefined) {
    return [{
      gate: "runtime",
      target: "window.CodexDesign.applyOperation",
      issue: "window.CodexDesign.applyOperation did not have a text node for its reversible preview",
      fix: "Render at least one text node that can be previewed and restored",
    }];
  }

  const outcome = await page.evaluate(async ({ targetId, markerSuffix }) => {
    type PreviewResult = { ok?: unknown; persisted?: unknown; revision?: unknown };
    type RuntimeNode = { id?: unknown; text?: unknown };
    const runtime = window as unknown as {
      CodexDesign?: {
        applyOperation?: (operation: unknown) => PreviewResult | Promise<PreviewResult>;
        state?: { meta?: { revision?: unknown }; nodes?: RuntimeNode[] };
      };
    };
    const applyOperation = runtime.CodexDesign?.applyOperation;
    if (typeof applyOperation !== "function") return { available: false as const };

    const element = document.querySelector<HTMLElement>(
      `[data-cxd-node="${CSS.escape(targetId)}"]`,
    );
    const stateNode = runtime.CodexDesign?.state?.nodes?.find((node) => node.id === targetId);
    if (element === null || stateNode === undefined) {
      return { available: true as const, targetReady: false as const };
    }

    const originalDomText = element.textContent ?? "";
    const originalStateText = stateNode.text;
    let marker = `${originalDomText}\u2063${markerSuffix}`;
    while (marker === originalDomText || marker === originalStateText) marker += "\u2063";
    const markerWasDistinct = marker !== originalDomText && marker !== originalStateText;
    try {
      const result = await applyOperation({ op: "setText", target: targetId, value: marker });
      const changed = element.textContent === marker;
      const stateChanged = stateNode.text === marker;
      const restore = await applyOperation({
        op: "setText",
        target: targetId,
        value: originalDomText,
      });
      return {
        available: true as const,
        targetReady: true as const,
        resultOk: result?.ok === true,
        persisted: result?.persisted === false,
        revisionMatches: result?.revision === runtime.CodexDesign?.state?.meta?.revision,
        markerWasDistinct,
        changed,
        stateChanged,
        restoreOk: restore?.ok === true,
        restorePersisted: restore?.persisted === false,
        restoreRevisionMatches:
          restore?.revision === runtime.CodexDesign?.state?.meta?.revision,
        restored: element.textContent === originalDomText,
        stateRestored: stateNode.text === originalStateText,
      };
    } catch (error) {
      return {
        available: true as const,
        targetReady: true as const,
        error: error instanceof Error ? error.message : String(error),
      };
    }
  }, {
    targetId: previewNode.id,
    markerSuffix: `Codex Design verification ${design.meta.revision}`,
  });

  if (!outcome.available) {
    return [{
      gate: "runtime",
      target: "window.CodexDesign.applyOperation",
      issue: "window.CodexDesign.applyOperation is missing from the real page",
      fix: "Expose the real runtime operation hook as a function",
    }];
  }
  if (
    outcome.targetReady
    && outcome.resultOk
    && outcome.persisted
    && outcome.revisionMatches
    && outcome.markerWasDistinct
    && outcome.changed
    && outcome.stateChanged
    && outcome.restoreOk
    && outcome.restorePersisted
    && outcome.restoreRevisionMatches
    && outcome.restored
    && outcome.stateRestored
  ) {
    return [];
  }
  return [{
    gate: "runtime",
    target: "window.CodexDesign.applyOperation",
    issue: "window.CodexDesign.applyOperation did not apply and restore a structured preview operation",
    fix: "Apply preview operations to both runtime state and the DOM, return a structured result, then support exact restoration",
  }];
}

async function inspectRequiredRegions(
  page: Page,
  viewport: string,
  design: DesignCxd,
): Promise<RegionInspection> {
  const observations = await page.evaluate(() => {
    const regions = [
      "[data-cxd-stage]",
      "[data-cxd-node='report.sheet']",
      "[data-cxd-node='report.summary']",
    ].map((selector): { count: number; visible: boolean; area: number } => {
      const matches = Array.from(document.querySelectorAll<HTMLElement>(selector));
      if (matches.length !== 1) return { count: matches.length, visible: false, area: 0 };
      const element = matches[0]!;
      const style = getComputedStyle(element);
      const box = element.getBoundingClientRect();
      const visible = style.display !== "none"
        && style.visibility !== "hidden"
        && style.visibility !== "collapse"
        && Number.parseFloat(style.opacity || "1") > 0.01
        && box.width > 0
        && box.height > 0
        && box.right > 0
        && box.bottom > 0
        && box.left < window.innerWidth
        && box.top < window.innerHeight;
      return { count: 1, visible, area: box.width * box.height };
    });

    return {
      stage: regions[0]!,
      sheet: regions[1]!,
      summary: regions[2]!,
    };
  });

  const findings: VerificationFinding[] = [];
  const verifiedRegions: EvidenceRegion[] = [];
  for (const [region, observation] of [
    ["full-stage", observations.stage],
    ["report.sheet", observations.sheet],
    ["report.summary", observations.summary],
  ] as const) {
    if (observation.count === 1 && observation.visible) {
      verifiedRegions.push(region);
      continue;
    }
    findings.push({
      gate: "layout",
      target: region,
      issue: observation.count !== 1
        ? `required region has ${observation.count} real DOM elements at ${viewport}`
        : `required region is not visible at ${viewport}`,
      fix: "Render one visible required region at both supported viewports",
    });
  }

  const dominanceRatio = observations.stage.area > 0
    ? observations.sheet.area / observations.stage.area
    : 0;
  if (
    observations.stage.visible
    && observations.sheet.visible
    && dominanceRatio < 0.15
  ) {
    findings.push({
      gate: "layout",
      target: design.contract.primarySubject,
      issue: `primary subject does not dominate the composition at ${viewport}`,
      fix: `Restore the composition intent: ${design.contract.compositionIntent}`,
    });
    const sheetIndex = verifiedRegions.indexOf("report.sheet");
    if (sheetIndex >= 0) verifiedRegions.splice(sheetIndex, 1);
  }

  return { findings, verifiedRegions };
}

async function screenshot(page: Page, target: string, filename?: string): Promise<Buffer> {
  try {
    return await page.locator(target).screenshot({
      ...(filename === undefined ? {} : { path: filename }),
      animations: "disabled",
    });
  } catch (error) {
    throw new Error(
      `screenshot failed for ${target}: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
}

async function ensureElement(
  page: Page,
  selector: string,
  blocking: VerificationFinding[],
): Promise<boolean> {
  try {
    const locator = page.locator(selector);
    const count = await locator.count();
    if (count !== 1) {
      blocking.push({
        gate: "runtime",
        target: selector,
        issue: `required capture target ${selector} did not resolve to exactly one element; found ${count} real elements`,
        fix: "Render exactly one visible capture target in canvas.html",
      });
      return false;
    }
    if (!await locator.isVisible()) {
      blocking.push({
        gate: "runtime",
        target: selector,
        issue: `required capture target ${selector} is not visible`,
        fix: "Keep the capture target visible for the requested evidence state",
      });
      return false;
    }
    return true;
  } catch (error) {
    throw new Error(
      `screenshot failed for ${selector}: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
}

async function attachPageListeners(page: Page, state: CaptureState): Promise<void> {
  page.on("console", (message) => {
    const text = message.text();
    if (message.type() === "error") state.consoleErrors.push(text);
    if (message.type() === "warning") state.consoleWarnings.push(text);
  });
  page.on("pageerror", (error) => state.pageErrors.push(error.message));
  page.on("requestfailed", (request) => state.requestFailures.push(request.url()));
}

export function isAllowedRuntimeRequest(url: string, projectRoot: string): boolean {
  if (url === "about:blank" || url === "data:,") return true;

  try {
    const parsed = new URL(url);
    if (parsed.protocol !== "file:") return false;

    const root = path.resolve(projectRoot);
    const candidate = path.resolve(fileURLToPath(parsed));
    const relativePath = path.relative(root, candidate);
    return relativePath === "" || (
      relativePath !== ".."
      && !relativePath.startsWith(`..${path.sep}`)
      && !path.isAbsolute(relativePath)
    );
  } catch {
    return false;
  }
}

async function blockExternalRequests(page: Page, projectRoot: string, state: CaptureState): Promise<void> {
  await page.route("**/*", (route, request) => {
    const url = request.url();
    if (isAllowedRuntimeRequest(url, projectRoot)) {
      return route.continue();
    }
    state.externalRequests.push(url);
    return route.abort("blockedbyclient");
  });
}

async function waitForStablePage(page: Page): Promise<string[]> {
  return page.evaluate(async () => {
    await document.fonts.ready;
    const results = await Promise.all(Array.from(document.images).map(async (image) => {
      try {
        await image.decode();
        return undefined;
      } catch {
        return image.currentSrc || image.src || "unknown image";
      }
    }));
    return results.filter((result): result is string => result !== undefined);
  });
}

function imageDecodeFindings(urls: string[]): VerificationFinding[] {
  return urls.map((url) => ({
    gate: "runtime",
    target: "image",
    issue: `image did not decode: ${url}`,
    fix: "Remove or repair the invalid image resource",
  }));
}

function intersectRegions(
  current: EvidenceRegion[] | undefined,
  next: EvidenceRegion[],
): EvidenceRegion[] {
  if (current === undefined) return [...next];
  return current.filter((region) => next.includes(region));
}

async function validateScreenshotFiles(
  files: string[],
  baseDir: string,
): Promise<VerificationFinding[]> {
  const findings: VerificationFinding[] = [];
  for (const relativeFile of files) {
    const file = path.join(baseDir, relativeFile);
    try {
      const stats = await lstat(file);
      if (!stats.isFile() || stats.size === 0) {
        findings.push({
          gate: "runtime",
          target: relativeFile,
          issue: "screenshot is missing or empty",
          fix: "Ensure the capture target exists and the page is stable",
        });
      }
    } catch {
      findings.push({
        gate: "runtime",
        target: relativeFile,
        issue: "screenshot is missing or empty",
        fix: "Ensure the capture target exists and the page is stable",
      });
    }
  }
  return findings;
}

function collectRuntimeFindings(state: CaptureState): VerificationFinding[] {
  const findings: VerificationFinding[] = [];
  for (const error of state.consoleErrors) {
    findings.push({ gate: "runtime", target: "console", issue: error, fix: "Resolve the console error" });
  }
  for (const warning of state.consoleWarnings) {
    findings.push({
      gate: "runtime",
      target: "console",
      issue: `console warning: ${warning}`,
      fix: "Resolve the console warning",
    });
  }
  for (const error of state.pageErrors) {
    findings.push({ gate: "runtime", target: "pageerror", issue: error, fix: "Resolve the page error" });
  }
  for (const url of state.requestFailures) {
    findings.push({
      gate: "runtime",
      target: "network",
      issue: `request failed: ${url}`,
      fix: "Remove or repair the failing resource request",
    });
  }
  for (const url of state.externalRequests) {
    findings.push({
      gate: "runtime",
      target: "network",
      issue: `external or blocked request: ${url}`,
      fix: "Use only canonical local project resources",
    });
  }
  return findings;
}

function collectLayoutFindings(
  layout: LayoutResult,
  viewport: string,
): VerificationFinding[] {
  const findings: VerificationFinding[] = [];
  if (layout.horizontalScroll) {
    findings.push({
      gate: "layout",
      target: viewport,
      issue: `unexpected horizontal scroll at ${viewport}`,
      fix: "Constrain the overflowing region",
    });
  }
  if (layout.verticalScroll) {
    findings.push({
      gate: "layout",
      target: viewport,
      issue: `unexpected vertical scroll at ${viewport}`,
      fix: "Keep the stage within the intended viewport",
    });
  }
  for (const id of layout.clippedNodes) {
    findings.push({
      gate: "layout",
      target: id,
      issue: `node is clipped at ${viewport}`,
      fix: "Keep the full node inside the viewport",
    });
  }
  for (const id of layout.overflowingText) {
    findings.push({
      gate: "layout",
      target: id,
      issue: `text overflows its container at ${viewport}`,
      fix: "Adjust measure, size, or container constraints",
    });
  }
  return findings;
}

function verificationFailure(error: unknown): CodexDesignError {
  if (error instanceof CodexDesignError && error.code === "verification_failed") {
    return error;
  }
  return new CodexDesignError(
    "verification_failed",
    `Browser verification failed: ${error instanceof Error ? error.message : String(error)}`,
  );
}

async function captureEvidence(
  clonePaths: ReturnType<typeof getProjectPaths>,
  design: DesignCxd,
  blocking: VerificationFinding[],
): Promise<CaptureEvidence> {
  const screenshots: string[] = [];
  const capturedViewports = new Set<string>();
  const capturedStates = new Set<string>();
  const captureState: CaptureState = {
    consoleErrors: [],
    consoleWarnings: [],
    pageErrors: [],
    requestFailures: [],
    externalRequests: [],
  };

  let browser: Browser | undefined;
  let context: BrowserContext | undefined;
  let page: Page | undefined;
  let captureFailure: unknown;
  let desktopVerifiedRegions: EvidenceRegion[] | undefined;
  let mobileRegions: RegionInspection = { findings: [], verifiedRegions: [] };

  await mkdir(clonePaths.screenshots, { recursive: true });

  try {
    browser = await chromium.launch({ headless: true });
    context = await browser.newContext({
      viewport: VIEWPORTS.desktop,
      reducedMotion: "no-preference",
    });
    page = await context.newPage();

    await blockExternalRequests(page, clonePaths.root, captureState);
    await attachPageListeners(page, captureState);

    await page.goto(pathToFileURL(clonePaths.canvas).href, { waitUntil: "load" });
    blocking.push(...imageDecodeFindings(await waitForStablePage(page)));
    blocking.push(...await inspectOperationHook(page, design));

    // Desktop four beats.
    let firstPosterHash = "";
    for (const [index, name] of DESKTOP_BEATS.entries()) {
      if (!await setStep(page, index, blocking)) continue;
      const checkpoint = `1440x900/${name}`;
      blocking.push(...await inspectDesignNodes(page, design, checkpoint));
      blocking.push(...collectLayoutFindings(await inspectLayout(page), checkpoint));
      const regions = await inspectRequiredRegions(page, checkpoint, design);
      blocking.push(...regions.findings);
      desktopVerifiedRegions = intersectRegions(
        desktopVerifiedRegions,
        regions.verifiedRegions,
      );
      const filename = path.join(clonePaths.screenshots, `desktop-${name}.png`);
      if (await ensureElement(page, "[data-cxd-stage]", blocking)) {
        const buffer = await screenshot(page, "[data-cxd-stage]", filename);
        screenshots.push(relative(clonePaths.root, filename));
        capturedViewports.add("1440x900");
        capturedStates.add(name);

        if (index === 0) {
          firstPosterHash = sha256(buffer);
          const repeatStepReady = await setStep(page, 0, blocking);
          if (repeatStepReady && await ensureElement(page, "[data-cxd-stage]", blocking)) {
            const repeat = await screenshot(page, "[data-cxd-stage]");
            if (sha256(repeat) !== firstPosterHash) {
              blocking.push({
                gate: "runtime",
                target: "poster",
                issue: "deterministic beat capture changed between identical calls",
                fix: "Remove time-dependent state from setDemoStep",
              });
            }
          }
        }
      }
    }

    // Mobile final.
    await page.setViewportSize(VIEWPORTS.mobile);
    const mobileStepReady = await setStep(page, 3, blocking);
    const mobileFile = path.join(clonePaths.screenshots, "mobile-final.png");
    if (mobileStepReady && await ensureElement(page, "[data-cxd-stage]", blocking)) {
      await screenshot(page, "[data-cxd-stage]", mobileFile);
      screenshots.push(relative(clonePaths.root, mobileFile));
      capturedViewports.add("390x844");
      capturedStates.add("final");
    }
    blocking.push(...await inspectDesignNodes(page, design, "390x844/final"));
    const mobileLayout = await inspectLayout(page);
    blocking.push(...collectLayoutFindings(mobileLayout, "390x844"));
    mobileRegions = await inspectRequiredRegions(page, "390x844", design);
    blocking.push(...mobileRegions.findings);

    // Material and dense crops.
    await page.setViewportSize(VIEWPORTS.desktop);
    const cropStepReady = await setStep(page, 3, blocking);
    const materialFile = path.join(clonePaths.screenshots, "material-report-sheet.png");
    if (
      cropStepReady
      && (desktopVerifiedRegions ?? []).includes("report.sheet")
      && await ensureElement(page, "[data-cxd-node='report.sheet']", blocking)
    ) {
      await screenshot(page, "[data-cxd-node='report.sheet']", materialFile);
      screenshots.push(relative(clonePaths.root, materialFile));
      capturedViewports.add("1440x900");
    }
    const denseFile = path.join(clonePaths.screenshots, "dense-report-summary.png");
    if (
      cropStepReady
      && (desktopVerifiedRegions ?? []).includes("report.summary")
      && await ensureElement(page, "[data-cxd-node='report.summary']", blocking)
    ) {
      await screenshot(page, "[data-cxd-node='report.summary']", denseFile);
      screenshots.push(relative(clonePaths.root, denseFile));
      capturedViewports.add("1440x900");
    }

    // Reduced-motion evidence.
    await page.emulateMedia({ reducedMotion: "reduce" });
    const reducedStepReady = await setStep(page, 2, blocking);
    const reducedFile = path.join(clonePaths.screenshots, "reduced-motion.png");
    if (reducedStepReady && await ensureElement(page, "[data-cxd-stage]", blocking)) {
      await screenshot(page, "[data-cxd-stage]", reducedFile);
      screenshots.push(relative(clonePaths.root, reducedFile));
      capturedViewports.add("1440x900");
    }

    const reducedMotion = await page.evaluate(() => {
      const styles = Array.from(document.querySelectorAll<HTMLElement>("[data-cxd-node]"))
        .map((element) => {
          const style = getComputedStyle(element);
          const box = element.getBoundingClientRect();
          const visible = style.display !== "none"
            && style.visibility !== "hidden"
            && style.visibility !== "collapse"
            && Number.parseFloat(style.opacity || "1") > 0.01
            && box.width > 0
            && box.height > 0;
          return visible
            ? {
                animationName: style.animationName,
                animationDuration: style.animationDuration,
                transitionDuration: style.transitionDuration,
              }
            : undefined;
        })
        .filter((style): style is NonNullable<typeof style> => style !== undefined);
      return {
        mediaMatches: window.matchMedia("(prefers-reduced-motion: reduce)").matches,
        styles,
      };
    });
    const hasNonZeroDuration = (value: string): boolean => value
      .split(",")
      .some((duration) => (Number.parseFloat(duration.trim()) || 0) > 0.001);
    const reducedMotionOk = reducedMotion.mediaMatches && reducedMotion.styles.every((style) =>
      style.animationName.split(",").every((name) => name.trim() === "none")
      && !hasNonZeroDuration(style.animationDuration)
      && !hasNonZeroDuration(style.transitionDuration));
    if (!reducedMotionOk) {
      blocking.push({
        gate: "runtime",
        target: "reduced-motion",
        issue: "reduced-motion media query did not stop animations or transitions",
        fix: "Respect prefers-reduced-motion by disabling animations and transitions",
      });
    } else if (reducedStepReady && screenshots.includes(relative(clonePaths.root, reducedFile))) {
      capturedStates.add("reduced-motion");
    }

    // Pause / replay observation. Wait across the first real beat boundary so
    // replay must resume scheduling rather than merely reset to poster.
    const firstBeatBoundaryMs = Math.max(
      100,
      (design.animation?.beats[1]?.timeMs ?? 0)
        - (design.animation?.beats[0]?.timeMs ?? 0)
        + 100,
    );
    const replayProbeWaitMs = 100 + (2 * firstBeatBoundaryMs);
    if (replayProbeWaitMs > MAX_REPLAY_PROBE_MS) {
      blocking.push({
        gate: "runtime",
        target: "animation controls",
        issue: `replay verification did not run because total wait budget ${MAX_REPLAY_PROBE_MS}ms was exceeded`,
        fix: "Keep the first animation beat within the bounded verification budget",
      });
    } else {
      const deadline = await runWithDeadline(
        page.evaluate(async (beatBoundaryMs) => {
          const target = window as unknown as {
            setDemoStep?: (index: number) => number;
            playDemo?: () => number;
            pauseDemo?: () => number;
            replayDemo?: () => number;
          };
          if (
            typeof target.setDemoStep !== "function"
            || typeof target.playDemo !== "function"
            || typeof target.pauseDemo !== "function"
            || typeof target.replayDemo !== "function"
          ) {
            return { ok: false as const, issue: "animation control hook is missing from the real page" };
          }
          try {
            target.setDemoStep(0);
            target.playDemo();
            await new Promise((resolve) => setTimeout(resolve, 100));
            const pausedAt = target.pauseDemo();
            await new Promise((resolve) => setTimeout(resolve, beatBoundaryMs));
            const stillPausedAt = target.pauseDemo();
            const replayedAt = target.replayDemo();
            const playingAfterReplay = document.body.dataset.playing === "true";
            await new Promise((resolve) => setTimeout(resolve, beatBoundaryMs));
            const afterReplay = target.pauseDemo();
            return {
              ok: true as const,
              pausedAt,
              stillPausedAt,
              replayedAt,
              playingAfterReplay,
              afterReplay,
            };
          } catch (error) {
            return {
              ok: false as const,
              issue: `animation control hook threw: ${error instanceof Error ? error.message : String(error)}`,
            };
          }
        }, firstBeatBoundaryMs),
        MAX_REPLAY_PROBE_MS,
      );
      if (!deadline.completed) {
        blocking.push({
          gate: "runtime",
          target: "animation controls",
          issue: `replay probe did not complete within wait budget ${MAX_REPLAY_PROBE_MS}ms`,
          fix: "Keep control hooks within the hard verification deadline",
        });
      } else {
        const controls = deadline.value;
        if (
          !controls.ok
          || controls.pausedAt !== 0
          || controls.stillPausedAt !== controls.pausedAt
          || controls.replayedAt !== 0
          || !controls.playingAfterReplay
          || controls.afterReplay !== 1
        ) {
          blocking.push({
            gate: "runtime",
            target: "animation controls",
            issue: controls.ok
              ? "pause or replay did not reset and resume deterministically"
              : controls.issue,
            fix: "Keep control hooks deterministic and stateful",
          });
        } else {
          capturedStates.add("pause");
          capturedStates.add("replay");
        }
      }
    }
  } catch (error) {
    captureFailure = verificationFailure(error);
    throw captureFailure;
  } finally {
    const cleanupFailures: unknown[] = [];
    const capturedPage = page;
    const capturedContext = context;
    const capturedBrowser = browser;
    for (const close of [
      capturedPage === undefined ? undefined : () => capturedPage.close(),
      capturedContext === undefined ? undefined : () => capturedContext.close(),
      capturedBrowser === undefined ? undefined : () => capturedBrowser.close(),
    ]) {
      if (close === undefined) continue;
      try {
        await close();
      } catch (error) {
        cleanupFailures.push(error);
      }
    }
    if (captureFailure === undefined && cleanupFailures.length > 0) {
      throw verificationFailure(cleanupFailures[0]);
    }
  }

  blocking.push(...collectRuntimeFindings(captureState));
  blocking.push(...await validateScreenshotFiles(screenshots, clonePaths.root));

  const regions = (["full-stage", "report.sheet", "report.summary"] as const).filter(
    (region) => (desktopVerifiedRegions ?? []).includes(region)
      && mobileRegions.verifiedRegions.includes(region),
  );
  return {
    screenshots,
    viewports: ["1440x900", "390x844"].filter((viewport) => capturedViewports.has(viewport)),
    statesOrBeats: EXPECTED_STATES.filter((state) => capturedStates.has(state)),
    regions,
  };
}

type WebEvidenceRegion = (typeof WEB_DESIGN_GATE_REGIONS)[number];

interface WorkbenchVerificationRuntime {
  states?: unknown;
  setVerificationState?: (name: string, target?: unknown) => Promise<unknown> | unknown;
}

async function setWorkbenchVerificationState(
  page: Page,
  name: string,
  target: unknown,
  blocking: VerificationFinding[],
): Promise<boolean> {
  const outcome = await page.evaluate(async ({ requested, verificationTarget }) => {
    const runtime = (globalThis as typeof globalThis & {
      CodexDesignWorkbench?: WorkbenchVerificationRuntime;
    }).CodexDesignWorkbench;
    if (!runtime || !Array.isArray(runtime.states) || typeof runtime.setVerificationState !== "function") {
      return { ok: false as const, issue: "Workbench verification hook is missing" };
    }
    if (!runtime.states.includes(requested)) {
      return { ok: false as const, issue: `Workbench verification state is unavailable: ${requested}` };
    }
    try {
      await runtime.setVerificationState(requested, verificationTarget);
      return document.body.dataset.verificationState === requested
        ? { ok: true as const }
        : { ok: false as const, issue: `Workbench did not enter verification state: ${requested}` };
    } catch (error) {
      return {
        ok: false as const,
        issue: `Workbench verification state threw: ${error instanceof Error ? error.message : String(error)}`,
      };
    }
  }, { requested: name, verificationTarget: target });
  if (outcome.ok) return true;
  blocking.push({
    gate: "runtime",
    target: name,
    issue: outcome.issue,
    fix: "Expose a deterministic non-persistent Workbench verification state",
  });
  return false;
}

async function readWorkbenchVerificationTarget(frame: Frame, nodeId: string): Promise<unknown> {
  return frame.evaluate((requested) => {
    const element = [...document.querySelectorAll<HTMLElement>("[data-cxd-node]")]
      .find((candidate) => candidate.dataset.cxdNode === requested);
    if (!element) throw new Error(`Verification target is missing: ${requested}`);
    const rect = element.getBoundingClientRect();
    const computed = getComputedStyle(element);
    const number = (value: string, fallback = 0): number => {
      const parsed = Number.parseFloat(value);
      return Number.isFinite(parsed) ? parsed : fallback;
    };
    const toHex = (value: string): string | undefined => {
      const match = value.match(/^rgba?\((\d+)[, ]+(\d+)[, ]+(\d+)/i);
      if (!match) return undefined;
      return `#${match.slice(1, 4)
        .map((channel) => Math.max(0, Math.min(255, Number(channel))).toString(16).padStart(2, "0"))
        .join("")}`;
    };
    const fontSize = number(computed.fontSize, 16);
    const lineHeight = number(computed.lineHeight, fontSize * 1.2);
    return {
      nodeId: requested,
      type: element.tagName.toLowerCase(),
      role: element.getAttribute("data-cxd-role") ?? element.getAttribute("role") ?? "element",
      bounds: { width: Math.round(rect.width), height: Math.round(rect.height) },
      bbox: {
        x: rect.left / innerWidth,
        y: rect.top / innerHeight,
        width: rect.width / innerWidth,
        height: rect.height / innerHeight,
      },
      tokens: (element.dataset.cxdToken ?? "").split(/\s+/).filter(Boolean),
      layout: { display: computed.display, position: computed.position },
      styles: {
        fontFamily: computed.fontFamily.replace(/["']/g, "").slice(0, 128),
        fontSize: Number(fontSize.toFixed(3)),
        lineHeight: Number((lineHeight / fontSize).toFixed(3)),
        letterSpacing: Number(number(computed.letterSpacing, 0).toFixed(3)),
        ...(toHex(computed.color) ? { color: toHex(computed.color) } : {}),
        padding: Number(number(computed.paddingTop, 0).toFixed(3)),
        gap: Number(number(computed.gap, 0).toFixed(3)),
        borderRadius: Number(number(computed.borderTopLeftRadius, 0).toFixed(3)),
        opacity: Number(number(computed.opacity, 1).toFixed(3)),
        width: Number(rect.width.toFixed(3)),
        height: Number(rect.height.toFixed(3)),
        x: 0,
        y: 0,
        textAlign: ["left", "center", "right"].includes(computed.textAlign) ? computed.textAlign : "left",
        motionDelay: number(computed.getPropertyValue("--cxd-motion-delay"), 0),
        motionDuration: number(computed.getPropertyValue("--cxd-motion-duration"), 0),
        motionEasing: computed.getPropertyValue("--cxd-motion-easing").trim() || "ease",
      },
    };
  }, nodeId);
}

async function inspectWebWorkbench(
  page: Page,
  frame: Frame,
  design: Extract<DesignCxd, { surface: "web/app" }>,
  checkpoint: string,
): Promise<{ findings: VerificationFinding[]; regions: WebEvidenceRegion[] }> {
  const [workbench, canvas] = await Promise.all([
    page.evaluate(() => {
      const canvas = document.querySelector<HTMLElement>('[data-testid="canvas-viewport"]');
      const controls = document.querySelector<HTMLElement>(".topbar");
      const visible = (element: HTMLElement | null): boolean => {
        if (!element) return false;
        const style = getComputedStyle(element);
        const rect = element.getBoundingClientRect();
        return style.display !== "none" && style.visibility !== "hidden"
          && rect.width > 0 && rect.height > 0 && rect.right > 0 && rect.bottom > 0;
      };
      return {
        horizontalOverflow: document.documentElement.scrollWidth > innerWidth + 1,
        verticalOverflow: document.documentElement.scrollHeight > innerHeight + 1,
        canvasVisible: visible(canvas),
        controlsVisible: visible(controls),
      };
    }),
    frame.evaluate((nodeIds) => {
      const observations = nodeIds.map((id) => {
        const matches = [...document.querySelectorAll<HTMLElement>("[data-cxd-node]")]
          .filter((element) => element.dataset.cxdNode === id);
        const element = matches[0];
        if (matches.length !== 1 || !element) return { id, count: matches.length, visible: false };
        const style = getComputedStyle(element);
        const rect = element.getBoundingClientRect();
        return {
          id,
          count: 1,
          visible: style.display !== "none" && style.visibility !== "hidden"
            && rect.width > 0 && rect.height > 0 && rect.right > 0 && rect.bottom > 0
            && rect.left < innerWidth && rect.top < innerHeight,
        };
      });
      const clipped = [...document.querySelectorAll<HTMLElement>("[data-cxd-node]")]
        .filter((element) => element.getAttribute("aria-hidden") !== "true")
        .flatMap((element) => {
          const rect = element.getBoundingClientRect();
          const style = getComputedStyle(element);
          const visible = style.display !== "none" && style.visibility !== "hidden"
            && rect.width > 0 && rect.height > 0 && rect.bottom > 0 && rect.top < innerHeight;
          if (!visible) return [];
          const id = element.dataset.cxdNode ?? "unknown";
          return rect.left < -1 || rect.right > innerWidth + 1
            || (style.overflow !== "visible" && (
              element.scrollWidth > element.clientWidth + 2
              || element.scrollHeight > element.clientHeight + 2
            )) ? [id] : [];
        });
      return {
        observations,
        horizontalOverflow: document.documentElement.scrollWidth > innerWidth + 1,
        clipped,
      };
    }, design.nodes.map(({ id }) => id)),
  ]);

  const findings: VerificationFinding[] = [];
  if (workbench.horizontalOverflow || workbench.verticalOverflow) {
    findings.push({
      gate: "layout",
      target: checkpoint,
      issue: "Workbench chrome overflows its verification viewport",
      fix: "Keep the local Workbench fitted to the browser viewport",
    });
  }
  if (canvas.horizontalOverflow) {
    findings.push({
      gate: "layout",
      target: checkpoint,
      issue: "Selected direction has horizontal overflow",
      fix: "Constrain the selected direction at desktop and mobile widths",
    });
  }
  for (const id of canvas.clipped) {
    findings.push({
      gate: "layout",
      target: id,
      issue: `Visible stable node is clipped at ${checkpoint}`,
      fix: "Keep visible stable nodes and their text inside the canvas width",
    });
  }
  for (const observation of canvas.observations) {
    if (observation.count === 1) continue;
    findings.push({
      gate: "runtime",
      target: observation.id,
      issue: `Stable node appears ${observation.count} times at ${checkpoint}`,
      fix: "Render exactly one element for every stable design node",
    });
  }

  const regions: WebEvidenceRegion[] = [];
  if (workbench.canvasVisible) regions.push("full-canvas");
  if (canvas.observations.find(({ id }) => id === "hero.title")?.visible) regions.push("hero.title");
  if (workbench.controlsVisible) regions.push("workbench.controls");
  for (const region of WEB_DESIGN_GATE_REGIONS) {
    if (regions.includes(region)) continue;
    findings.push({
      gate: "layout",
      target: region,
      issue: `Required web/app evidence region is not visible at ${checkpoint}`,
      fix: "Keep the canvas, selected subject, and Workbench controls visibly framed",
    });
  }
  return { findings, regions };
}

async function captureWebEvidence(
  projectDir: string,
  clonePaths: ReturnType<typeof getProjectPaths>,
  design: Extract<DesignCxd, { surface: "web/app" }>,
  blocking: VerificationFinding[],
): Promise<CaptureEvidence> {
  const captureState: CaptureState = {
    consoleErrors: [],
    consoleWarnings: [],
    pageErrors: [],
    requestFailures: [],
    externalRequests: [],
  };
  const screenshots: string[] = [];
  const capturedStates = new Set<string>();
  const capturedViewports = new Set<string>();
  let verifiedRegions: WebEvidenceRegion[] | undefined;
  let server: WorkbenchServer | undefined;
  let browser: Browser | undefined;
  let context: BrowserContext | undefined;
  let page: Page | undefined;

  await mkdir(clonePaths.screenshots, { recursive: true });
  try {
    server = await startWorkbenchServer({ projectDir, port: 0 });
    browser = await chromium.launch({ headless: true });
    context = await browser.newContext({ viewport: VIEWPORTS.desktop, reducedMotion: "no-preference" });
    page = await context.newPage();
    await page.route("**/*", (route, request) => {
      const url = request.url();
      if (url.startsWith(server!.origin) || url === "about:blank" || url.startsWith("data:")) {
        return route.continue();
      }
      captureState.externalRequests.push(url);
      return route.abort("blockedbyclient");
    });
    await attachPageListeners(page, captureState);
    await page.goto(server.url, { waitUntil: "load" });
    await page.waitForFunction(() => {
      const runtime = (globalThis as typeof globalThis & {
        CodexDesignWorkbench?: WorkbenchVerificationRuntime;
      }).CodexDesignWorkbench;
      const canvas = document.querySelector<HTMLElement>('[data-testid="canvas-viewport"]');
      return typeof runtime?.setVerificationState === "function" && canvas?.dataset.ready === "true";
    });
    const currentPage = page;
    const frame = currentPage.frames().find(
      (candidate) => candidate.parentFrame() === currentPage.mainFrame(),
    );
    if (!frame) throw new Error("Workbench canvas frame is missing");
    await frame.waitForSelector('[data-cxd-node="hero.title"]', { state: "visible" });
    const verificationTarget = await readWorkbenchVerificationTarget(frame, "hero.title");

    const captures = [
      { hook: "browse", state: "browse", viewport: VIEWPORTS.desktop, file: WEB_DESIGN_GATE_SCREENSHOTS[0] },
      { hook: "mobile-browse", state: "browse", viewport: VIEWPORTS.mobile, file: WEB_DESIGN_GATE_SCREENSHOTS[1] },
      { hook: "annotate-preview", state: "annotate-preview", viewport: VIEWPORTS.desktop, file: WEB_DESIGN_GATE_SCREENSHOTS[2] },
      { hook: "annotate-composer", state: "annotate-composer", viewport: VIEWPORTS.desktop, file: WEB_DESIGN_GATE_SCREENSHOTS[3] },
      { hook: "adjust", state: "adjust", viewport: VIEWPORTS.desktop, file: WEB_DESIGN_GATE_SCREENSHOTS[4] },
      { hook: "tweaks-simple", state: "tweaks-simple", viewport: VIEWPORTS.desktop, file: WEB_DESIGN_GATE_SCREENSHOTS[5] },
      { hook: "tweaks-pro", state: "tweaks-pro", viewport: VIEWPORTS.desktop, file: WEB_DESIGN_GATE_SCREENSHOTS[6] },
      { hook: "tweaks-code", state: "tweaks-code", viewport: VIEWPORTS.desktop, file: WEB_DESIGN_GATE_SCREENSHOTS[7] },
      { hook: "directions", state: "directions", viewport: VIEWPORTS.desktop, file: WEB_DESIGN_GATE_SCREENSHOTS[8] },
      { hook: "comment-pin", state: "comment-pin", viewport: VIEWPORTS.desktop, file: WEB_DESIGN_GATE_SCREENSHOTS[9] },
      { hook: "rollback", state: "rollback", viewport: VIEWPORTS.desktop, file: WEB_DESIGN_GATE_SCREENSHOTS[10] },
      { hook: "reduced-motion", state: "reduced-motion", viewport: VIEWPORTS.desktop, file: WEB_DESIGN_GATE_SCREENSHOTS[11] },
      { hook: "activity-open", state: "activity-open", viewport: VIEWPORTS.desktop, file: WEB_DESIGN_GATE_SCREENSHOTS[12] },
      { hook: "activity-open", state: "activity-open", viewport: VIEWPORTS.mobile, file: WEB_DESIGN_GATE_SCREENSHOTS[13] },
      { hook: "feedback-pending", state: "feedback-pending", viewport: VIEWPORTS.desktop, file: WEB_DESIGN_GATE_SCREENSHOTS[14] },
      { hook: "feedback-processing", state: "feedback-processing", viewport: VIEWPORTS.desktop, file: WEB_DESIGN_GATE_SCREENSHOTS[15] },
      { hook: "feedback-needs-input", state: "feedback-needs-input", viewport: VIEWPORTS.desktop, file: WEB_DESIGN_GATE_SCREENSHOTS[16] },
      { hook: "verification-waiting", state: "verification-waiting", viewport: VIEWPORTS.desktop, file: WEB_DESIGN_GATE_SCREENSHOTS[17] },
      { hook: "verification-running", state: "verification-running", viewport: VIEWPORTS.desktop, file: WEB_DESIGN_GATE_SCREENSHOTS[18] },
      { hook: "verification-pass", state: "verification-pass", viewport: VIEWPORTS.desktop, file: WEB_DESIGN_GATE_SCREENSHOTS[19] },
      { hook: "verification-fail", state: "verification-fail", viewport: VIEWPORTS.desktop, file: WEB_DESIGN_GATE_SCREENSHOTS[20] },
      { hook: "handoff-ready", state: "handoff-ready", viewport: VIEWPORTS.desktop, file: WEB_DESIGN_GATE_SCREENSHOTS[21] },
    ] as const;

    for (const capture of captures) {
      await currentPage.setViewportSize(capture.viewport);
      await currentPage.emulateMedia({
        reducedMotion: capture.hook === "reduced-motion" ? "reduce" : "no-preference",
      });
      if (!await setWorkbenchVerificationState(
        currentPage,
        capture.hook,
        verificationTarget,
        blocking,
      )) continue;
      const currentViewport = currentPage.viewportSize();
      const viewportLabel = `${capture.viewport.width}x${capture.viewport.height}`;
      if (currentViewport?.width !== capture.viewport.width || currentViewport.height !== capture.viewport.height) {
        blocking.push({
          gate: "runtime",
          target: capture.hook,
          issue: `Workbench viewport is not ${viewportLabel}`,
          fix: "Capture evidence at the declared browser viewport",
        });
        continue;
      }
      const inspection = await inspectWebWorkbench(
        currentPage,
        frame,
        design,
        `${viewportLabel}/${capture.hook}`,
      );
      blocking.push(...inspection.findings);
      verifiedRegions = verifiedRegions === undefined
        ? inspection.regions
        : verifiedRegions.filter((region) => inspection.regions.includes(region));
      const absolute = path.join(clonePaths.root, ...capture.file.split("/"));
      await currentPage.screenshot({ path: absolute, animations: "disabled" });
      screenshots.push(capture.file);
      capturedStates.add(capture.state);
      capturedViewports.add(viewportLabel);
    }

    await currentPage.emulateMedia({ reducedMotion: "reduce" });
    await setWorkbenchVerificationState(currentPage, "reduced-motion", verificationTarget, blocking);
    const reducedMotion = await Promise.all([
      currentPage.evaluate(() => document.getAnimations().length),
      frame.evaluate(() => document.getAnimations().length),
    ]);
    if (reducedMotion.some((count) => count !== 0)) {
      blocking.push({
        gate: "runtime",
        target: "reduced-motion",
        issue: "Workbench or selected direction still animates under reduced motion",
        fix: "Disable all animations and transitions for prefers-reduced-motion",
      });
    }
  } catch (error) {
    throw verificationFailure(error);
  } finally {
    await page?.close().catch(() => undefined);
    await context?.close().catch(() => undefined);
    await browser?.close().catch(() => undefined);
    await server?.close().catch(() => undefined);
  }

  blocking.push(...collectRuntimeFindings(captureState));
  blocking.push(...await validateScreenshotFiles(screenshots, clonePaths.root));
  return {
    screenshots,
    viewports: DESIGN_GATE_VIEWPORTS.filter((viewport) => capturedViewports.has(viewport)),
    statesOrBeats: WEB_DESIGN_GATE_STATES_OR_BEATS.filter((state) => capturedStates.has(state)),
    regions: WEB_DESIGN_GATE_REGIONS.filter((region) => verifiedRegions?.includes(region) === true),
  };
}

function buildReport(
  design: DesignCxd,
  artifactHash: string,
  lintFindings: VerificationFinding[],
  screenshots: string[],
  viewports: string[],
  statesOrBeats: string[],
  regions: string[],
  blocking: VerificationFinding[],
): VerificationReport {
  const allBlocking = [...lintFindings, ...blocking];
  const runtimeTargets = new Set(["console", "pageerror", "network", "window.setDemoStep"]);
  const hasRejectFinding = allBlocking.some(
    (finding) =>
      (
        finding.gate === "runtime"
        && (runtimeTargets.has(finding.target)
          || /missing|real DOM|real elements|not visible|Cannot read|did not|did not behave|deterministic|request failed|external or blocked/i.test(
            finding.issue,
          ))
      )
      || /primary subject does not dominate/i.test(finding.issue),
  );
  const status = allBlocking.length === 0 ? "pass" : hasRejectFinding ? "reject" : "fixable";

  return validateCurrentVerificationReport({
    schemaVersion: CODEX_DESIGN_VERSION,
    surface: design.surface === "web/app" ? "web/app" : "animation-demo",
    projectRevision: design.meta.revision,
    artifactHash,
    status,
    blocking: allBlocking,
    warnings: [],
    evidence: {
      artifact: "canvas.html",
      viewports,
      statesOrBeats,
      regions,
      screenshots,
      console: captureStateConsoleClean(allBlocking) ? "clean" : "errors",
      lint: lintFindings.length === 0 ? "clean" : "findings",
      referenceRole: design.contract.referenceRole,
    },
    nextAction: status === "pass" ? "export" : status === "reject" ? "regenerate" : "patch",
  });
}

function captureStateConsoleClean(blocking: VerificationFinding[]): boolean {
  return !blocking.some(
    (finding) =>
      finding.target === "console"
      || finding.target === "pageerror"
      || finding.target === "network",
  );
}

export async function verifyProject(projectDir: string): Promise<VerificationReport> {
  return verifyProjectInternal(projectDir);
}

export async function verifyProjectInternal(
  projectDir: string,
  options: VerifyProjectInternalOptions = {},
): Promise<VerificationReport> {
  const owner = `verifyProject-${process.pid}-${randomUUID()}`;
  const lock = await acquireProjectOperationLock(projectDir, owner);
  let newObjectDir: string | undefined;

  try {
    const beforePaths = await assertProjectReady(projectDir);
    const publication = await resolveProjectPublication(projectDir);

    const design = validateDesign(await readJson(beforePaths.design));
    const selectedArtifact = design.surface === "web/app"
      ? design.workspace.directions.find(({ id }) => id === design.workspace.selectedDirectionId)
      : undefined;
    if (design.surface === "web/app" && selectedArtifact === undefined) {
      throw new CodexDesignError("verification_failed", "Selected web direction is missing");
    }
    if (design.surface === "web/app" && selectedArtifact !== undefined) {
      const intentRecord = await readVerificationIntentRecord(beforePaths, design.meta.revision);
      const intent = intentRecord?.intent;
      if (
        intent === undefined
        || intent.project !== design.meta.project
        || intent.projectRevision !== design.meta.revision
        || intent.directionId !== selectedArtifact.id
        || intent.directionRevision !== selectedArtifact.revision
        || intent.sourceHash !== selectedArtifact.sourceHash
        || intent.artifactHash !== selectedArtifact.artifactHash
      ) {
        throw new CodexDesignError(
          "verification_failed",
          "Web/app verification requires a current matching verification intent",
        );
      }
    }
    const artifactPath = selectedArtifact === undefined
      ? beforePaths.canvas
      : path.join(beforePaths.root, ...selectedArtifact.artifactPath.split("/"));
    const html = await readFile(artifactPath, "utf8").catch((error: unknown) => {
      throw new CodexDesignError(
        "verification_failed",
        `Cannot read selected canvas.html: ${String(error)}`,
      );
    });
    const artifactHash = sha256(html);
    const lintFindings = lintArtifact(html, design).findings;

    const clone = await clonePublicationObject(
      publication.objectDir,
      publication.controlDir,
      publication.project,
    );
    newObjectDir = clone.objectDir;
    const clonePaths = getProjectPaths(clone.objectDir);

    const completeVerification = async (
      evidence: CaptureEvidence,
      leaseControl?: VerificationWatcherLeaseControl,
    ): Promise<VerificationReport> => {
      const report = buildReport(
        design,
        artifactHash,
        lintFindings,
        evidence.screenshots,
        evidence.viewports,
        evidence.statesOrBeats,
        evidence.regions,
        runtimeFindings,
      );

      design.verification.status = report.status;
      await writeJsonAtomic(clonePaths.report, report);
      await writeJsonAtomic(clonePaths.design, design);

      await validateDesign(await readJson(clonePaths.design));
      await validateVerificationReport(await readJson(clonePaths.report));
      if (!(await isDesignGateCurrent(clonePaths))) {
        await rm(clonePaths.designGate, { recursive: true, force: true });
      }
      await writePublicationManifest(clone.objectDir, publication.project, clone.publicationId);
      await validatePublicationObject(clone.objectDir, publication.project);
      await compareAndSwapPublicationPointer(
        projectDir,
        publication.target,
        clone.objectDir,
        lock,
        design.surface === "web/app" && leaseControl !== undefined
          ? {
              beforePointerSwap: async () => {
                await options.beforeCompareAndSwap?.();
                await leaseControl.enterCommitWindow();
              },
            }
          : {},
      );
      newObjectDir = undefined;
      return report;
    };

    const runtimeFindings: VerificationFinding[] = [];
    if (design.surface === "web/app") {
      const capture = options.captureWebEvidence ?? captureWebEvidence;
      return await withVerificationWatcherLease(projectDir, async (_lease, leaseControl) => {
        const evidence = await capture(projectDir, clonePaths, design, runtimeFindings);
        return completeVerification(evidence, leaseControl);
      }, options.verificationLease);
    }

    return await completeVerification(await captureEvidence(clonePaths, design, runtimeFindings));
  } catch (error) {
    if (newObjectDir) {
      await rm(newObjectDir, { recursive: true, force: true }).catch(() => undefined);
    }
    throw error;
  } finally {
    await lock.release().catch(() => undefined);
  }
}

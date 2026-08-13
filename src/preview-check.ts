import { randomUUID } from "node:crypto";
import { lstat, readFile, readdir, realpath } from "node:fs/promises";
import path from "node:path";
import {
  chromium,
  type Browser,
  type BrowserContext,
  type Page,
} from "@playwright/test";
import { CodexDesignError } from "./errors.js";
import { canonicalHash, readJson, sha256 } from "./fs.js";
import {
  getProjectPaths,
  resolveProjectPublication,
  validatePublicationObject,
} from "./project.js";
import { validateDesign } from "./schema.js";
import {
  sourceValidationErrorPath,
  validateSourceManifest,
  type SourceManifestEntry,
} from "./source-validator.js";
import { startWorkbenchServer, type WorkbenchServer } from "./workbench-server.js";
import type { DirectionDefinition } from "./workspace-types.js";

export interface PreviewCheckFinding {
  code:
    | "unsafe-source"
    | "source-hash-mismatch"
    | "artifact-hash-mismatch"
    | "external-request"
    | "asset-load-failed"
    | "stable-node-count"
    | "bridge-mismatch"
    | "stale-publication"
    | "fatal-console"
    | "page-error"
    | "bridge-error"
    | "quality-contract-invalid"
    | "primary-subject-not-dominant"
    | "mobile-primary-subject-lost"
    | "zone-budget-exceeded";
  target: string;
  message: string;
}

export interface PreviewCheckResult {
  status: "pass" | "reject";
  revision: number;
  directionId: string;
  artifactHash: string;
  findings: PreviewCheckFinding[];
}

interface HashedEntry extends SourceManifestEntry {
  relativePath: string;
  hash: string;
}

interface BridgeMessage {
  type?: unknown;
  channel?: unknown;
  nodes?: unknown;
  message?: unknown;
  projectRevision?: unknown;
  directionRevision?: unknown;
}

interface PreviewNetworkAttempt {
  api?: unknown;
  url?: unknown;
}

export interface PreviewCheckOptions {
  deadlineMs?: number;
  quietWindowMs?: number;
  serverPort?: number;
}

export interface PreviewCheckInternalDependencies {
  cleanupBudgetMs?: number;
  cleanupResource?: (name: string, close: () => Promise<unknown>) => Promise<unknown>;
  setTimer?: (callback: () => void, delayMs: number) => ReturnType<typeof setTimeout>;
  clearTimer?: (timer: ReturnType<typeof setTimeout>) => void;
}

const DEFAULT_DEADLINE_MS = 10_000;
const DEFAULT_QUIET_WINDOW_MS = 300;
const DEFAULT_CLEANUP_BUDGET_MS = 500;
const DIRECTION_CONTRACT_FILE = "direction-contract.json";

const QUALITY_DENSITIES = new Set(["sparse", "balanced", "dense"]);
const QUALITY_ASSET_STRATEGIES = new Set([
  "real-local",
  "generated-purposeful",
  "data-native",
  "typographic",
  "none",
]);
const NON_SUBJECT_NODE_IDS = new Set([
  "app.root",
  "app.shell",
  "document.body",
  "page.root",
  "page.shell",
  "site.shell",
  "stage.main",
]);

interface DirectionQualityContract {
  schemaVersion: 1;
  primaryNodeId: string;
  primarySubject: string;
  compositionArchetype: string;
  firstViewportGoal: string;
  zoneBudget: number;
  density: "sparse" | "balanced" | "dense";
  materialLanguage: string;
  assetStrategy: "real-local" | "generated-purposeful" | "data-native" | "typographic" | "none";
  mobilePreservation: string;
  priorityOrder: string[];
  mustRemove: string[];
}

interface ElementMeasure {
  count: number;
  width: number;
  height: number;
  visibleArea: number;
}

interface CompositionEvidence {
  primary: ElementMeasure;
  supports: Array<{ nodeId: string; measure: ElementMeasure }>;
  zones: string[];
}

class PreviewTimerRegistry {
  private readonly active = new Set<ReturnType<typeof setTimeout>>();

  constructor(
    private readonly setTimer: (callback: () => void, delayMs: number) => ReturnType<typeof setTimeout>,
    private readonly clearTimer: (timer: ReturnType<typeof setTimeout>) => void,
  ) {}

  schedule(callback: () => void, delayMs: number): ReturnType<typeof setTimeout> {
    let timer: ReturnType<typeof setTimeout>;
    timer = this.setTimer(() => {
      this.active.delete(timer);
      callback();
    }, delayMs);
    this.active.add(timer);
    return timer;
  }

  cancel(timer: ReturnType<typeof setTimeout>): void {
    this.clearTimer(timer);
    this.active.delete(timer);
  }

  delay(delayMs: number): { promise: Promise<void>; cancel: () => void } {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const promise = new Promise<void>((resolve) => {
      timer = this.schedule(resolve, delayMs);
    });
    return {
      promise,
      cancel: () => {
        if (timer) this.cancel(timer);
        timer = undefined;
      },
    };
  }

  cancelAll(): void {
    for (const timer of [...this.active]) this.cancel(timer);
  }
}

interface PreviewDeadline {
  at: number;
  timers: PreviewTimerRegistry;
}

interface CleanupAction {
  name: string;
  run: () => Promise<unknown>;
}

function findingKey(finding: PreviewCheckFinding): string {
  return `${finding.code}\0${finding.target}\0${finding.message}`;
}

function pushFinding(findings: PreviewCheckFinding[], finding: PreviewCheckFinding): void {
  const key = findingKey(finding);
  if (!findings.some((candidate) => findingKey(candidate) === key)) findings.push(finding);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isBoundedText(value: unknown, maxLength = 240): value is string {
  return typeof value === "string" && value.trim().length > 0 && value.length <= maxLength;
}

function isBoundedTextList(value: unknown, min: number, max: number): value is string[] {
  return Array.isArray(value)
    && value.length >= min
    && value.length <= max
    && value.every((item) => isBoundedText(item, 120))
    && new Set(value).size === value.length;
}

function readDirectionQualityContract(
  entries: HashedEntry[],
  nodeIds: Set<string>,
  findings: PreviewCheckFinding[],
): DirectionQualityContract | undefined {
  const entry = entries.find(({ relativePath }) => relativePath === DIRECTION_CONTRACT_FILE);
  if (!entry) return undefined;

  let value: unknown;
  try {
    value = JSON.parse(entry.bytes.toString("utf8"));
  } catch (error) {
    pushFinding(findings, {
      code: "quality-contract-invalid",
      target: DIRECTION_CONTRACT_FILE,
      message: `Direction quality contract is not valid JSON: ${error instanceof Error ? error.message : String(error)}`,
    });
    return undefined;
  }

  if (!isRecord(value)) {
    pushFinding(findings, {
      code: "quality-contract-invalid",
      target: DIRECTION_CONTRACT_FILE,
      message: "Direction quality contract must be a JSON object",
    });
    return undefined;
  }

  const errors: string[] = [];
  const textFields = [
    "primaryNodeId",
    "primarySubject",
    "compositionArchetype",
    "firstViewportGoal",
    "materialLanguage",
    "mobilePreservation",
  ] as const;
  for (const field of textFields) {
    if (!isBoundedText(value[field])) errors.push(`${field} must be non-empty bounded text`);
  }
  if (value.schemaVersion !== 1) errors.push("schemaVersion must equal 1");
  if (
    typeof value.zoneBudget !== "number"
    || !Number.isInteger(value.zoneBudget)
    || value.zoneBudget < 2
    || value.zoneBudget > 5
  ) {
    errors.push("zoneBudget must be an integer from 2 to 5");
  }
  if (typeof value.density !== "string" || !QUALITY_DENSITIES.has(value.density)) {
    errors.push("density must be sparse, balanced, or dense");
  }
  if (typeof value.assetStrategy !== "string" || !QUALITY_ASSET_STRATEGIES.has(value.assetStrategy)) {
    errors.push("assetStrategy is unsupported");
  }
  if (!isBoundedTextList(value.priorityOrder, 2, 5)) {
    errors.push("priorityOrder must contain 2 to 5 unique stable node ids");
  }
  if (!isBoundedTextList(value.mustRemove, 1, 8)) {
    errors.push("mustRemove must contain 1 to 8 concrete exclusions");
  }

  const primaryNodeId = typeof value.primaryNodeId === "string" ? value.primaryNodeId : "";
  const priorityOrder = Array.isArray(value.priorityOrder)
    ? value.priorityOrder.filter((item): item is string => typeof item === "string")
    : [];
  if (NON_SUBJECT_NODE_IDS.has(primaryNodeId)) {
    errors.push("primaryNodeId must name the visual subject, not the page or application shell");
  }
  if (primaryNodeId && !nodeIds.has(primaryNodeId)) {
    errors.push(`primaryNodeId ${primaryNodeId} is not a stable design node`);
  }
  if (priorityOrder.length > 0 && priorityOrder[0] !== primaryNodeId) {
    errors.push("priorityOrder must start with primaryNodeId");
  }
  for (const nodeId of priorityOrder) {
    if (!nodeIds.has(nodeId)) errors.push(`priorityOrder node ${nodeId} is not a stable design node`);
  }

  if (errors.length > 0) {
    pushFinding(findings, {
      code: "quality-contract-invalid",
      target: DIRECTION_CONTRACT_FILE,
      message: [...new Set(errors)].join("; "),
    });
    return undefined;
  }

  return {
    schemaVersion: 1,
    primaryNodeId,
    primarySubject: value.primarySubject as string,
    compositionArchetype: value.compositionArchetype as string,
    firstViewportGoal: value.firstViewportGoal as string,
    zoneBudget: value.zoneBudget as number,
    density: value.density as DirectionQualityContract["density"],
    materialLanguage: value.materialLanguage as string,
    assetStrategy: value.assetStrategy as DirectionQualityContract["assetStrategy"],
    mobilePreservation: value.mobilePreservation as string,
    priorityOrder,
    mustRemove: value.mustRemove as string[],
  };
}

async function hashSafeSourceTree(
  root: string,
  findings: PreviewCheckFinding[],
  current = root,
): Promise<HashedEntry[]> {
  const entries: HashedEntry[] = [];
  for (const entry of (await readdir(current, { withFileTypes: true }))
    .sort((left, right) => left.name.localeCompare(right.name))) {
    const absolute = path.join(current, entry.name);
    const relative = path.relative(root, absolute).split(path.sep).join("/");
    if (entry.isSymbolicLink()) {
      pushFinding(findings, {
        code: "unsafe-source",
        target: relative,
        message: "Selected source contains a symlink",
      });
      continue;
    }
    if (entry.isDirectory()) {
      entries.push(...await hashSafeSourceTree(root, findings, absolute));
      continue;
    }
    if (!entry.isFile()) {
      pushFinding(findings, {
        code: "unsafe-source",
        target: relative,
        message: "Selected source contains an unsupported filesystem entry",
      });
      continue;
    }
    const stats = await lstat(absolute);
    const canonical = await realpath(absolute);
    if (!stats.isFile() || canonical !== root && !canonical.startsWith(`${root}${path.sep}`)) {
      pushFinding(findings, {
        code: "unsafe-source",
        target: relative,
        message: "Selected source escapes its confined root",
      });
      continue;
    }
    const bytes = await readFile(canonical);
    entries.push({ relativePath: relative, hash: sha256(bytes), bytes });
  }
  return entries;
}

function requiredNodeCounts(messages: BridgeMessage[], channel: string): Map<string, number> {
  const ready = messages.find((message) => message.type === "cxd:ready" && message.channel === channel);
  const counts = new Map<string, number>();
  if (!ready || !Array.isArray(ready.nodes)) return counts;
  for (const node of ready.nodes) {
    if (typeof node !== "object" || node === null || Array.isArray(node)) continue;
    const id = (node as Record<string, unknown>).nodeId;
    if (typeof id === "string") counts.set(id, (counts.get(id) ?? 0) + 1);
  }
  return counts;
}

function selectedDirection(
  design: Extract<ReturnType<typeof validateDesign>, { surface: "web/app" }>,
): DirectionDefinition {
  const direction = design.workspace.directions.find(
    ({ id }) => id === design.workspace.selectedDirectionId,
  );
  if (!direction) throw new CodexDesignError("schema_invalid", "Selected direction is missing");
  return direction;
}

function exactOrigin(rawUrl: string, origin: string): boolean {
  try {
    return new URL(rawUrl).origin === origin;
  } catch {
    return false;
  }
}

function allowedPreviewUrl(rawUrl: string, origin: string): boolean {
  if (rawUrl === "about:blank" || rawUrl.startsWith("data:")) return true;
  return exactOrigin(rawUrl, origin);
}

function deadlineFailure(label: string): CodexDesignError {
  return new CodexDesignError("verification_failed", `Preview check exceeded its overall deadline during ${label}`);
}

async function withinDeadline<T>(promise: Promise<T>, deadline: PreviewDeadline, label: string): Promise<T> {
  const remaining = deadline.at - Date.now();
  if (remaining <= 0) throw deadlineFailure(label);
  const timeout = deadline.timers.delay(remaining);
  try {
    return await Promise.race([
      promise,
      timeout.promise.then(() => Promise.reject(deadlineFailure(label))),
    ]);
  } finally {
    timeout.cancel();
  }
}

function minimumPrimaryCoverage(contract: DirectionQualityContract): number {
  const strategyBase: Record<DirectionQualityContract["assetStrategy"], number> = {
    "real-local": 0.18,
    "generated-purposeful": 0.18,
    "data-native": 0.14,
    typographic: 0.08,
    none: 0.10,
  };
  const densityFactor: Record<DirectionQualityContract["density"], number> = {
    sparse: 1,
    balanced: 0.9,
    dense: 0.75,
  };
  return strategyBase[contract.assetStrategy] * densityFactor[contract.density];
}

async function collectCompositionEvidence(
  page: Page,
  contract: DirectionQualityContract,
  viewport: { width: number; height: number },
  deadline: PreviewDeadline,
  label: string,
): Promise<CompositionEvidence> {
  await withinDeadline(page.setViewportSize(viewport), deadline, `${label} viewport`);
  await withinDeadline(page.evaluate(() => new Promise<void>((resolve) => {
    requestAnimationFrame(() => requestAnimationFrame(() => resolve()));
  })), deadline, `${label} layout settle`);
  return withinDeadline(page.evaluate(({ primaryNodeId, priorityOrder, viewportWidth, viewportHeight }) => {
    const measure = (element: Element | undefined): ElementMeasure => {
      if (!(element instanceof HTMLElement) && !(element instanceof SVGElement)) {
        return { count: 0, width: 0, height: 0, visibleArea: 0 };
      }
      const style = getComputedStyle(element);
      const rect = element.getBoundingClientRect();
      const opacity = Number.parseFloat(style.opacity);
      if (
        style.display === "none"
        || style.visibility === "hidden"
        || Number.isFinite(opacity) && opacity <= 0.01
        || rect.width <= 0
        || rect.height <= 0
      ) {
        return { count: 1, width: rect.width, height: rect.height, visibleArea: 0 };
      }
      const left = Math.max(0, rect.left);
      const top = Math.max(0, rect.top);
      const right = Math.min(viewportWidth, rect.right);
      const bottom = Math.min(viewportHeight, rect.bottom);
      return {
        count: 1,
        width: rect.width,
        height: rect.height,
        visibleArea: Math.max(0, right - left) * Math.max(0, bottom - top),
      };
    };
    const nodeElements = (nodeId: string): Element[] => Array.from(
      document.querySelectorAll("[data-cxd-node]"),
    ).filter((element) => element.getAttribute("data-cxd-node") === nodeId);
    const measuredNode = (nodeId: string): ElementMeasure => {
      const elements = nodeElements(nodeId);
      const result = measure(elements[0]);
      return { ...result, count: elements.length };
    };
    const zones = Array.from(document.querySelectorAll("[data-cxd-zone]"))
      .filter((element) => measure(element).visibleArea > 0)
      .map((element) => element.getAttribute("data-cxd-zone") ?? "");
    return {
      primary: measuredNode(primaryNodeId),
      supports: priorityOrder.slice(1).map((nodeId) => ({
        nodeId,
        measure: measuredNode(nodeId),
      })),
      zones,
    };
  }, {
    primaryNodeId: contract.primaryNodeId,
    priorityOrder: contract.priorityOrder,
    viewportWidth: viewport.width,
    viewportHeight: viewport.height,
  }), deadline, `${label} composition evidence`);
}

async function inspectDirectionQuality(
  page: Page,
  contract: DirectionQualityContract,
  deadline: PreviewDeadline,
  findings: PreviewCheckFinding[],
): Promise<void> {
  const viewports = [
    { name: "desktop", width: 1440, height: 900 },
    { name: "mobile", width: 390, height: 844 },
  ] as const;
  const minimumCoverage = minimumPrimaryCoverage(contract);

  for (const viewport of viewports) {
    const evidence = await collectCompositionEvidence(page, contract, viewport, deadline, viewport.name);
    const primaryArea = evidence.primary.visibleArea;
    const viewportArea = viewport.width * viewport.height;
    const largestSupport = Math.max(
      0,
      ...evidence.supports.map(({ measure }) => measure.visibleArea),
    );
    if (primaryArea <= 1) {
      pushFinding(findings, {
        code: viewport.name === "mobile"
          ? "mobile-primary-subject-lost"
          : "primary-subject-not-dominant",
        target: contract.primaryNodeId,
        message: `Declared primary subject is not visibly present in the ${viewport.name} first viewport`,
      });
    } else if (
      primaryArea / viewportArea < minimumCoverage
      && primaryArea < largestSupport * 1.12
    ) {
      pushFinding(findings, {
        code: "primary-subject-not-dominant",
        target: contract.primaryNodeId,
        message: `Declared primary subject covers ${(primaryArea / viewportArea * 100).toFixed(1)}% of the ${viewport.name} viewport and is smaller than a supporting priority`,
      });
    }

    if (evidence.zones.length < 2) {
      pushFinding(findings, {
        code: "quality-contract-invalid",
        target: DIRECTION_CONTRACT_FILE,
        message: `The ${viewport.name} first viewport must expose at least two macro regions with data-cxd-zone`,
      });
    } else if (evidence.zones.length > contract.zoneBudget) {
      pushFinding(findings, {
        code: "zone-budget-exceeded",
        target: DIRECTION_CONTRACT_FILE,
        message: `The ${viewport.name} first viewport exposes ${evidence.zones.length} macro regions; contract budget is ${contract.zoneBudget}`,
      });
    }
  }
  await withinDeadline(
    page.setViewportSize({ width: 1440, height: 900 }),
    deadline,
    "desktop viewport restore",
  );
}

async function acquireWithinDeadline<T>(
  promise: Promise<T>,
  deadline: PreviewDeadline,
  label: string,
  closeLate: (value: T) => Promise<unknown>,
): Promise<T> {
  try {
    return await withinDeadline(promise, deadline, label);
  } catch (error) {
    void promise.then((value) => closeLate(value)).catch(() => undefined);
    throw error;
  }
}

async function runBoundedCleanup(
  actions: readonly CleanupAction[],
  budgetMs: number,
  timers: PreviewTimerRegistry,
): Promise<void> {
  const settleOne = async (action: CleanupAction): Promise<void> => {
    let pending: Promise<unknown>;
    try {
      pending = Promise.resolve().then(action.run);
    } catch {
      return;
    }
    const observed = pending.then(() => undefined, () => undefined);
    const timeout = timers.delay(budgetMs);
    try {
      await Promise.race([observed, timeout.promise]);
    } finally {
      timeout.cancel();
    }
  };
  const all = Promise.allSettled(actions.map(settleOne));
  const overallTimeout = timers.delay(budgetMs);
  try {
    await Promise.race([all, overallTimeout.promise]);
  } finally {
    overallTimeout.cancel();
  }
}

export async function previewCheckProjectInternal(
  projectDir: string,
  options: PreviewCheckOptions = {},
  dependencies: PreviewCheckInternalDependencies = {},
): Promise<PreviewCheckResult> {
  const deadlineMs = options.deadlineMs ?? DEFAULT_DEADLINE_MS;
  const quietWindowMs = options.quietWindowMs ?? DEFAULT_QUIET_WINDOW_MS;
  const serverPort = options.serverPort ?? 0;
  if (
    !Number.isInteger(deadlineMs) || deadlineMs < 100 || deadlineMs > 60_000
    || !Number.isInteger(quietWindowMs) || quietWindowMs < 0 || quietWindowMs > 5_000
    || !Number.isInteger(serverPort) || serverPort < 0 || serverPort > 65_535
  ) {
    throw new CodexDesignError("schema_invalid", "Preview check bounds are invalid");
  }
  const timers = new PreviewTimerRegistry(
    dependencies.setTimer ?? ((callback, delayMs) => setTimeout(callback, delayMs)),
    dependencies.clearTimer ?? ((timer) => clearTimeout(timer)),
  );
  const deadlineAt: PreviewDeadline = { at: Date.now() + deadlineMs, timers };
  const cleanupBudgetMs = dependencies.cleanupBudgetMs ?? DEFAULT_CLEANUP_BUDGET_MS;
  if (!Number.isInteger(cleanupBudgetMs) || cleanupBudgetMs < 25 || cleanupBudgetMs > 5_000) {
    throw new CodexDesignError("schema_invalid", "Preview cleanup budget is invalid");
  }
  const cleanupResource = dependencies.cleanupResource ?? (async (_name, close) => close());
  const cleanupActions: CleanupAction[] = [];
  const closeLate = (name: string, close: () => Promise<unknown>): Promise<void> => (
    runBoundedCleanup([{
      name,
      run: () => cleanupResource(name, close),
    }], cleanupBudgetMs, timers).catch(() => undefined)
  );
  const publication = await withinDeadline(
    resolveProjectPublication(projectDir),
    deadlineAt,
    "publication resolution",
  );
  await withinDeadline(
    validatePublicationObject(publication.objectDir, publication.project),
    deadlineAt,
    "publication validation",
  );
  const paths = getProjectPaths(publication.objectDir);
  const design = validateDesign(await withinDeadline(readJson(paths.design), deadlineAt, "design read"));
  if (design.surface !== "web/app") {
    throw new CodexDesignError("unsupported_surface", `Preview check cannot inspect ${design.surface}`);
  }
  const direction = selectedDirection(design);
  const publicationRoot = await withinDeadline(realpath(paths.root), deadlineAt, "publication confinement");
  const sourceRoot = await withinDeadline(
    realpath(path.join(paths.root, path.posix.dirname(direction.sourcePath))),
    deadlineAt,
    "source confinement",
  );
  if (!sourceRoot.startsWith(`${publicationRoot}${path.sep}`)) {
    throw new CodexDesignError("schema_invalid", "Selected source root escapes the publication");
  }
  const artifactPath = path.join(paths.root, ...direction.artifactPath.split("/"));
  const findings: PreviewCheckFinding[] = [];

  const sourceEntries = await withinDeadline(
    hashSafeSourceTree(sourceRoot, findings),
    deadlineAt,
    "source hashing",
  );
  try {
    const validation = validateSourceManifest(sourceEntries);
    if ((validation.documents["index.html"]?.nodeIds.length ?? 0) === 0) {
      throw new CodexDesignError("unsupported_source", "Selected source index has no stable nodes");
    }
  } catch (error) {
    pushFinding(findings, {
      code: "unsafe-source",
      target: sourceValidationErrorPath(error) ?? direction.sourcePath,
      message: error instanceof Error ? error.message : String(error),
    });
  }
  if (canonicalHash(sourceEntries.map(({ relativePath, hash }) => ({ relativePath, hash }))) !== direction.sourceHash) {
    pushFinding(findings, {
      code: "source-hash-mismatch",
      target: direction.sourcePath,
      message: "Selected source bytes do not match authoritative state",
    });
  }
  const qualityContract = readDirectionQualityContract(
    sourceEntries,
    new Set(design.nodes.map(({ id }) => id)),
    findings,
  );

  const artifact = await withinDeadline(readFile(artifactPath), deadlineAt, "artifact hashing")
    .catch((error: unknown) => {
      if (error instanceof CodexDesignError) throw error;
      pushFinding(findings, {
        code: "artifact-hash-mismatch",
        target: direction.artifactPath,
        message: `Selected artifact is missing or unreadable: ${error instanceof Error ? error.message : String(error)}`,
      });
      return Buffer.alloc(0);
    });
  const artifactHash = sha256(artifact);
  if (artifactHash !== direction.artifactHash) {
    pushFinding(findings, {
      code: "artifact-hash-mismatch",
      target: direction.artifactPath,
      message: "Selected artifact bytes do not match authoritative state",
    });
  }
  let server: WorkbenchServer | undefined;
  let browser: Browser | undefined;
  let context: BrowserContext | undefined;
  let page: Page | undefined;
  const networkAttempts: PreviewNetworkAttempt[] = [];
  const channel = `preview-${randomUUID()}`;
  try {
    server = await acquireWithinDeadline(
      startWorkbenchServer({
        projectDir,
        port: serverPort,
        pinPublication: publication,
      }),
      deadlineAt,
      "server launch",
      (late) => closeLate("late server", () => late.close()),
    );
    browser = await acquireWithinDeadline(
      chromium.launch({ headless: true, timeout: Math.max(1, deadlineAt.at - Date.now()) }),
      deadlineAt,
      "browser launch",
      (late) => closeLate("late browser", () => late.close()),
    );
    context = await acquireWithinDeadline(
      browser.newContext({ viewport: { width: 1440, height: 900 }, bypassCSP: true }),
      deadlineAt,
      "browser context",
      (late) => closeLate("late context", () => late.close()),
    );
    await withinDeadline(context.addCookies([{
      name: "cxd_canvas_session",
      value: server.token,
      domain: "127.0.0.1",
      path: "/canvas",
      httpOnly: true,
      sameSite: "Strict",
    }]), deadlineAt, "session bootstrap");
    const binding = await withinDeadline(context.exposeBinding(
      "__cxdPreviewReportNetworkAttempt",
      (_source, attempt: PreviewNetworkAttempt) => {
        if (typeof attempt?.url !== "string") return;
        networkAttempts.push({ api: attempt.api, url: attempt.url });
      },
    ), deadlineAt, "network evidence binding");
    cleanupActions.push({ name: "network evidence binding", run: () => binding.dispose() });
    const initScript = await withinDeadline(context.addInitScript(({ origin }) => {
      const runtime = globalThis as typeof globalThis & {
        __cxdPreviewMessages?: unknown[];
        __cxdPreviewReportNetworkAttempt?: (attempt: PreviewNetworkAttempt) => Promise<unknown>;
        [key: string]: unknown;
      };
      runtime.__cxdPreviewMessages = [];
      globalThis.addEventListener("message", (event) => runtime.__cxdPreviewMessages?.push(event.data));
      for (const api of ["WebSocket", "EventSource", "Worker", "SharedWorker"]) {
        const Native = runtime[api];
        if (typeof Native !== "function") continue;
        runtime[api] = new Proxy(Native, {
          construct(target, args, newTarget) {
            const rawUrl = String(args[0] ?? "");
            let external = true;
            try {
              external = new URL(rawUrl, location.href).origin !== origin;
            } catch {
              external = true;
            }
            if (external) {
              void runtime.__cxdPreviewReportNetworkAttempt?.({ api, url: rawUrl }).catch(() => undefined);
              throw new DOMException("Preview blocked an external connection", "SecurityError");
            }
            return Reflect.construct(target, args, newTarget);
          },
        });
      }
    }, { origin: server.origin }), deadlineAt, "message bootstrap");
    cleanupActions.push({ name: "preview init script", run: () => initScript.dispose() });
    page = await acquireWithinDeadline(
      context.newPage(),
      deadlineAt,
      "page creation",
      (late) => closeLate("late page", () => late.close()),
    );
    page.on("console", (message) => {
      if (message.type() !== "error") return;
      pushFinding(findings, {
        code: "fatal-console",
        target: direction.artifactPath,
        message: message.text(),
      });
    });
    page.on("pageerror", (error) => pushFinding(findings, {
      code: "page-error",
      target: direction.artifactPath,
      message: error.message,
    }));
    page.on("request", (request) => {
      if (allowedPreviewUrl(request.url(), server!.origin)) return;
      pushFinding(findings, {
        code: "external-request",
        target: request.url(),
        message: `Selected canvas attempted an external ${request.resourceType()} request`,
      });
    });
    page.on("requestfailed", (request) => {
      if (!exactOrigin(request.url(), server!.origin)) return;
      pushFinding(findings, {
        code: "asset-load-failed",
        target: request.url(),
        message: request.failure()?.errorText ?? "Local asset request failed",
      });
    });
    page.on("response", (response) => {
      if (!exactOrigin(response.url(), server!.origin)) {
        pushFinding(findings, {
          code: "external-request",
          target: response.url(),
          message: "Selected canvas received a response from an external origin",
        });
        return;
      }
      if (response.status() < 400) return;
      pushFinding(findings, {
        code: "asset-load-failed",
        target: response.url(),
        message: `Local asset returned HTTP ${response.status()}`,
      });
    });
    cleanupActions.push({
      name: "page listeners",
      run: async () => page?.removeAllListeners(undefined, { behavior: "ignoreErrors" }),
    });
    await withinDeadline(context.route("**/*", (route, request) => {
      if (allowedPreviewUrl(request.url(), server!.origin)) return route.continue();
      pushFinding(findings, {
        code: "external-request",
        target: request.url(),
        message: `Blocked external ${request.resourceType()} request before connection`,
      });
      return route.abort("blockedbyclient");
    }), deadlineAt, "HTTP routing");
    cleanupActions.push({
      name: "HTTP routes",
      run: async () => context?.unrouteAll({ behavior: "ignoreErrors" }),
    });
    await withinDeadline(context.routeWebSocket(/.*/, async (webSocket) => {
      pushFinding(findings, {
        code: "external-request",
        target: webSocket.url(),
        message: "Blocked WebSocket before connection",
      });
      await webSocket.close({ code: 1008, reason: "Preview network confinement" });
    }), deadlineAt, "WebSocket routing");

    const canvasUrl = new URL(
      `/canvas/${encodeURIComponent(direction.id)}/canvas.html`,
      server.origin,
    );
    canvasUrl.searchParams.set("channel", channel);
    canvasUrl.searchParams.set("projectRevision", String(design.meta.revision));
    canvasUrl.searchParams.set("directionRevision", String(direction.revision));
    await withinDeadline(page.goto(canvasUrl.href, {
      waitUntil: "load",
      timeout: Math.max(1, deadlineAt.at - Date.now()),
    }), deadlineAt, "canvas navigation");
    const readyBudget = Math.min(2_000, Math.max(1, deadlineAt.at - Date.now()));
    await page.waitForFunction(() => (
      ((globalThis as typeof globalThis & { __cxdPreviewMessages?: BridgeMessage[] })
        .__cxdPreviewMessages ?? [])
        .some((message) => message?.type === "cxd:ready")
    ), undefined, { timeout: readyBudget }).catch((error: unknown) => {
      if (Date.now() >= deadlineAt.at) throw deadlineFailure("bridge readiness");
      if (!(error instanceof Error)) throw error;
    });
    const quietWindow = timers.delay(quietWindowMs);
    cleanupActions.push({ name: "quiet window", run: async () => quietWindow.cancel() });
    try {
      await withinDeadline(quietWindow.promise, deadlineAt, "quiet window");
    } finally {
      quietWindow.cancel();
    }
    const messages = await withinDeadline(page.evaluate(() => (
      (globalThis as typeof globalThis & { __cxdPreviewMessages?: BridgeMessage[] })
        .__cxdPreviewMessages ?? []
    )), deadlineAt, "bridge evidence");
    for (const attempt of networkAttempts) {
      if (typeof attempt.url !== "string") continue;
      pushFinding(findings, {
        code: "external-request",
        target: attempt.url,
        message: `Blocked external ${typeof attempt.api === "string" ? attempt.api : "network API"} before connection`,
      });
    }
    const ready = messages.find((message) => (
      message.type === "cxd:ready"
      && message.channel === channel
      && message.projectRevision === design.meta.revision
      && message.directionRevision === direction.revision
    ));
    const loaded = await withinDeadline(page.evaluate(() => ({
      projectRevision: new URLSearchParams(location.search).get("projectRevision"),
      directionRevision: new URLSearchParams(location.search).get("directionRevision"),
    })), deadlineAt, "loaded revision evidence");
    if (
      !ready
      || loaded.projectRevision !== String(design.meta.revision)
      || loaded.directionRevision !== String(direction.revision)
    ) {
      pushFinding(findings, {
        code: "bridge-mismatch",
        target: direction.artifactPath,
        message: "cxd:ready channel or project/direction revision does not match authoritative state",
      });
    }
    for (const message of messages) {
      if (message.type !== "cxd:runtime-error") continue;
      pushFinding(findings, {
        code: "bridge-error",
        target: direction.artifactPath,
        message: typeof message.message === "string" ? message.message : "Bridge runtime error",
      });
    }
    const bridgeCounts = requiredNodeCounts(messages, channel);
    for (const node of design.nodes) {
      const domCount = await withinDeadline(
        page.locator(`[data-cxd-node="${node.id}"]`).count(),
        deadlineAt,
        `stable node ${node.id}`,
      );
      const bridgeCount = bridgeCounts.get(node.id) ?? 0;
      if (domCount !== 1 || bridgeCount !== 1) {
        pushFinding(findings, {
          code: "stable-node-count",
          target: node.id,
          message: `Required stable node count is DOM ${domCount}, bridge ${bridgeCount}; expected exactly one`,
        });
      }
    }
    if (qualityContract) {
      await inspectDirectionQuality(page, qualityContract, deadlineAt, findings);
    }

    let currentPublication;
    try {
      currentPublication = await withinDeadline(
        resolveProjectPublication(projectDir),
        deadlineAt,
        "current publication check",
      );
    } catch {
      currentPublication = undefined;
    }
    if (
      currentPublication === undefined
      || currentPublication.target !== publication.target
      || currentPublication.objectDir !== publication.objectDir
    ) {
      pushFinding(findings, {
        code: "stale-publication",
        target: direction.artifactPath,
        message: "Project publication changed during preview check; served bytes remained pinned",
      });
    }
  } catch (error) {
    throw new CodexDesignError(
      "verification_failed",
      `Preview browser infrastructure failed: ${error instanceof Error ? error.message : String(error)}`,
      error,
    );
  } finally {
    if (page) cleanupActions.push({
      name: "page",
      run: () => cleanupResource("page", () => page!.close()),
    });
    if (context) cleanupActions.push({
      name: "context",
      run: () => cleanupResource("context", () => context!.close()),
    });
    if (browser) cleanupActions.push({
      name: "browser",
      run: () => cleanupResource("browser", () => browser!.close()),
    });
    if (server) cleanupActions.push({
      name: "server",
      run: () => cleanupResource("server", () => server!.close()),
    });
    await runBoundedCleanup(cleanupActions, cleanupBudgetMs, timers);
    timers.cancelAll();
  }

  findings.sort((left, right) => findingKey(left).localeCompare(findingKey(right)));
  return {
    status: findings.length === 0 ? "pass" : "reject",
    revision: design.meta.revision,
    directionId: direction.id,
    artifactHash: direction.artifactHash,
    findings,
  };
}

export async function previewCheckProject(
  projectDir: string,
  options: PreviewCheckOptions = {},
): Promise<PreviewCheckResult> {
  return previewCheckProjectInternal(projectDir, options);
}

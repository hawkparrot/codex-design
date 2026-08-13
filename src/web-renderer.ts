import { lstat, readFile, readdir, realpath } from "node:fs/promises";
import path from "node:path";
import { CodexDesignError } from "./errors.js";
import { sha256, writeJsonAtomic, writeTextAtomic } from "./fs.js";
import { assertProjectReady, commitProjectTree, getProjectPaths } from "./project.js";
import { validateDesign, validateVerificationReport } from "./schema.js";
import {
  validateSourceDocument,
  validateSourceManifest,
  type SourceManifestEntry,
} from "./source-validator.js";
import type { DesignCxd, VerificationReport } from "./types.js";
import { validateNodeAdjustment } from "./workspace-schema.js";
import type { DirectionDefinition, NodeAdjustment } from "./workspace-types.js";
import { getDirectionPaths } from "./workspace.js";
import { WEB_BRIDGE_SOURCE } from "./web-bridge.js";

export interface WebRenderResult {
  artifact: string;
  artifactHash: string;
  revision: number;
}

export interface MaterializedWebProject extends WebRenderResult {
  design: Extract<DesignCxd, { surface: "web/app" }>;
}

const FAVICON = "data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 16 16'%3E%3Crect width='16' height='16' rx='4' fill='%23f05b36'/%3E%3C/svg%3E";

export function validateWebSourceHtml(html: string): string[] {
  const ids = validateSourceDocument("index.html", html).nodeIds;
  if (ids.length === 0) {
    throw new CodexDesignError("unsupported_source", "Web source requires valid data-cxd-node ids");
  }
  return ids;
}

async function collectSafeSourceManifest(sourceRoot: string): Promise<SourceManifestEntry[]> {
  const canonicalRoot = await realpath(sourceRoot);
  const entries: SourceManifestEntry[] = [];
  async function visit(current: string): Promise<void> {
    for (const entry of (await readdir(current, { withFileTypes: true }))
      .sort((left, right) => left.name.localeCompare(right.name))) {
      const absolute = path.join(current, entry.name);
      const relativePath = path.relative(sourceRoot, absolute).split(path.sep).join("/");
      if (entry.isSymbolicLink()) {
        throw new CodexDesignError("unsafe_source", `Rendered source contains a symlink: ${relativePath}`);
      }
      if (entry.isDirectory()) {
        await visit(absolute);
        continue;
      }
      if (!entry.isFile()) {
        throw new CodexDesignError("unsafe_source", `Rendered source contains an unsupported entry: ${relativePath}`);
      }
      const stats = await lstat(absolute);
      const canonicalFile = await realpath(absolute);
      if (
        stats.isSymbolicLink()
        || !stats.isFile()
        || !canonicalFile.startsWith(`${canonicalRoot}${path.sep}`)
      ) {
        throw new CodexDesignError("unsafe_source", `Rendered source escapes its root: ${relativePath}`);
      }
      entries.push({ relativePath, bytes: await readFile(canonicalFile) });
    }
  }
  await visit(sourceRoot);
  return entries;
}

function cssValue(adjustment: NodeAdjustment): string {
  validateNodeAdjustment(adjustment);
  const { property, value } = adjustment;
  if (property === "fontFamily") return `font-family:"${String(value)}"`;
  if (property === "lineHeight") return `line-height:${String(value)}`;
  if (property === "color") return `color:${String(value)}`;
  if (property === "backgroundColor") return `background-color:${String(value)}`;
  if (property === "opacity") return `opacity:${String(value)}`;
  if (property === "textAlign") return `text-align:${String(value)}`;
  if (property === "motionDelay") return `--cxd-motion-delay:${String(value)}ms`;
  if (property === "motionDuration") return `--cxd-motion-duration:${String(value)}ms`;
  if (property === "motionEasing") return `--cxd-motion-easing:${String(value)}`;
  const names: Record<string, string> = {
    fontSize: "font-size",
    letterSpacing: "letter-spacing",
    padding: "padding",
    gap: "gap",
    borderRadius: "border-radius",
    width: "width",
    height: "height",
  };
  const name = names[property];
  if (!name) throw new CodexDesignError("schema_invalid", `Adjustment requires grouped serialization: ${property}`);
  return `${name}:${String(value)}px`;
}

function renderOverrides(direction: DirectionDefinition, nodeIds: string[]): string {
  const available = new Set(nodeIds);
  const rules: string[] = [];
  for (const [nodeId, rawAdjustments] of Object.entries(direction.adjustments)
    .sort(([left], [right]) => left.localeCompare(right))) {
    if (!available.has(nodeId)) {
      throw new CodexDesignError("unknown_target", `Adjustment target is missing from source: ${nodeId}`);
    }
    const adjustments = rawAdjustments.map(validateNodeAdjustment);
    const x = adjustments.find(({ property }) => property === "x")?.value ?? 0;
    const y = adjustments.find(({ property }) => property === "y")?.value ?? 0;
    const declarations = adjustments
      .filter(({ property }) => property !== "x" && property !== "y")
      .sort((left, right) => left.property.localeCompare(right.property))
      .map(cssValue);
    if (x !== 0 || y !== 0) declarations.push(`transform:translate3d(${String(x)}px,${String(y)}px,0)`);
    if (declarations.length > 0) {
      rules.push(`[data-cxd-node="${nodeId}"]{${declarations.join(";")}}`);
    }
  }
  return rules.join("\n");
}

export function renderWebDirection(
  design: DesignCxd,
  direction: DirectionDefinition,
  sourceHtml: string,
  validatedNodeIds?: readonly string[],
): string {
  if (design.surface !== "web/app") {
    throw new CodexDesignError("unsupported_surface", `Cannot web-render ${design.surface}`);
  }
  const canonicalDirection = design.workspace.directions.find(({ id }) => id === direction.id);
  if (!canonicalDirection) {
    throw new CodexDesignError("unknown_target", `Unknown direction: ${direction.id}`);
  }
  const nodeIds = validatedNodeIds ? [...validatedNodeIds] : validateWebSourceHtml(sourceHtml);
  if (nodeIds.length === 0) {
    throw new CodexDesignError("unsupported_source", "Web source requires valid data-cxd-node ids");
  }
  const overrides = renderOverrides(canonicalDirection, nodeIds);
  const headInjection = `<base href="./source/">\n<link rel="icon" href="${FAVICON}">`;
  const overrideInjection = `<style data-cxd-runtime="web-app">${overrides}</style>`;
  const bodyInjection = `<script data-cxd-runtime="web-app">${WEB_BRIDGE_SOURCE}</script>`;
  return sourceHtml
    .replace(/<head([^>]*)>/i, `<head$1>\n${headInjection}`)
    .replace(/<\/head>/i, `${overrideInjection}\n</head>`)
    .replace(/<\/body>/i, `${bodyInjection}\n</body>`);
}

function notRunWebReport(
  design: Extract<DesignCxd, { surface: "web/app" }>,
  artifactHash: string,
  artifactPath: string,
): VerificationReport {
  return validateVerificationReport({
    schemaVersion: design.meta.schemaVersion,
    surface: "web/app",
    projectRevision: design.meta.revision,
    artifactHash,
    status: "not-run",
    blocking: [],
    warnings: [],
    evidence: {
      artifact: artifactPath,
      viewports: [],
      statesOrBeats: [],
      regions: [],
      screenshots: [],
      console: "not-checked",
      lint: "not-checked",
      referenceRole: design.contract.referenceRole,
    },
    nextAction: "patch",
  });
}

export async function materializeWebProject(
  projectDir: string,
  inputDesign?: Extract<DesignCxd, { surface: "web/app" }>,
): Promise<MaterializedWebProject> {
  const paths = getProjectPaths(projectDir);
  const current = inputDesign ?? validateDesign(JSON.parse(await readFile(paths.design, "utf8")));
  if (current.surface !== "web/app") {
    throw new CodexDesignError("unsupported_surface", `Cannot web-render ${current.surface}`);
  }
  const next = structuredClone(current);
  const rendered: Array<{ direction: DirectionDefinition; html: string; hash: string; artifact: string }> = [];
  for (const direction of next.workspace.directions) {
    const directionPaths = getDirectionPaths(paths.root, direction.id);
    const manifest = await collectSafeSourceManifest(directionPaths.sourceRoot);
    const validation = validateSourceManifest(manifest);
    const sourceEntry = manifest.find(({ relativePath }) => relativePath === "index.html");
    if (!sourceEntry) {
      throw new CodexDesignError("unsupported_source", `Direction source is missing index.html: ${direction.id}`);
    }
    const nodeIds = validation.documents["index.html"]?.nodeIds ?? [];
    const html = renderWebDirection(next, direction, sourceEntry.bytes.toString("utf8"), nodeIds);
    rendered.push({ direction, html, hash: sha256(html), artifact: directionPaths.canvas });
  }
  for (const output of rendered) {
    await writeTextAtomic(output.artifact, output.html);
    output.direction.artifactHash = output.hash;
  }
  const selected = rendered.find(({ direction }) => direction.id === next.workspace.selectedDirectionId);
  if (!selected) throw new CodexDesignError("schema_invalid", "Selected direction was not rendered");
  const report = notRunWebReport(next, selected.hash, selected.direction.artifactPath);
  validateDesign(next);
  await writeJsonAtomic(paths.design, next);
  await writeJsonAtomic(paths.report, report);
  return {
    artifact: selected.artifact,
    artifactHash: selected.hash,
    revision: next.meta.revision,
    design: next,
  };
}

export async function renderWebProject(projectDir: string): Promise<WebRenderResult> {
  const paths = await assertProjectReady(projectDir);
  const materialized = await materializeWebProject(paths.root);
  await commitProjectTree(paths.root);
  return {
    artifact: materialized.artifact,
    artifactHash: materialized.artifactHash,
    revision: materialized.revision,
  };
}

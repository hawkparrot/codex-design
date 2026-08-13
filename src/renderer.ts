import { lstat, realpath } from "node:fs/promises";
import path from "node:path";
import { CodexDesignError } from "./errors.js";
import { readJson, sha256, writeTextAtomic } from "./fs.js";
import { assertProjectReady, commitProjectTree } from "./project.js";
import {
  assertSafeAssetOutputPath,
  assertSafeTokenValue,
  cssVariable,
  renderAnimationTemplate,
} from "./render-template.js";
import { validateDesign } from "./schema.js";
import type { DesignCxd, TokenManifest } from "./types.js";
import { CODEX_DESIGN_VERSION } from "./version.js";
import { renderWebProject } from "./web-renderer.js";

export interface RenderResult {
  artifact: string;
  artifactHash: string;
  revision: number;
}

const REQUIRED_RENDER_TOKENS = [
  "color.background",
  "color.text",
  "color.accent",
  "type.display",
  "type.body",
  "space.stagePadding",
] as const;

const TOKEN_SOURCES = new Set(["tokens-json", "css-variable", "fallback"]);
const IMAGE_EXTENSIONS = new Set([".svg", ".png", ".jpg", ".jpeg", ".webp", ".gif", ".avif"]);
const FONT_EXTENSIONS = new Set([".woff2", ".woff", ".ttf", ".otf"]);
const ASSET_ID = /^asset\.[a-z0-9][a-z0-9._-]*$/;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isNonEmptyCleanString(value: unknown): value is string {
  return typeof value === "string"
    && value.length > 0
    && value === value.trim()
    && !/[\u0000-\u001f\u007f]/.test(value);
}

export function validateTokenManifest(value: unknown): TokenManifest {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new CodexDesignError("schema_invalid", "tokens.json must be an object");
  }
  const candidate = value as Record<string, unknown>;
  if (candidate.schemaVersion !== CODEX_DESIGN_VERSION) {
    throw new CodexDesignError(
      "schema_invalid",
      `tokens.json schema version is unsupported: ${String(candidate.schemaVersion)}`,
    );
  }

  const values = candidate.values;
  if (typeof values !== "object" || values === null || Array.isArray(values)) {
    throw new CodexDesignError("schema_invalid", "tokens.values must be an object");
  }
  const cssVariables = new Map<string, string>();
  for (const [id, entry] of Object.entries(values as Record<string, unknown>)) {
    if (
      !isRecord(entry)
      || typeof entry.value !== "string"
      || !TOKEN_SOURCES.has(String(entry.source))
      || !isNonEmptyCleanString(entry.sourcePath)
    ) {
      throw new CodexDesignError("schema_invalid", `Invalid token entry: ${id}`);
    }
    assertSafeTokenValue(id, entry.value);
    const variable = cssVariable(id);
    const existingId = cssVariables.get(variable);
    if (existingId) {
      throw new CodexDesignError(
        "schema_invalid",
        `Token ids collapse to the same CSS variable: ${existingId}, ${id}`,
      );
    }
    cssVariables.set(variable, id);
  }
  for (const id of REQUIRED_RENDER_TOKENS) {
    if (!Object.hasOwn(values, id)) {
      throw new CodexDesignError("schema_invalid", `Missing required render token: ${id}`);
    }
  }

  const assets = candidate.assets;
  if (!Array.isArray(assets)) {
    throw new CodexDesignError("schema_invalid", "tokens.assets must be an array");
  }
  const assetIds = new Set<string>();
  for (const asset of assets) {
    if (
      !isRecord(asset)
      || !isNonEmptyCleanString(asset.id)
      || !ASSET_ID.test(asset.id)
      || (asset.kind !== "image" && asset.kind !== "font")
      || !isNonEmptyCleanString(asset.sourcePath)
      || !isNonEmptyCleanString(asset.outputPath)
    ) {
      throw new CodexDesignError("schema_invalid", "Invalid asset entry");
    }
    if (assetIds.has(asset.id)) {
      throw new CodexDesignError("schema_invalid", `Duplicate asset id: ${asset.id}`);
    }
    assetIds.add(asset.id);
    assertSafeAssetOutputPath(asset.outputPath);
    const extension = path.posix.extname(asset.outputPath).toLowerCase();
    const supported = asset.kind === "image" ? IMAGE_EXTENSIONS : FONT_EXTENSIONS;
    if (!supported.has(extension)) {
      throw new CodexDesignError(
        "schema_invalid",
        `Asset kind and extension disagree: ${asset.id}`,
      );
    }
  }

  return candidate as unknown as TokenManifest;
}

export async function validateLocalAssets(
  tokens: TokenManifest,
  projectRoot: string,
): Promise<void> {
  let canonicalAssets: string;
  try {
    canonicalAssets = await realpath(path.join(projectRoot, "assets"));
  } catch {
    throw new CodexDesignError("schema_invalid", "Project assets directory is missing");
  }
  for (const asset of tokens.assets) {
    const assetPath = path.join(projectRoot, ...asset.outputPath.split("/"));
    try {
      const stats = await lstat(assetPath);
      if (stats.isSymbolicLink() || !stats.isFile()) {
        throw new Error("not a regular file");
      }
      const canonicalAsset = await realpath(assetPath);
      if (!canonicalAsset.startsWith(`${canonicalAssets}${path.sep}`)) {
        throw new Error("outside assets root");
      }
    } catch {
      throw new CodexDesignError(
        "schema_invalid",
        `Asset is not a canonical local file: ${asset.outputPath}`,
      );
    }
  }
}

export function renderHtml(design: DesignCxd, tokens: TokenManifest): string {
  if (design.surface !== "animation-demo" || !design.animation) {
    throw new CodexDesignError("unsupported_surface", `Cannot render ${design.surface}`);
  }
  validateTokenManifest(tokens);
  return renderAnimationTemplate(design, tokens);
}

export async function renderProject(projectDir: string): Promise<RenderResult> {
  const paths = await assertProjectReady(projectDir);
  let design: DesignCxd;
  let html: string;
  try {
    design = validateDesign(await readJson(paths.design));
    if (design.surface === "web/app") return await renderWebProject(projectDir);
    const tokens = validateTokenManifest(await readJson(paths.tokens));
    await validateLocalAssets(tokens, paths.root);
    html = renderHtml(design, tokens);
    await writeTextAtomic(paths.canvas, html);
  } catch (error) {
    if (error instanceof CodexDesignError) throw error;
    throw new CodexDesignError("render_failed", error instanceof Error ? error.message : String(error));
  }
  try {
    await commitProjectTree(projectDir);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new CodexDesignError("render_failed", `Commit failed: ${message}`);
  }
  return { artifact: paths.canvas, artifactHash: sha256(html), revision: design.meta.revision };
}

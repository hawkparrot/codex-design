import { readFile, readdir } from "node:fs/promises";
import path from "node:path";
import { CodexDesignError } from "./errors.js";
import type { ComponentManifest, TokenEntry, TokenManifest } from "./types.js";
import { CODEX_DESIGN_VERSION } from "./version.js";

export interface DesignSystemImport {
  tokens: TokenManifest;
  components: ComponentManifest;
}

const FALLBACKS: Record<string, string> = {
  "color.background": "#f7f3ea",
  "color.text": "#20211f",
  "color.accent": "#2f6f6d",
  "type.display": "48px",
  "type.body": "17px",
  "space.stagePadding": "32px",
};

const SKIP_DIRS = new Set([".codex-design", ".git", "dist", "node_modules"]);
const ASSET_KIND: Record<string, "image" | "font"> = {
  ".png": "image",
  ".jpg": "image",
  ".jpeg": "image",
  ".svg": "image",
  ".webp": "image",
  ".woff": "font",
  ".woff2": "font",
  ".ttf": "font",
};
const TOKEN_ID = /^[a-z][a-zA-Z0-9-]*(\.[a-zA-Z0-9-]+)+$/;
const UNSAFE_CSS_VALUE =
  /[<>{};\\@\u0000-\u001f\u007f]|\/\*|\*\/|\b(?:url|expression)\s*\(|(?:https?|data|file|javascript):/i;

function assertSafeToken(id: string, value: string, sourcePath: string): void {
  if (!TOKEN_ID.test(id) || UNSAFE_CSS_VALUE.test(value)) {
    throw new CodexDesignError("schema_invalid", `Unsafe token ${id} in ${sourcePath}`);
  }
}

function toPosix(filePath: string): string {
  return filePath.split(path.sep).join("/");
}

async function walk(root: string, current = root): Promise<string[]> {
  const entries = await readdir(current, { withFileTypes: true });
  const files: string[] = [];
  for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
    if (entry.isDirectory() && SKIP_DIRS.has(entry.name)) continue;
    const absolute = path.join(current, entry.name);
    if (entry.isDirectory()) files.push(...(await walk(root, absolute)));
    else if (entry.isFile()) files.push(absolute);
  }
  return files;
}

function tokenIdFromCss(name: string): string {
  const raw = name.replace(/^--/, "");
  const [group = "token", ...segments] = raw.split("-");
  if (group === "space") {
    const tokenName = segments
      .map((segment, index) => index === 0 ? segment : `${segment.charAt(0).toUpperCase()}${segment.slice(1)}`)
      .join("");
    return `space.${tokenName}`;
  }
  return `${group}.${segments.join("-")}`;
}

function assetSlug(relativePath: string): string {
  return relativePath.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");
}

export async function importDesignSystem(sourceDir: string): Promise<DesignSystemImport> {
  const root = path.resolve(sourceDir);
  const files = await walk(root);
  const values: Record<string, TokenEntry> = Object.fromEntries(
    Object.entries(FALLBACKS).map(([id, value]) => [
      id,
      { value, source: "fallback" as const, sourcePath: "builtin" },
    ]),
  );
  const classSources = new Map<string, string>();
  const assets: TokenManifest["assets"] = [];
  const assetIds = new Map<string, string>();
  const assetOutputs = new Map<string, string>();

  for (const absolute of files.filter((file) => file.endsWith(".css"))) {
    const relative = toPosix(path.relative(root, absolute));
    const css = await readFile(absolute, "utf8");
    for (const match of css.matchAll(/(--[a-zA-Z0-9-]+)\s*:\s*([^;]+);/g)) {
      const name = match[1];
      const value = match[2];
      if (name && value) {
        const id = tokenIdFromCss(name);
        const normalizedValue = value.trim();
        assertSafeToken(id, normalizedValue, relative);
        values[id] = {
          value: normalizedValue,
          source: "css-variable",
          sourcePath: relative,
        };
      }
    }
    for (const match of css.matchAll(/\.([a-zA-Z][a-zA-Z0-9_-]*)\s*[{,:]/g)) {
      const className = match[1];
      if (className && !classSources.has(className)) classSources.set(className, relative);
    }
  }

  const tokenFile = files.find((file) => path.dirname(file) === root && path.basename(file) === "tokens.json");
  if (tokenFile) {
    const parsed = JSON.parse(await readFile(tokenFile, "utf8")) as Record<string, unknown>;
    for (const [id, value] of Object.entries(parsed)) {
      if (typeof value === "string") {
        assertSafeToken(id, value, "tokens.json");
        values[id] = { value, source: "tokens-json", sourcePath: "tokens.json" };
      }
    }
  }

  for (const absolute of files) {
    const extension = path.extname(absolute).toLowerCase();
    const kind = ASSET_KIND[extension];
    if (!kind) continue;
    const relative = toPosix(path.relative(root, absolute));
    const slug = assetSlug(relative.slice(0, -extension.length));
    const id = `asset.${slug}`;
    const outputPath = `assets/${slug}${extension}`;
    const idConflict = assetIds.get(id);
    const outputConflict = assetOutputs.get(outputPath);
    if (idConflict || outputConflict) {
      const conflict = idConflict ?? outputConflict;
      throw new CodexDesignError(
        "schema_invalid",
        `Asset ${relative} collides with ${conflict} after normalization`,
      );
    }
    assetIds.set(id, relative);
    assetOutputs.set(outputPath, relative);
    assets.push({
      id,
      kind,
      sourcePath: relative,
      outputPath,
    });
  }

  return {
    tokens: { schemaVersion: CODEX_DESIGN_VERSION, values, assets },
    components: {
      schemaVersion: CODEX_DESIGN_VERSION,
      classes: [...classSources.entries()]
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([name, sourcePath]) => ({ name, sourcePath })),
    },
  };
}

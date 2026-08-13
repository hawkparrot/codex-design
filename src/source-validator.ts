import path from "node:path";
import { parse, parseFragment } from "parse5";
import postcss from "postcss";
import valueParser from "postcss-value-parser";
import { parseSrcset } from "srcset";
import { CodexDesignError } from "./errors.js";

const NODE_ID = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
const SOURCE_ORIGIN = "http://cxd-source.invalid";
const SOURCE_PREFIX = "/__cxd_source__/";
const HTML_NAMESPACE = "http://www.w3.org/1999/xhtml";
const SVG_NAMESPACE = "http://www.w3.org/2000/svg";
const MAX_EMBEDDED_DOCUMENT_DEPTH = 8;
const MAX_PARSED_NODES = 20_000;
const URL_ATTRIBUTES = new Set([
  "action",
  "background",
  "cite",
  "data",
  "formaction",
  "href",
  "longdesc",
  "manifest",
  "poster",
  "src",
  "usemap",
  "xlink:href",
]);
const SRCSET_ATTRIBUTES = new Set(["imagesrcset", "srcset"]);
const MULTI_URL_ATTRIBUTES = new Set([
  "archive",
  "attributionsrc",
  "ping",
  "profile",
]);
const SVG_PRESENTATION_IRI_ATTRIBUTES = new Set([
  "clip-path",
  "cursor",
  "fill",
  "filter",
  "marker",
  "marker-end",
  "marker-mid",
  "marker-start",
  "mask",
  "stroke",
]);

export interface SourceManifestEntry {
  relativePath: string;
  bytes: Buffer;
}

export interface ValidatedSourceReference {
  fromPath: string;
  rawValue: string;
  resolvedPath?: string;
  context: string;
}

export interface ValidatedSourceDocument {
  nodeIds: string[];
}

export interface ValidatedSourceManifest {
  documents: Record<string, ValidatedSourceDocument>;
  references: ValidatedSourceReference[];
}

export interface ValidateSourceManifestOptions {
  requireTargets?: boolean;
}

interface ParsedAttribute {
  name: string;
  value: string;
  prefix?: string;
}

interface ParsedNode {
  nodeName: string;
  tagName?: string;
  namespaceURI?: string;
  value?: string;
  attrs?: ParsedAttribute[];
  childNodes?: ParsedNode[];
  content?: ParsedNode;
  sourceCodeLocation?: unknown;
}

interface ValidationBudget {
  parsedNodes: number;
}

function unsafe(message: string, cause?: unknown): never {
  throw new CodexDesignError("unsafe_source", message, cause);
}

function unsafeAt(sourcePath: string, message: string, cause?: unknown): never {
  throw new CodexDesignError("unsafe_source", message, { sourcePath, cause });
}

function unsupportedAt(sourcePath: string, message: string): never {
  throw new CodexDesignError("unsupported_source", message, { sourcePath });
}

export function sourceValidationErrorPath(error: unknown): string | undefined {
  if (!(error instanceof CodexDesignError)) return undefined;
  if (typeof error.details !== "object" || error.details === null || Array.isArray(error.details)) return undefined;
  const sourcePath = (error.details as Record<string, unknown>).sourcePath;
  return typeof sourcePath === "string" ? sourcePath : undefined;
}

function canonicalManifestPath(rawPath: string): string {
  if (
    rawPath.length === 0
    || rawPath.includes("\\")
    || path.posix.isAbsolute(rawPath)
    || rawPath === ".."
    || rawPath.startsWith("../")
  ) {
    unsafe(`Source manifest path escapes its root: ${rawPath}`);
  }
  const normalized = path.posix.normalize(rawPath);
  if (normalized !== rawPath || normalized === ".") {
    unsafe(`Source manifest path is not canonical: ${rawPath}`);
  }
  return normalized;
}

function decodeCssEscapes(value: string): string {
  return value.replace(/\\(?:([0-9a-f]{1,6})\s?|(.))/gis, (_match, hex?: string, escaped?: string) => (
    hex === undefined ? (escaped ?? "") : String.fromCodePoint(Number.parseInt(hex, 16))
  ));
}

function referenceTarget(
  rawValue: string,
  fromPath: string,
  context: string,
  manifestPaths: ReadonlySet<string>,
  requireTargets: boolean,
): ValidatedSourceReference {
  const value = decodeCssEscapes(rawValue.trim());
  const reference: ValidatedSourceReference = { fromPath, rawValue, context };
  if (value.length === 0 || value.startsWith("#")) return reference;
  if (/^data:image\//i.test(value)) return reference;
  if (
    value.startsWith("/")
    || value.startsWith("\\")
    || value.includes("\\")
    || value.startsWith("//")
    || /^[a-z][a-z0-9+.-]*:/i.test(value)
  ) {
    unsafeAt(fromPath, `Source contains an unsafe ${context} reference in ${fromPath}: ${rawValue}`);
  }

  let resolvedUrl: URL;
  try {
    resolvedUrl = new URL(value, `${SOURCE_ORIGIN}${SOURCE_PREFIX}${fromPath}`);
  } catch (error) {
    unsafeAt(fromPath, `Source contains an invalid ${context} reference in ${fromPath}: ${rawValue}`, error);
  }
  if (resolvedUrl.origin !== SOURCE_ORIGIN || !resolvedUrl.pathname.startsWith(SOURCE_PREFIX)) {
    unsafeAt(fromPath, `Source reference escapes its root in ${fromPath}: ${rawValue}`);
  }
  let resolvedPath: string;
  try {
    resolvedPath = decodeURIComponent(resolvedUrl.pathname.slice(SOURCE_PREFIX.length));
  } catch (error) {
    unsafeAt(fromPath, `Source contains an invalid encoded reference in ${fromPath}: ${rawValue}`, error);
  }
  resolvedPath = path.posix.normalize(resolvedPath);
  if (resolvedPath === ".." || resolvedPath.startsWith("../") || path.posix.isAbsolute(resolvedPath)) {
    unsafeAt(fromPath, `Source reference escapes its root in ${fromPath}: ${rawValue}`);
  }
  reference.resolvedPath = resolvedPath;
  if (requireTargets && !manifestPaths.has(resolvedPath)) {
    unsafeAt(fromPath, `Source reference target is missing from the manifest in ${fromPath}: ${rawValue}`);
  }
  return reference;
}

type CssValueNode = ReturnType<typeof valueParser>["nodes"][number];

function cssArgument(nodes: CssValueNode[]): string {
  const meaningful = nodes.filter(({ type }) => type !== "space" && type !== "comment");
  if (meaningful.length === 1 && (meaningful[0]!.type === "string" || meaningful[0]!.type === "word")) {
    return meaningful[0]!.value;
  }
  return valueParser.stringify(nodes).trim();
}

function collectCssReferences(
  css: string,
  fromPath: string,
  context: string,
  manifestPaths: ReadonlySet<string>,
  requireTargets: boolean,
  references: ValidatedSourceReference[],
): void {
  let root: postcss.Root;
  try {
    root = context === "style attribute"
      ? postcss.parse(`:root{${css}}`, { from: fromPath })
      : postcss.parse(css, { from: fromPath });
  } catch (error) {
    unsafeAt(fromPath, `Source contains invalid CSS in ${fromPath}`, error);
  }
  root.walkAtRules((rule) => {
    if (rule.name.toLowerCase() !== "import") return;
    const parsed = valueParser(rule.params);
    const first = parsed.nodes.find(({ type }) => type !== "space" && type !== "comment");
    if (!first) unsafeAt(fromPath, `CSS import is missing a target in ${fromPath}`);
    const raw = first.type === "function"
      ? cssArgument(first.nodes)
      : first.value;
    references.push(referenceTarget(raw, fromPath, "CSS import", manifestPaths, requireTargets));
  });
  root.walkDecls((declaration) => {
    collectCssValueReferences(
      declaration.value,
      fromPath,
      context,
      manifestPaths,
      requireTargets,
      references,
    );
  });
}

function collectCssValueReferences(
  value: string,
  fromPath: string,
  context: string,
  manifestPaths: ReadonlySet<string>,
  requireTargets: boolean,
  references: ValidatedSourceReference[],
): void {
  valueParser(value).walk((node) => {
    if (node.type !== "function" || decodeCssEscapes(node.value).toLowerCase() !== "url") return;
    references.push(referenceTarget(
      cssArgument(node.nodes),
      fromPath,
      context,
      manifestPaths,
      requireTargets,
    ));
    return false;
  });
}

function walk(
  node: ParsedNode,
  visit: (node: ParsedNode) => void,
  budget: ValidationBudget,
  sourcePath: string,
): void {
  budget.parsedNodes += 1;
  if (budget.parsedNodes > MAX_PARSED_NODES) {
    unsafeAt(sourcePath, `Source exceeds the ${MAX_PARSED_NODES} parsed-node limit: ${sourcePath}`);
  }
  visit(node);
  for (const child of node.childNodes ?? []) walk(child, visit, budget, sourcePath);
  if (node.content) walk(node.content, visit, budget, sourcePath);
}

function attributeName(attribute: ParsedAttribute): string {
  return attribute.prefix ? `${attribute.prefix}:${attribute.name}` : attribute.name;
}

function textContent(node: ParsedNode): string {
  let output = node.nodeName === "#text" ? (node.value ?? "") : "";
  for (const child of node.childNodes ?? []) output += textContent(child);
  return output;
}

function collectMarkupReferences(
  source: string,
  fromPath: string,
  manifestPaths: ReadonlySet<string>,
  requireTargets: boolean,
  references: ValidatedSourceReference[],
  budget: ValidationBudget,
  embeddedDepth = 0,
  requireAuthoredStructure = true,
): ValidatedSourceDocument {
  const isSvg = fromPath.toLowerCase().endsWith(".svg");
  const root = (isSvg
    ? parseFragment(source, { sourceCodeLocationInfo: true })
    : parse(source, { sourceCodeLocationInfo: true })) as unknown as ParsedNode;
  const nodeIds: string[] = [];
  let authoredHeadCount = 0;
  let authoredBodyCount = 0;
  walk(root, (node) => {
    const tagName = node.tagName?.toLowerCase();
    if (node.sourceCodeLocation && tagName === "head") authoredHeadCount += 1;
    if (node.sourceCodeLocation && tagName === "body") authoredBodyCount += 1;
    if (tagName === "base") unsafe(`Source cannot define a base element: ${fromPath}`);
    const attributes = node.attrs ?? [];
    if (attributes.some(({ name }) => name.toLowerCase() === "data-cxd-runtime")) {
      unsafe(`Source already contains a Codex Design runtime: ${fromPath}`);
    }
    const nodeId = attributes.find(({ name }) => name.toLowerCase() === "data-cxd-node")?.value;
    if (nodeId !== undefined) {
      if (!NODE_ID.test(nodeId) || nodeIds.includes(nodeId)) {
        unsupportedAt(fromPath, `Source contains an invalid or duplicate data-cxd-node in ${fromPath}: ${nodeId}`);
      }
      nodeIds.push(nodeId);
    }
    for (const attribute of attributes) {
      const name = attributeName(attribute).toLowerCase();
      if (
        node.namespaceURI === HTML_NAMESPACE
        && tagName === "iframe"
        && name === "srcdoc"
      ) {
        if (embeddedDepth >= MAX_EMBEDDED_DOCUMENT_DEPTH) {
          unsafeAt(fromPath, `Source exceeds the nested srcdoc depth limit in ${fromPath}`);
        }
        collectMarkupReferences(
          attribute.value,
          fromPath,
          manifestPaths,
          requireTargets,
          references,
          budget,
          embeddedDepth + 1,
          false,
        );
      } else if (name === "style") {
        collectCssReferences(
          attribute.value,
          fromPath,
          "style attribute",
          manifestPaths,
          requireTargets,
          references,
        );
      } else if (SRCSET_ATTRIBUTES.has(name)) {
        let candidates;
        try {
          candidates = parseSrcset(attribute.value, { strict: true });
        } catch (error) {
          unsafe(`Source contains invalid ${name} in ${fromPath}`, error);
        }
        for (const candidate of candidates) {
          references.push(referenceTarget(
            candidate.url,
            fromPath,
            name,
            manifestPaths,
            requireTargets,
          ));
        }
      } else if (MULTI_URL_ATTRIBUTES.has(name)) {
        for (const rawValue of attribute.value.split(/[\t\n\f\r ]+/).filter(Boolean)) {
          references.push(referenceTarget(
            rawValue,
            fromPath,
            `${tagName ?? "element"} ${name}`,
            manifestPaths,
            requireTargets,
          ));
        }
      } else if (URL_ATTRIBUTES.has(name) || name.endsWith(":href")) {
        references.push(referenceTarget(
          attribute.value,
          fromPath,
          `${tagName ?? "element"} ${name}`,
          manifestPaths,
          requireTargets,
        ));
      } else if (
        node.namespaceURI === SVG_NAMESPACE
        && SVG_PRESENTATION_IRI_ATTRIBUTES.has(name)
      ) {
        collectCssValueReferences(
          attribute.value,
          fromPath,
          `SVG ${name} presentation attribute`,
          manifestPaths,
          requireTargets,
          references,
        );
      }
    }
    if (tagName === "style") {
      collectCssReferences(
        textContent(node),
        fromPath,
        "style element",
        manifestPaths,
        requireTargets,
        references,
      );
    }
  }, budget, fromPath);
  if (requireAuthoredStructure && !isSvg && (authoredHeadCount !== 1 || authoredBodyCount !== 1)) {
    unsupportedAt(fromPath, `HTML source requires exactly one authored head and body: ${fromPath}`);
  }
  return { nodeIds };
}

export function validateSourceManifest(
  entries: readonly SourceManifestEntry[],
  options: ValidateSourceManifestOptions = {},
): ValidatedSourceManifest {
  const requireTargets = options.requireTargets ?? false;
  const canonicalEntries = entries.map((entry) => ({
    relativePath: canonicalManifestPath(entry.relativePath),
    bytes: entry.bytes,
  }));
  const manifestPaths = new Set(canonicalEntries.map(({ relativePath }) => relativePath));
  if (manifestPaths.size !== canonicalEntries.length) unsafe("Source manifest contains duplicate paths");
  const documents: Record<string, ValidatedSourceDocument> = {};
  const references: ValidatedSourceReference[] = [];
  const budget: ValidationBudget = { parsedNodes: 0 };
  for (const entry of canonicalEntries) {
    const extension = path.posix.extname(entry.relativePath).toLowerCase();
    const source = entry.bytes.toString("utf8");
    if (extension === ".html" || extension === ".htm" || extension === ".svg") {
      documents[entry.relativePath] = collectMarkupReferences(
        source,
        entry.relativePath,
        manifestPaths,
        requireTargets,
        references,
        budget,
      );
    } else if (extension === ".css") {
      collectCssReferences(
        source,
        entry.relativePath,
        "stylesheet",
        manifestPaths,
        requireTargets,
        references,
      );
    }
  }
  return { documents, references };
}

export function validateSourceDocument(
  relativePath: string,
  source: string,
): ValidatedSourceDocument {
  const result = validateSourceManifest(
    [{ relativePath, bytes: Buffer.from(source) }],
    { requireTargets: false },
  );
  const document = result.documents[relativePath];
  if (!document) unsafe(`Source document type is unsupported: ${relativePath}`);
  return document;
}

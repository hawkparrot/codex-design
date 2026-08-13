import { describe, expect, it } from "vitest";
import {
  validateSourceManifest,
  type SourceManifestEntry,
} from "../../src/source-validator.js";

function entry(relativePath: string, source = ""): SourceManifestEntry {
  return { relativePath, bytes: Buffer.from(source) };
}

function escapeHtmlAttribute(value: string): string {
  return value.replaceAll("&", "&amp;").replaceAll('"', "&quot;");
}

function srcdocFrame(document: string): string {
  return `<iframe srcdoc="${escapeHtmlAttribute(document)}"></iframe>`;
}

describe("validateSourceManifest", () => {
  it("parses every HTML, HTM, SVG, and CSS document with one local reference policy", () => {
    const manifest = [
      entry("index.html", `<!doctype html><html><head>
        <link rel="icon" href="">
        <link rel="stylesheet" href="styles/site.css">
        <style>.poster { background: url("data:image/png;base64,AA==") }</style>
      </head><body>
        <main data-cxd-node="hero.title" style="mask-image: url(icons/sprite.svg#mark)">
          <a href="pages/detail.htm#more">Details</a>
          <img src="images/pixel.png" srcset="images/pixel.png 1x, data:image/png;base64,AA== 2x">
          <svg><use href="icons/sprite.svg#mark"></use></svg>
        </main>
      </body></html>`),
      entry("pages/detail.htm", `<!doctype html><html><head></head><body>
        <section data-cxd-node="detail.body" style="background:url('../images/pixel.png')"></section>
      </body></html>`),
      entry("icons/sprite.svg", `<svg xmlns="http://www.w3.org/2000/svg">
        <symbol id="mark"><image href="../images/pixel.png" /></symbol>
        <use href="#mark" />
      </svg>`),
      entry("styles/site.css", `@import "./theme.css" screen;
        .hero { background: u\\72l('../images/pixel.png') }
      `),
      entry("styles/theme.css", `.hero { mask-image: url(../icons/sprite.svg#mark) }`),
      entry("images/pixel.png", "png"),
    ];

    const result = validateSourceManifest(manifest);

    expect(result.documents["index.html"]?.nodeIds).toEqual(["hero.title"]);
    expect(result.documents["pages/detail.htm"]?.nodeIds).toEqual(["detail.body"]);
    expect(result.documents["icons/sprite.svg"]?.nodeIds).toEqual([]);
    expect(result.references.map(({ resolvedPath }) => resolvedPath).filter(Boolean))
      .toEqual(expect.arrayContaining([
        "styles/site.css",
        "pages/detail.htm",
        "images/pixel.png",
        "icons/sprite.svg",
        "styles/theme.css",
      ]));
  });

  it.each([
    ["secondary HTML", entry("pages/detail.htm", '<html><head></head><body><img src="https://evil.example/a.png"></body></html>')],
    ["standalone SVG", entry("icons/sprite.svg", '<svg><image href="//evil.example/a.png" /></svg>')],
    ["stylesheet import", entry("styles/site.css", '@import url("https://evil.example/a.css");')],
    ["stylesheet URL", entry("styles/site.css", '.x{background:url(https://evil.example/a.png)}')],
    ["style element", entry("index.html", '<html><head><style>.x{background:url(https://evil.example/a.png)}</style></head><body></body></html>')],
    ["style attribute", entry("index.html", '<html><head></head><body style="background:url(https://evil.example/a.png)"></body></html>')],
  ])("rejects a remote reference in %s", (_label, unsafe) => {
    const manifest = unsafe.relativePath === "index.html"
      ? [unsafe]
      : [
          entry("index.html", '<html><head></head><body data-cxd-node="hero.title"></body></html>'),
          unsafe,
        ];
    expect(() => validateSourceManifest(manifest)).toThrowError(/unsafe|external|remote/i);
  });

  it("rejects escaped-root targets while resolving missing local paths for runtime checks", () => {
    expect(() => validateSourceManifest([
      entry("index.html", '<html><head></head><body data-cxd-node="hero.title"><img src="../outside.png"></body></html>'),
    ])).toThrowError(/escape|root/i);

    const unresolved = validateSourceManifest([
      entry("index.html", '<html><head></head><body data-cxd-node="hero.title"><img src="missing.png"></body></html>'),
    ]);
    expect(unresolved.references).toContainEqual(expect.objectContaining({ resolvedPath: "missing.png" }));

    expect(() => validateSourceManifest([
      entry("index.html", `<html><head><link rel="icon" href=""></head><body data-cxd-node="hero.title">
        <a href="#local">Local</a><img src="data:image/png;base64,AA==">
      </body></html>`),
    ])).not.toThrow();
  });

  it("recursively parses srcdoc documents with the containing document path as their base", () => {
    const nested = srcdocFrame('<img src="images/pixel.png"><iframe srcdoc="&lt;img src=&quot;icons/mark.svg&quot;&gt;"></iframe>');
    const result = validateSourceManifest([
      entry("pages/index.html", `<html><head></head><body data-cxd-node="hero.title">${nested}</body></html>`),
      entry("pages/images/pixel.png", "png"),
      entry("pages/icons/mark.svg", "<svg></svg>"),
    ]);

    expect(result.references.map(({ resolvedPath }) => resolvedPath).filter(Boolean))
      .toEqual(expect.arrayContaining(["pages/images/pixel.png", "pages/icons/mark.svg"]));
  });

  it("rejects a remote resource in a nested srcdoc document", () => {
    const nestedRemote = srcdocFrame(srcdocFrame('<img src="https://evil.example/nested.png">'));
    expect(() => validateSourceManifest([
      entry("index.html", `<html><head></head><body data-cxd-node="hero.title">${nestedRemote}</body></html>`),
    ])).toThrowError(/unsafe|remote/i);
  });

  it("bounds recursive srcdoc depth", () => {
    let tooDeep = '<img src="local.png">';
    for (let depth = 0; depth < 9; depth += 1) tooDeep = srcdocFrame(tooDeep);
    expect(() => validateSourceManifest([
      entry("index.html", `<html><head></head><body data-cxd-node="hero.title">${tooDeep}</body></html>`),
    ])).toThrowError(/depth|nested/i);
  });

  it("bounds total parsed nodes across a manifest", () => {
    const tooManyNodes = "<i></i>".repeat(20_001);
    expect(() => validateSourceManifest([
      entry("index.html", `<html><head></head><body data-cxd-node="hero.title">${tooManyNodes}</body></html>`),
    ])).toThrowError(/node|limit|large/i);
  });

  it("parses standard ASCII-whitespace URL lists while allowing empty boolean forms", () => {
    const result = validateSourceManifest([
      entry("pages/index.html", `<html><head><link profile="profiles/one profiles/two"></head><body data-cxd-node="hero.title">
        <a ping="audit/one\taudit/two\naudit/three" attributionsrc>go</a>
        <img attributionsrc="attrib/one  attrib/two" src="pixel.png">
        <object archive="archives/one.jar\r\narchives/two.jar"></object>
      </body></html>`),
    ]);

    expect(result.references.map(({ resolvedPath }) => resolvedPath).filter(Boolean))
      .toEqual(expect.arrayContaining([
        "pages/audit/one",
        "pages/audit/two",
        "pages/audit/three",
        "pages/attrib/one",
        "pages/attrib/two",
        "pages/archives/one.jar",
        "pages/archives/two.jar",
        "pages/profiles/one",
        "pages/profiles/two",
      ]));
  });

  it.each(["ping", "attributionsrc", "archive", "profile"])(
    "rejects each remote target in the %s multi-URL grammar",
    (attribute) => {
      expect(() => validateSourceManifest([
        entry("index.html", `<html><head></head><body data-cxd-node="hero.title">
          <a ${attribute}="local/path https://evil.example/remote"></a>
        </body></html>`),
      ])).toThrowError(/unsafe|remote/i);
    },
  );

  it("parses SVG presentation IRI values without rejecting colors, none, or local fragments", () => {
    const result = validateSourceManifest([
      entry("icons/scene.svg", `<svg xmlns="http://www.w3.org/2000/svg">
        <g fill="#fff" stroke="none" filter="url(#soft)" mask="url(masks.svg#cut)"
          clip-path="url(clip.svg#crop)" marker-start="url(markers.svg#start)"
          marker-mid="url(markers.svg#mid)" marker-end="url(markers.svg#end)"
          cursor="url(cursors/pointer.cur), auto"></g>
      </svg>`),
    ]);

    expect(result.references.map(({ resolvedPath }) => resolvedPath).filter(Boolean))
      .toEqual(expect.arrayContaining([
        "icons/masks.svg",
        "icons/clip.svg",
        "icons/markers.svg",
        "icons/cursors/pointer.cur",
      ]));
  });

  it.each([
    "fill",
    "stroke",
    "filter",
    "mask",
    "clip-path",
    "marker-start",
    "marker-mid",
    "marker-end",
    "cursor",
  ])("rejects a remote URL in the SVG %s presentation attribute", (attribute) => {
    expect(() => validateSourceManifest([
      entry("icon.svg", `<svg xmlns="http://www.w3.org/2000/svg"><path ${attribute}="url(https://evil.example/a.svg#x)" /></svg>`),
    ])).toThrowError(/unsafe|remote/i);
  });
});

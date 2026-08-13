import { runInNewContext } from "node:vm";
import { describe, expect, it } from "vitest";
import { renderAnimationTemplate } from "../../src/render-template.js";
import type { DesignCxd } from "../../src/types.js";
import { makeDesign, makeTokenManifest } from "../helpers/factories.js";

interface PreviewResult {
  ok: boolean;
  error?: string;
  revision?: number;
  persisted?: boolean;
}

interface RuntimeOperationHook {
  state: DesignCxd;
  applyOperation(operation: Record<string, unknown>): PreviewResult;
}

class FakeElement {
  textContent: string;
  className = "";
  readonly dataset: Record<string, string> = {};
  readonly styleValues = new Map<string, string>();
  readonly style = {
    setProperty: (property: string, value: string) => {
      this.styleValues.set(property, value);
    },
  };

  constructor(textContent = "") {
    this.textContent = textContent;
  }

  addEventListener(): void {}
}

function loadRuntime(): {
  hook: RuntimeOperationHook;
  nodes: Map<string, FakeElement>;
} {
  const design = makeDesign();
  const html = renderAnimationTemplate(design, makeTokenManifest());
  const stateMatch = html.match(/<script id="cxd-state" type="application\/json">([\s\S]*?)<\/script>/);
  const scriptStart = html.lastIndexOf("<script>") + "<script>".length;
  const scriptEnd = html.lastIndexOf("</script>");
  if (!stateMatch?.[1] || scriptStart < "<script>".length || scriptEnd <= scriptStart) {
    throw new Error("rendered runtime script was not found");
  }

  const nodes = new Map(
    design.nodes.map((node) => [node.id, new FakeElement(node.text ?? "")]),
  );
  const beatName = new FakeElement();
  const beatState = new FakeElement();
  const replay = new FakeElement();
  const pause = new FakeElement();
  const body = new FakeElement();
  const stateElement = new FakeElement(stateMatch[1]);
  const windowObject: Record<string, unknown> = {};
  const document = {
    body,
    getElementById: (id: string) => id === "cxd-state" ? stateElement : null,
    querySelector: (selector: string) => {
      if (selector === ".beat-name") return beatName;
      if (selector === ".beat-state") return beatState;
      if (selector === "[data-action=\"replay\"]") return replay;
      if (selector === "[data-action=\"pause\"]") return pause;
      const target = selector.match(/^\[data-cxd-node="(.+)"\]$/)?.[1];
      return target ? nodes.get(target) ?? null : null;
    },
  };

  runInNewContext(html.slice(scriptStart, scriptEnd), {
    CSS: { escape: (value: string) => value },
    clearTimeout,
    document,
    setTimeout,
    window: windowObject,
  });

  return {
    hook: (windowObject as { CodexDesign: RuntimeOperationHook }).CodexDesign,
    nodes,
  };
}

describe("rendered CodexDesign operation hook", () => {
  it("rejects an unsupported operation without mutating its target", () => {
    const { hook, nodes } = loadRuntime();
    const title = nodes.get("hero.title");
    const originalText = title?.textContent;

    const result = hook.applyOperation({
      op: "replaceEverything",
      target: "hero.title",
      value: "unexpected",
    });

    expect(result).toEqual({ ok: false, error: "unsupported_operation" });
    expect(title?.textContent).toBe(originalText);
  });

  it.each([
    ["color", "color"],
    ["backgroundColor", "background-color"],
    ["fontSize", "font-size"],
  ])("maps the %s style token binding to the %s CSS property", (path, cssProperty) => {
    const { hook, nodes } = loadRuntime();

    const result = hook.applyOperation({
      op: "setStyleToken",
      target: "hero.title",
      path,
      value: "color.accent",
    });

    expect(result).toEqual({ ok: true, revision: 0, persisted: false });
    expect(nodes.get("hero.title")?.styleValues.get(cssProperty)).toBe("var(--color-accent)");
  });

  it("returns a structured preview result and updates both DOM and runtime state for setText", () => {
    const { hook, nodes } = loadRuntime();

    const result = hook.applyOperation({
      op: "setText",
      target: "hero.title",
      value: "Previewed title",
    });

    expect(result).toEqual({ ok: true, revision: 0, persisted: false });
    expect(nodes.get("hero.title")?.textContent).toBe("Previewed title");
    expect(hook.state.nodes.find((node) => node.id === "hero.title")?.text).toBe("Previewed title");
  });
});

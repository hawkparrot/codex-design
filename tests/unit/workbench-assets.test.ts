import { readFile } from "node:fs/promises";
import path from "node:path";
import { describe, expect, it } from "vitest";

const root = path.resolve("workbench");

describe("Workbench static contract", () => {
  it("ships one semantic canvas-first shell with lazy overlay surfaces", async () => {
    const html = await readFile(path.join(root, "index.html"), "utf8");
    for (const id of [
      "activity-trigger",
      "activity-drawer",
      "activity-list",
      "local-revision",
      "direction-trigger",
      "annotate-toggle",
      "inspector-action-tabs",
      "inspector-action-comment",
      "inspector-action-adjust",
      "canvas-frame",
      "left-drawer",
      "right-panel",
      "verification-action",
      "handoff-action",
    ]) {
      expect(html).toContain(`data-testid="${id}"`);
    }
    expect(html).toContain('data-open="false"');
    expect(html).toMatch(/data-testid="activity-drawer"[^>]*\binert\b/);
    expect(html).toMatch(/data-testid="left-drawer"[^>]*\binert\b/);
    expect(html).toContain('sandbox="allow-scripts"');
    expect(html).not.toContain('data-testid="tweaks-toggle"');
    expect(html).not.toMatch(/<script(?![^>]*\bsrc=)/i);
    expect(html).not.toMatch(/<style[\s>]/i);
  });

  it("keeps interaction state data-driven and does not hardcode a selected canvas node", async () => {
    const script = await readFile(path.join(root, "app.js"), "utf8");
    expect(script).toContain('mode: "browse"');
    expect(script).toContain("leftDrawer: null");
    expect(script).not.toContain("leftOpen:");
    expect(script).toContain("rightOpen: false");
    expect(script).toContain("selectedTarget: null");
    expect(script).toContain("history.replaceState");
    expect(script).toContain("cxd:set-mode");
    expect(script).not.toContain("hero.title");
    expect(script).not.toContain("innerHTML =");
  });

  it("orders truthful project activity and existing actions without adding a persistent activity log", async () => {
    const html = await readFile(path.join(root, "index.html"), "utf8");
    const script = await readFile(path.join(root, "app.js"), "utf8");
    expect(html).toMatch(
      /data-project-label[\s\S]*data-testid="local-revision"[\s\S]*data-testid="activity-trigger"[\s\S]*data-testid="direction-trigger"[\s\S]*data-testid="annotate-toggle"[\s\S]*data-testid="verification-action"[\s\S]*data-testid="handoff-action"/,
    );
    expect(html).toContain("Run verification");
    expect(html).toContain("Hand off to Codex");
    expect(html).not.toContain("Approve direction");
    expect(html).not.toContain("Generate to project");
    expect(html).toContain('data-testid="activity-drawer"');
    expect(html).toContain('aria-live="polite"');
    expect(script).toContain("current.collaboration.activity");
    expect(script).toContain("elements.activityDrawer.inert = !activityOpen");
    expect(script).toContain("elements.leftDrawer.inert = !directionsOpen");
    expect(script).not.toMatch(/activity(Log|History)|localStorage|sessionStorage/);
  });

  it("uses restrained editor primitives without unsafe global transitions or decorative gradients", async () => {
    const css = await readFile(path.join(root, "styles.css"), "utf8");
    expect(css).toContain("--shell: #111214");
    expect(css).toContain("--accent: #f05b36");
    expect(css).toContain("prefers-reduced-motion");
    expect(css).not.toContain("transition: all");
    expect(css).not.toMatch(/linear-gradient|radial-gradient|backdrop-filter/i);
  });
});

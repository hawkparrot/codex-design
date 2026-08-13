import { execFile } from "node:child_process";
import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { describe, expect, it } from "vitest";

const execFileAsync = promisify(execFile);
const lintPath = path.resolve(".agents/skills/codex-design/scripts/design_lint.py");

interface LintResult {
  status: "pass" | "warn" | "fail" | "error";
  issue_count: number;
  issues: Array<{ code: string }>;
}

async function lint(surface: "web/app" | "animation-demo", html: string): Promise<LintResult> {
  const root = await mkdtemp(path.join(tmpdir(), "codex-design-lint-"));
  const target = path.join(root, "index.html");
  await writeFile(target, html, "utf8");
  const python = process.env.PYTHON ?? "python3";
  const { stdout } = await execFileAsync(python, [lintPath, "--surface", surface, target]);
  return JSON.parse(stdout) as LintResult;
}

const animatedWebApp = `<!doctype html>
<html><head><link rel="icon" href="data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg'/%3E">
<style>:root{--ink:#111;--paper:#fff}.pulse{animation:pulse 2s infinite}@keyframes pulse{50%{opacity:.5}}
@media(prefers-reduced-motion:reduce){.pulse{animation:none}}</style></head>
<body><main data-cxd-node="app.shell"><h1 data-cxd-node="hero.title">Live field</h1><i class="pulse"></i></main></body></html>`;

describe("Codex Design surface-aware lint", () => {
  it("exists repo-locally and runs with an explicit web/app surface", async () => {
    const result = await lint("web/app", animatedWebApp);
    expect(result.status).toBe("pass");
    expect(result.issue_count).toBe(0);
    expect(result.issues.map(({ code }) => code)).not.toContain("animation_demo_missing_stage_contract");
    expect(result.issues.map(({ code }) => code)).not.toContain("animation_demo_missing_timeline_hooks");
  });

  it("applies animation stage and timeline rules only when the surface says animation-demo", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "codex-design-lint-contract-"));
    const target = path.join(root, "index.html");
    await writeFile(target, animatedWebApp, "utf8");
    const python = process.env.PYTHON ?? "python3";
    let stdout = "";
    try {
      ({ stdout } = await execFileAsync(python, [lintPath, "--surface", "animation-demo", target]));
    } catch (error) {
      stdout = (error as { stdout?: string }).stdout ?? "";
    }
    const result = JSON.parse(stdout) as LintResult;
    expect(result.issues.map(({ code }) => code)).toContain("animation_demo_missing_stage_contract");
    expect(result.issues.map(({ code }) => code)).toContain("animation_demo_missing_timeline_hooks");
  });

  it("does not mistake product-specific cyan charts or masthead rules for AI card tropes", async () => {
    const result = await lint("web/app", `<!doctype html><html><head>
      <link rel="icon" href="data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg'/%3E">
      <style>:root{--cyan:#087f82;--paper:#f7f2e6}.mast{border-top:8px solid #111}
      .chart{background:linear-gradient(90deg,var(--cyan) 60%,transparent 60%)}</style></head>
      <body><header class="mast">Field edition</header><main class="chart">Harbor trace</main></body></html>`);
    expect(result.issues.map(({ code }) => code)).not.toContain("purple_trust_gradient");
    expect(result.issues.map(({ code }) => code)).not.toContain("accent_border_card");
  });

  it("is documented as an internal Codex Design dependency", async () => {
    const [skill, contracts, readme] = await Promise.all([
      readFile(".agents/skills/codex-design/SKILL.md", "utf8"),
      readFile(".agents/skills/codex-design/references/contracts.md", "utf8"),
      readFile("README.md", "utf8"),
    ]);
    for (const document of [skill, contracts, readme]) {
      expect(document).toContain(".agents/skills/codex-design/scripts/design_lint.py");
      expect(document).not.toContain("design-verify-gate/scripts/design_lint.py");
      expect(document).not.toContain("<design-verify-gate-skill>");
      expect(document).not.toContain("/Users/legacy/.codex/skills/design-verify-gate");
    }
  });
});

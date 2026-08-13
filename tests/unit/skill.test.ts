import { readFile } from "node:fs/promises";
import { describe, expect, it } from "vitest";

const skillPath = ".agents/skills/codex-design/SKILL.md";
const metadataPath = ".agents/skills/codex-design/agents/openai.yaml";
const contractsPath = ".agents/skills/codex-design/references/contracts.md";
const visualQualityPath = ".agents/skills/codex-design/references/visual-quality.md";
const acceptedConstraintsPath = ".agents/skills/codex-design/references/accepted-result-constraints.md";

describe("codex-design repo skill", () => {
  it("has focused frontmatter and the five deterministic commands", async () => {
    const skill = await readFile(skillPath, "utf8");
    expect(skill).toMatch(/^---\nname: codex-design\ndescription: .+\n---/);
    expect(skill).toContain("codex-design init");
    expect(skill).toContain("codex-design render");
    expect(skill).toContain("codex-design patch");
    expect(skill).toContain("codex-design verify");
    expect(skill).toContain("codex-design design-gate");
  });

  it("forbids delivery before browser verification passes", async () => {
    const skill = await readFile(skillPath, "utf8");
    expect(skill).toContain("Do not hand off while verification is `not-run`, `fixable`, or `reject`");
    expect(skill).toContain("references/contracts.md");
  });

  it("has trigger-focused metadata and a discoverable default prompt", async () => {
    const [skill, metadata] = await Promise.all([
      readFile(skillPath, "utf8"),
      readFile(metadataPath, "utf8"),
    ]);
    expect(skill).toMatch(/\ndescription: Use when /);
    expect(metadata).toContain('default_prompt: "Use $codex-design ');
    expect(metadata).toContain("allow_implicit_invocation: true");
  });

  it("uses the repository command path for every deterministic command", async () => {
    const skill = await readFile(skillPath, "utf8");
    for (const command of ["init", "render", "patch", "verify", "design-gate"]) {
      expect(skill).toContain(`npm run codex-design -- ${command}`);
    }
  });

  it("routes web/app work through the local Workbench and keeps target apply in Codex", async () => {
    const [skill, contracts] = await Promise.all([
      readFile(skillPath, "utf8"),
      readFile(".agents/skills/codex-design/references/contracts.md", "utf8"),
    ]);
    expect(skill).toContain("npm run codex-design -- init-web");
    expect(skill).toContain("npm run codex-design -- workbench");
    expect(skill).toContain("one **Annotate** entry");
    expect(skill).toContain("**Comment** and **Adjust**");
    expect(skill).toContain("real local canvas previews");
    expect(skill).not.toContain("Use **Tweaks** Simple");
    expect(skill).toContain("Hand off to Codex");
    expect(skill).toContain("does not write the target project");
    expect(skill).toContain("`<source-dir>/.codex-design/<slug>`");
    expect(skill).toContain("`verification/design-gate.json`");
    expect(skill).toContain("repair decisions, not CLI commands");
    expect(contracts).toMatch(/Do not create a\s+second contract file inside the publication/);
    expect(contracts).toContain("Ready for export means");
    expect(contracts).toContain('"regions": ["hero.title", "report.sheet"]');
    expect(contracts).toContain('"artifact": "canvas.html"');
    expect(contracts).toContain(".agents/skills/codex-design/scripts/design_lint.py --surface web/app workbench");
    expect(contracts).not.toContain("<design-verify-gate-skill>");
    expect(contracts).not.toContain("/Users/legacy/.codex/skills/design-verify-gate");
    expect(contracts).toContain("web/app Workbench evidence");
    expect(contracts).toContain("Overflow and clipping are visual assertions");
  });

  it("owns the complete draft-first reaction, verification, and handoff loop", async () => {
    const [skill, contracts, metadata, readme, agents] = await Promise.all([
      readFile(skillPath, "utf8"),
      readFile(contractsPath, "utf8"),
      readFile(metadataPath, "utf8"),
      readFile("README.md", "utf8"),
      readFile("AGENTS.md", "utf8"),
    ]);

    for (const required of [
      "one direction",
      "preview-check",
      "pause",
      "add-direction",
      "Run verification",
      "Hand off to Codex",
    ]) {
      expect(skill).toContain(required);
    }
    expect(skill).not.toMatch(/approve the brief|generate three directions by default/i);
    expect(skill).toMatch(/status.+start.+resumed turn/is);
    expect(skill).toMatch(/surface.+audience.+content.+reference\s+role.+target/is);
    expect(skill).toMatch(/material.+different product/is);
    expect(skill).toMatch(/bounded watch.+current Codex\s+task/is);
    expect(skill).toMatch(/conversation\s+feedback.+pending comments.+workspace-op/is);
    expect(skill).toMatch(/comparison\s+dimension.+on\s+demand/is);
    expect(skill).toMatch(/verification intent.+report.+lint.+manual.+gate/is);
    expect(skill).toMatch(/generate request.+target drift.+Codex\s+conversation/is);
    expect(skill).toContain("**Comment** and **Adjust**");
    expect(skill).toMatch(/Adjust.+Simple.+Pro.+Code/is);
    expect(skill).toMatch(/same.+skill.+verification/is);
    expect(skill).not.toMatch(/approval of a written brief|standalone acceptance skill/i);

    expect(contracts).toContain("Draft-first web/app workflow contract");
    expect(contracts).toContain("Run verification");
    expect(contracts).toContain("Hand off to Codex");
    expect(metadata).toContain("draft-first");
    expect(readme).toContain("preview-check");
    expect(readme).toContain("Hand off to Codex");
    expect(agents).toContain("Run verification");
    expect(agents).toContain("Hand off to Codex");
  });

  it("turns visual quality into a positive composition contract instead of a style template", async () => {
    const [skill, contracts, visualQuality, metadata, readme, agents] = await Promise.all([
      readFile(skillPath, "utf8"),
      readFile(contractsPath, "utf8"),
      readFile(visualQualityPath, "utf8"),
      readFile(metadataPath, "utf8"),
      readFile("README.md", "utf8"),
      readFile("AGENTS.md", "utf8"),
    ]);

    expect(skill).toContain("direction-contract.json");
    expect(skill).toContain("data-cxd-zone");
    expect(skill).toContain("references/visual-quality.md");
    expect(skill).toMatch(/vague or fictional.+credible user decision/is);
    expect(skill).toMatch(/complete interactive HTML.+concept image/is);
    expect(skill).toMatch(/macro frame.+thumbnail/is);

    for (const field of [
      "primaryNodeId",
      "primarySubject",
      "compositionArchetype",
      "firstViewportGoal",
      "zoneBudget",
      "density",
      "materialLanguage",
      "assetStrategy",
      "mobilePreservation",
      "priorityOrder",
      "mustRemove",
    ]) {
      expect(visualQuality).toContain(`"${field}"`);
    }
    expect(visualQuality).toMatch(/one material language/is);
    expect(visualQuality).toMatch(/recognizable subject.+real local asset|real local asset.+recognizable subject/is);
    expect(visualQuality).toMatch(/map-first.+curve-first.+event sequence/is);
    expect(visualQuality).toMatch(/macro frame.+focal.+density.+material.+typography.+micro/is);

    expect(contracts).toContain("Positive composition contract");
    expect(contracts).toContain("direction-contract.json");
    expect(contracts).toContain("primary-subject-not-dominant");
    expect(contracts).toContain("zone-budget-exceeded");
    expect(readme).toContain("direction-contract.json");
    expect(agents).toContain("direction-contract.json");
    expect(metadata).toContain("one dominant visual");
  });

  it("requires an accepted-result constraint receipt before related agent handoff", async () => {
    const [agents, skill, templates] = await Promise.all([
      readFile("AGENTS.md", "utf8"),
      readFile(skillPath, "utf8"),
      readFile(acceptedConstraintsPath, "utf8"),
    ]);

    expect(agents).toContain(".agents/constraints/ACTIVE.md");
    expect(agents).toContain("Accepted baseline");
    expect(agents).toContain("constraint_ack");
    expect(skill).toContain("accepted-result-constraints.md");
    expect(skill).toContain("constraint_conflict");
    expect(skill).toContain("preservation evidence");
    expect(skill).toContain("<project-root>/.agents/constraints/accepted-results/<baseline-id>.md");
    expect(skill).toContain("<project-root>/.agents/constraints/ACTIVE.md");
    expect(skill).toContain("copy the complete baseline record");
    expect(templates).toContain("accepted_result:");
    expect(templates).toContain("accepted_baseline:");
    expect(templates).toMatch(/accepted_baseline:[\s\S]*applies_to:[\s\S]*accepted_result:[\s\S]*must_preserve:[\s\S]*open_for_change:[\s\S]*forbidden_without_user_supersession:[\s\S]*accepted_at:[\s\S]*accepted_by: user[\s\S]*supersedes:/);
    expect(templates).toContain("allowed_delta:");
    expect(templates).toContain("supersession_authorized:");
    expect(templates).toContain("Baseline records are immutable");
  });
});

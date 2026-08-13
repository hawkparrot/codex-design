import { spawn } from "node:child_process";
import { cp, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { createVerificationIntent } from "../../src/collaboration.js";
import { assertDesignGateReady } from "../../src/design-gate.js";
import { validateDesign, validateDesignGate, validateVerificationReport } from "../../src/schema.js";
import {
  DESIGN_GATE_SCREENSHOTS,
  WEB_DESIGN_GATE_REGIONS,
  WEB_DESIGN_GATE_SCREENSHOTS,
  WEB_DESIGN_GATE_STATES_OR_BEATS,
  type DesignGateVerdictInput,
} from "../../src/types.js";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const fixture = path.join(repoRoot, "tests/fixtures/animation-demo-source");
const webFixture = path.join(repoRoot, "examples/web-app/directions/signal-chamber");

const COLLABORATION_STATES = [
  "activity-open",
  "feedback-pending",
  "feedback-processing",
  "feedback-needs-input",
  "verification-waiting",
  "verification-running",
  "verification-pass",
  "verification-fail",
  "handoff-ready",
] as const;

async function runCli(args: string[], source = false): Promise<{
  code: number;
  stdout: string;
  stderr: string;
}> {
  return new Promise((resolve, reject) => {
    const entrypoint = source
      ? [
          path.join(repoRoot, "node_modules/tsx/dist/cli.mjs"),
          path.join(repoRoot, "src/cli.ts"),
        ]
      : [path.join(repoRoot, "dist/cli.js")];
    const child = spawn(process.execPath, [...entrypoint, ...args], {
      cwd: repoRoot,
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => {
      stdout += String(chunk);
    });
    child.stderr.on("data", (chunk) => {
      stderr += String(chunk);
    });
    child.on("error", reject);
    child.on("close", (code) => resolve({
      code: code ?? -1,
      stdout: stdout.trim(),
      stderr: stderr.trim(),
    }));
  });
}

describe("Codex Design vertical slice", () => {
  it("verifies through the source CLI without leaking transpiler helpers", async () => {
    const sourceDir = await mkdtemp(path.join(os.tmpdir(), "codex-design-source-cli-"));
    await cp(fixture, sourceDir, { recursive: true });
    const projectDir = path.join(sourceDir, ".codex-design", "demo");

    try {
      expect(await runCli([
        "init",
        sourceDir,
        "--project",
        "demo",
        "--surface",
        "animation-demo",
        "--request",
        "Source CLI browser serialization regression",
      ])).toMatchObject({ code: 0, stderr: "" });
      expect(await runCli(["render", projectDir])).toMatchObject({ code: 0, stderr: "" });

      expect(await runCli(["verify", projectDir], true)).toMatchObject({
        code: 0,
        stderr: "",
      });
    } finally {
      await rm(sourceDir, { recursive: true, force: true });
    }
  }, 30_000);

  it("initializes, renders, verifies, and gates a web/app Workbench through the built CLI", async () => {
    const sourceDir = await mkdtemp(path.join(os.tmpdir(), "codex-design-web-cli-"));
    await cp(webFixture, sourceDir, { recursive: true });
    const projectDir = path.join(sourceDir, ".codex-design", "web-demo");
    const targetPath = path.join(sourceDir, "index.html");
    const targetBefore = await readFile(targetPath);

    try {
      expect(await runCli([
        "init-web",
        sourceDir,
        "--project",
        "web-demo",
        "--request",
        "Keep Codex conversation primary while verifying the local design Workbench",
        "--direction",
        `signal:Signal-Chamber:${sourceDir}`,
      ])).toMatchObject({ code: 0, stderr: "" });
      expect(await runCli(["render", projectDir])).toMatchObject({ code: 0, stderr: "" });
      const missingIntent = await runCli(["verify", projectDir]);
      expect(missingIntent.code).toBe(2);
      expect(missingIntent.stderr).toContain("verification_failed");
      await createVerificationIntent(projectDir, { baseRevision: 0 });
      expect(await runCli(["verify", projectDir])).toMatchObject({ code: 0, stderr: "" });

      const report = validateVerificationReport(JSON.parse(
        await readFile(path.join(projectDir, "verification/report.json"), "utf8"),
      ));
      expect(report).toMatchObject({
        surface: "web/app",
        status: "pass",
        blocking: [],
        evidence: {
          statesOrBeats: [...WEB_DESIGN_GATE_STATES_OR_BEATS],
          regions: [...WEB_DESIGN_GATE_REGIONS],
          screenshots: [...WEB_DESIGN_GATE_SCREENSHOTS],
          console: "clean",
          lint: "clean",
        },
      });
      expect(report.evidence.statesOrBeats.slice(-COLLABORATION_STATES.length))
        .toEqual(COLLABORATION_STATES);
      expect(report.evidence.screenshots).toContain(
        "verification/screenshots/mobile-activity-open.png",
      );
      expect(report.evidence.screenshots).toContain(
        "verification/screenshots/desktop-handoff-ready.png",
      );

      const verdictFile = path.join(sourceDir, "web-verdict.json");
      const verdict: DesignGateVerdictInput = {
        status: "pass",
        blocking: [],
        warnings: report.warnings,
        evidence: {
          artifact: "canvas.html",
          viewports: ["1440x900", "390x844"],
          states_or_beats: [...WEB_DESIGN_GATE_STATES_OR_BEATS],
          regions: [...WEB_DESIGN_GATE_REGIONS],
          screenshots: [...WEB_DESIGN_GATE_SCREENSHOTS],
          console: "clean",
          lint: "clean",
          reference_role: report.evidence.referenceRole,
        },
        next_action: "export",
      };
      await writeFile(verdictFile, JSON.stringify(verdict));
      expect(await runCli(["design-gate", projectDir, "--verdict", verdictFile]))
        .toMatchObject({ code: 0, stderr: "" });
      await expect(assertDesignGateReady(projectDir)).resolves.toBeDefined();
      expect(await readFile(targetPath)).toEqual(targetBefore);
    } finally {
      await rm(sourceDir, { recursive: true, force: true });
    }
  }, 60_000);

  it("initializes, renders, retries patches, and verifies through the built CLI", async () => {
    const sourceDir = await mkdtemp(path.join(os.tmpdir(), "codex-design-vertical-"));
    await cp(fixture, sourceDir, { recursive: true });
    const projectDir = path.join(sourceDir, ".codex-design", "demo");
    const operationFile = path.join(sourceDir, "title-operation.json");

    try {
      const initialized = await runCli([
        "init",
        sourceDir,
        "--project",
        "demo",
        "--surface",
        "animation-demo",
        "--request",
        "Learning evidence, folded into one report",
      ]);
      expect(initialized).toMatchObject({ code: 0, stderr: "" });
      expect(await runCli(["render", projectDir])).toMatchObject({ code: 0, stderr: "" });
      const beforePatchDesign = validateDesign(JSON.parse(
        await readFile(path.join(projectDir, "design.cxd.json"), "utf8"),
      ));

      await writeFile(operationFile, JSON.stringify({
        id: "op_title_001",
        op: "setText",
        target: "hero.title",
        value: "See the learning signal before the lesson ends",
        expectedChange: "Only the hero title changes",
        verification: {
          regions: ["hero.title", "report.sheet"],
          viewports: ["desktop", "mobile"],
        },
        baseRevision: 0,
      }, null, 2));

      const firstPatch = await runCli(["patch", projectDir, "--operation", operationFile]);
      expect(firstPatch).toMatchObject({ code: 0, stderr: "" });
      const firstPatchResult = JSON.parse(firstPatch.stdout) as {
        applied: boolean;
        idempotent: boolean;
        revision: number;
        diffPath: string;
        artifactHash: string;
      };
      expect(firstPatchResult).toMatchObject({
        applied: true,
        idempotent: false,
        revision: 1,
      });

      const immediateRetry = await runCli(["patch", projectDir, "--operation", operationFile]);
      expect(immediateRetry).toMatchObject({ code: 0, stderr: "" });
      const immediateRetryResult = JSON.parse(immediateRetry.stdout) as typeof firstPatchResult;
      expect(immediateRetryResult).toMatchObject({
        applied: false,
        idempotent: true,
        revision: 1,
        diffPath: firstPatchResult.diffPath,
        artifactHash: firstPatchResult.artifactHash,
      });

      const laterOperationFile = path.join(sourceDir, "later-operation.json");
      await writeFile(laterOperationFile, JSON.stringify({
        id: "op_title_002",
        op: "setText",
        target: "hero.title",
        value: "See the signal while the lesson is still moving",
        expectedChange: "Only the hero title changes again",
        verification: {
          regions: ["hero.title", "report.sheet"],
          viewports: ["desktop", "mobile"],
        },
        baseRevision: 1,
      }, null, 2));
      const laterPatch = await runCli(["patch", projectDir, "--operation", laterOperationFile]);
      expect(laterPatch).toMatchObject({ code: 0, stderr: "" });
      expect(JSON.parse(laterPatch.stdout)).toMatchObject({
        applied: true,
        idempotent: false,
        revision: 2,
      });

      const historicalRetry = await runCli(["patch", projectDir, "--operation", operationFile]);
      expect(historicalRetry).toMatchObject({ code: 0, stderr: "" });
      expect(JSON.parse(historicalRetry.stdout)).toMatchObject({
        applied: false,
        idempotent: true,
        revision: 1,
        diffPath: firstPatchResult.diffPath,
        artifactHash: firstPatchResult.artifactHash,
      });

      const verification = await runCli(["verify", projectDir]);
      expect(verification).toMatchObject({ code: 0, stderr: "" });

      const design = validateDesign(JSON.parse(
        await readFile(path.join(projectDir, "design.cxd.json"), "utf8"),
      ));
      const report = validateVerificationReport(JSON.parse(
        await readFile(path.join(projectDir, "verification/report.json"), "utf8"),
      ));
      expect(design.meta.revision).toBe(2);
      expect(design.nodes.find((node) => node.id === "hero.title")?.text)
        .toBe("See the signal while the lesson is still moving");
      expect(design.nodes.find((node) => node.id === "report.sheet"))
        .toEqual(beforePatchDesign.nodes.find((node) => node.id === "report.sheet"));
      expect(report).toMatchObject({
        projectRevision: 2,
        status: "pass",
        blocking: [],
        warnings: [],
        evidence: {
          console: "clean",
          screenshots: [...DESIGN_GATE_SCREENSHOTS],
        },
      });
      for (const relative of DESIGN_GATE_SCREENSHOTS) {
        const bytes = await readFile(path.join(projectDir, ...relative.split("/")));
        expect(bytes.length, `${relative} must not be empty`).toBeGreaterThan(8);
        expect(
          [...bytes.subarray(0, 8)],
          `${relative} must have a PNG signature`,
        ).toEqual([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
      }

      const verdictFile = path.join(sourceDir, "verdict.json");
      const verdict: DesignGateVerdictInput = {
        status: "pass",
        blocking: [],
        warnings: report.warnings,
        evidence: {
          artifact: report.evidence.artifact as "canvas.html",
          viewports: report.evidence.viewports as DesignGateVerdictInput["evidence"]["viewports"],
          states_or_beats: report.evidence.statesOrBeats as DesignGateVerdictInput["evidence"]["states_or_beats"],
          regions: report.evidence.regions as DesignGateVerdictInput["evidence"]["regions"],
          screenshots: report.evidence.screenshots as DesignGateVerdictInput["evidence"]["screenshots"],
          console: report.evidence.console as "clean",
          lint: report.evidence.lint as "clean",
          reference_role: report.evidence.referenceRole,
        },
        next_action: "export",
      };
      await writeFile(verdictFile, JSON.stringify(verdict, null, 2));

      const gateRun = await runCli(["design-gate", projectDir, "--verdict", verdictFile]);
      expect(gateRun).toMatchObject({ code: 0, stderr: "" });

      const gate = validateDesignGate(JSON.parse(
        await readFile(path.join(projectDir, "verification/design-gate.json"), "utf8"),
      ));
      expect(gate.project_revision).toBe(report.projectRevision);
      expect(gate.artifact_hash).toBe(report.artifactHash);
      expect(gate.report_hash).toMatch(/^[a-f0-9]{64}$/);
      expect(gate.evidence_digest).toMatch(/^[a-f0-9]{64}$/);
      expect(gate.status).toBe("pass");
      expect(gate.next_action).toBe("export");

      await expect(assertDesignGateReady(projectDir)).resolves.toBeDefined();
    } finally {
      await rm(sourceDir, { recursive: true, force: true });
    }
  }, 60_000);
});

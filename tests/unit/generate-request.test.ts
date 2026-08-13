import { cp, mkdtemp, readFile, readdir, realpath, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createVerificationIntent } from "../../src/collaboration.js";
import { publishDesignGate } from "../../src/design-gate.js";
import { readJson, sha256, writeJsonAtomic } from "../../src/fs.js";
import { assertProjectReady, commitProjectTree } from "../../src/project.js";
import { renderProject } from "../../src/renderer.js";
import { validateDesign } from "../../src/schema.js";
import { applyWorkspaceOperation } from "../../src/workspace-operations.js";
import { validateGenerateRequest } from "../../src/workspace-schema.js";
import { createGenerateRequest, getGenerateReadiness, initializeWebWorkspace } from "../../src/workspace.js";
import {
  DESIGN_GATE_VIEWPORTS,
  WEB_DESIGN_GATE_REGIONS,
  WEB_DESIGN_GATE_SCREENSHOTS,
  WEB_DESIGN_GATE_STATES_OR_BEATS,
  type DesignGateVerdictInput,
} from "../../src/types.js";
import { makeWebReport } from "../helpers/factories.js";

const fixture = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../fixtures/web-app-source",
);

let sourceDir: string;
let projectDir: string;
let targetPath: string;

async function publishPassingGate(revision = 0): Promise<void> {
  await createVerificationIntent(projectDir, { baseRevision: revision });
  const paths = await assertProjectReady(projectDir);
  for (const screenshot of WEB_DESIGN_GATE_SCREENSHOTS) {
    await writeFile(path.join(paths.root, ...screenshot.split("/")), `evidence:${screenshot}`);
  }
  const design = validateDesign(await readJson(paths.design));
  if (design.surface !== "web/app") throw new Error("Expected web project");
  const selected = design.workspace.directions.find(({ id }) => id === design.workspace.selectedDirectionId);
  if (!selected) throw new Error("Selected direction missing");
  const artifactHash = sha256(await readFile(path.join(paths.root, ...selected.artifactPath.split("/"))));
  await writeJsonAtomic(paths.report, makeWebReport({ projectRevision: revision, artifactHash }));
  design.verification = { status: "pass", report: "verification/report.json" };
  await writeJsonAtomic(paths.design, design);
  await commitProjectTree(projectDir);
  const verdict: DesignGateVerdictInput = {
    status: "pass",
    blocking: [],
    warnings: [],
    evidence: {
      artifact: "canvas.html",
      viewports: [...DESIGN_GATE_VIEWPORTS],
      states_or_beats: [...WEB_DESIGN_GATE_STATES_OR_BEATS],
      regions: [...WEB_DESIGN_GATE_REGIONS],
      screenshots: [...WEB_DESIGN_GATE_SCREENSHOTS],
      console: "clean",
      lint: "clean",
      reference_role: "none",
    },
    next_action: "export",
  };
  await publishDesignGate(projectDir, verdict);
}

async function handoffEntries(): Promise<string[]> {
  return readdir((await assertProjectReady(projectDir)).handoff);
}

beforeEach(async () => {
  sourceDir = await mkdtemp(path.join(os.tmpdir(), "codex-design-generate-"));
  await cp(fixture, sourceDir, { recursive: true });
  targetPath = await realpath(path.join(sourceDir, "index.html"));
  const paths = await initializeWebWorkspace({
    sourceDir,
    project: `generate-${Date.now()}-${Math.random().toString(16).slice(2)}`,
    request: "Verify the selected direction, then hand the exact state back to Codex",
    directions: [{ id: "direction-a", name: "Signal Chamber", sourceDir }],
    now: () => new Date("2026-07-16T00:00:00.000Z"),
  });
  projectDir = paths.root;
  await renderProject(projectDir);
});

afterEach(async () => {
  await rm(sourceDir, { recursive: true, force: true });
});

describe("current approval-free handoff gate", () => {
  it("reports exact selected, feedback, intent, gate, drift, and request readiness", async () => {
    const paths = await assertProjectReady(projectDir);
    await expect(readJson(paths.targetBaseline)).resolves.toMatchObject({
      schema: "codex-design.target-baseline",
      targetPath,
      baselineHash: sha256(await readFile(targetPath)),
    });
    await expect(getGenerateReadiness(projectDir)).resolves.toMatchObject({
      selected: true,
      feedbackReady: true,
      intentReady: false,
      gateReady: false,
      drifted: false,
      canGenerate: false,
      reason: "intent-not-ready",
    });
    await expect(createGenerateRequest(projectDir, { targetPath, baseRevision: 0 }))
      .rejects.toEqual(expect.objectContaining({ code: "verification_failed" }));
    expect(await handoffEntries()).toEqual([]);
  });

  it("blocks actionable feedback but allows resolved feedback", async () => {
    await applyWorkspaceOperation(projectDir, {
      id: "add-feedback",
      op: "addComment",
      target: "comment-title",
      value: {
        directionId: "direction-a",
        target: {
          nodeId: "hero.title",
          bbox: { x: 0.1, y: 0.1, width: 0.5, height: 0.2 },
          viewport: "desktop",
        },
        text: "Strengthen the title hierarchy",
        proposedAdjustments: [],
      },
      expectedChange: "Record actionable feedback",
      verification: { regions: ["hero.title"], viewports: ["desktop"] },
      baseRevision: 0,
    }, { actor: "user" });
    await expect(getGenerateReadiness(projectDir)).resolves.toMatchObject({
      feedbackReady: false,
      canGenerate: false,
      reason: "feedback-not-ready",
    });

    await applyWorkspaceOperation(projectDir, {
      id: "resolve-feedback",
      op: "resolveComment",
      target: "comment-title",
      value: { resolution: "Applied the requested hierarchy" },
      expectedChange: "Resolve the feedback",
      verification: { regions: ["hero.title"], viewports: ["desktop"] },
      baseRevision: 1,
    }, { actor: "user" });
    await publishPassingGate(2);
    await expect(getGenerateReadiness(projectDir)).resolves.toMatchObject({
      selected: true,
      feedbackReady: true,
      intentReady: true,
      gateReady: true,
      drifted: false,
      canGenerate: true,
      reason: "ready",
    });
  });

  it("rejects target drift after the exact current intent, report, and gate", async () => {
    await publishPassingGate();
    await writeFile(targetPath, "<!doctype html><title>target drift</title>");

    await expect(getGenerateReadiness(projectDir)).resolves.toMatchObject({
      selected: true,
      feedbackReady: true,
      intentReady: true,
      gateReady: true,
      drifted: true,
      canGenerate: false,
      reason: "target-drift",
    });
    await expect(createGenerateRequest(projectDir, { targetPath, baseRevision: 0 }))
      .rejects.toEqual(expect.objectContaining({ code: "target_drift" }));
    expect(await handoffEntries()).toEqual([]);
  });

  it("publishes one exact request without approval state, a synthetic snapshot, or a revision increment", async () => {
    await publishPassingGate();
    const targetBefore = await readFile(targetPath);
    const designBefore = validateDesign(await readJson((await assertProjectReady(projectDir)).design));
    if (designBefore.surface !== "web/app") throw new Error("Expected web project");
    expect(designBefore.workspace.snapshots).toEqual([]);

    const first = await createGenerateRequest(projectDir, {
      targetPath,
      baseRevision: 0,
      now: () => new Date("2026-07-16T01:02:03.000Z"),
    });
    expect(first).toMatchObject({
      idempotent: false,
      revision: 0,
      requestPath: "handoff/generate-request-r0000.json",
    });
    expect(await readFile(targetPath)).toEqual(targetBefore);

    const paths = await assertProjectReady(projectDir);
    const request = validateGenerateRequest(await readJson(path.join(paths.root, first.requestPath)));
    expect(request.target).toEqual({
      path: targetPath,
      baselineHash: sha256(targetBefore),
      currentHash: sha256(targetBefore),
    });
    expect(request.direction).toEqual({
      id: "direction-a",
      sourcePath: designBefore.workspace.directions[0]!.sourcePath,
      sourceHash: designBefore.workspace.directions[0]!.sourceHash,
      artifactPath: designBefore.workspace.directions[0]!.artifactPath,
      artifactHash: designBefore.workspace.directions[0]!.artifactHash,
    });
    expect(request).not.toHaveProperty("direction.status");
    expect(request).not.toHaveProperty("snapshot");
    expect(request.design).toEqual({ path: "design.cxd.json", hash: sha256(await readFile(paths.design)) });
    expect(request.operations).toEqual([]);
    const current = validateDesign(await readJson(paths.design));
    expect(current.meta.revision).toBe(0);
    expect(current.workspace).not.toHaveProperty("approvedDirectionId");
    expect(current.workspace?.generation).toEqual({
      status: "requested",
      requestPath: first.requestPath,
    });

    await expect(getGenerateReadiness(projectDir)).resolves.toMatchObject({
      canGenerate: false,
      reason: "requested",
      requestPath: first.requestPath,
    });
    const second = await createGenerateRequest(projectDir, { targetPath, baseRevision: 0 });
    expect(second).toEqual({ ...first, idempotent: true });
    expect(await handoffEntries()).toEqual(["generate-request-r0000.json"]);
  });

  it("invalidates the exact request and verification evidence on a later workspace revision", async () => {
    await publishPassingGate();
    await createGenerateRequest(projectDir, { targetPath, baseRevision: 0 });
    const targetBefore = await readFile(targetPath);

    const result = await applyWorkspaceOperation(projectDir, {
      id: "snapshot-after-request",
      op: "createSnapshot",
      target: "direction-a",
      label: "Continue design after handoff request",
      expectedChange: "Create a new revision and require fresh evidence",
      verification: { regions: ["full-stage"], viewports: ["desktop", "mobile"] },
      baseRevision: 0,
    }, { actor: "system" });

    expect(result.revision).toBe(1);
    const paths = await assertProjectReady(projectDir);
    const design = validateDesign(await readJson(paths.design));
    expect(design.workspace?.generation).toEqual({ status: "idle" });
    expect(await handoffEntries()).toEqual([]);
    expect(await readdir(paths.verification)).not.toContain("intent-r0000.json");
    expect(await readFile(targetPath)).toEqual(targetBefore);
  });
});

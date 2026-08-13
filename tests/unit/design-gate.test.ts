import {
  cp,
  lstat,
  mkdtemp,
  readFile,
  readdir,
  realpath,
  rm,
  writeFile,
} from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import { sha256, writeJsonAtomic } from "../../src/fs.js";
import {
  applyOperation,
} from "../../src/operations.js";
import {
  assertProjectReady,
  commitProjectTree,
  getProjectPaths,
  initializeProject,
  resolveProjectPublication,
  type ProjectPaths,
} from "../../src/project.js";
import { validateDesign, validateDesignGate, validateVerificationReport } from "../../src/schema.js";
import {
  DESIGN_GATE_REGIONS,
  DESIGN_GATE_SCREENSHOTS,
  DESIGN_GATE_STATES_OR_BEATS,
  DESIGN_GATE_VIEWPORTS,
  type DesignGateEvidence,
  type DesignGateVerdictInput,
  type VerificationReport,
} from "../../src/types.js";
import { makeOperation, makeReport } from "../helpers/factories.js";

const fixture = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../fixtures/animation-demo-source",
);

const projects: Array<{ sourceDir: string; projectDir: string }> = [];

async function initializeDemoProject(): Promise<{
  sourceDir: string;
  projectDir: string;
  paths: ProjectPaths;
}> {
  const sourceDir = await mkdtemp(
    path.join(os.tmpdir(), "codex-design-gate-source-"),
  );
  await cp(fixture, sourceDir, { recursive: true });
  const paths = await initializeProject({
    sourceDir,
    project: "demo",
    request: "四段式动画 demo，主体是一张持续展开的学习报告",
    surface: "animation-demo",
    now: () => new Date("2026-07-15T00:00:00.000Z"),
  });
  const project = { sourceDir, projectDir: paths.root, paths };
  projects.push({ sourceDir, projectDir: paths.root });
  return project;
}

async function writeArtifactAndEvidence(paths: ProjectPaths): Promise<{
  html: string;
  screenshotContents: Map<string, string>;
}> {
  const html = "<!doctype html><html><head><title>demo</title></head><body>demo</body></html>";
  await writeFile(paths.canvas, html, "utf8");
  const screenshotContents = new Map<string, string>();
  for (const screenshot of DESIGN_GATE_SCREENSHOTS) {
    const content = `screenshot:${screenshot}`;
    screenshotContents.set(screenshot, content);
    await writeFile(path.join(paths.root, ...screenshot.split("/")), content, "utf8");
  }
  return { html, screenshotContents };
}

function makeVerdictInput(report: VerificationReport): DesignGateVerdictInput {
  return {
    status: "pass",
    blocking: [],
    warnings: report.warnings,
    evidence: {
      artifact: "canvas.html",
      viewports: [...DESIGN_GATE_VIEWPORTS] as DesignGateEvidence["viewports"],
      states_or_beats: [...DESIGN_GATE_STATES_OR_BEATS] as DesignGateEvidence["states_or_beats"],
      regions: [...DESIGN_GATE_REGIONS] as DesignGateEvidence["regions"],
      screenshots: [...DESIGN_GATE_SCREENSHOTS] as DesignGateEvidence["screenshots"],
      console: report.evidence.console === "clean" ? "clean" : "clean",
      lint: report.evidence.lint === "clean" ? "clean" : "clean",
      reference_role: report.evidence.referenceRole,
    },
    next_action: "export",
  };
}

async function preparePassingProject(): Promise<{
  sourceDir: string;
  projectDir: string;
  paths: ProjectPaths;
  report: VerificationReport;
  verdict: DesignGateVerdictInput;
}> {
  const { sourceDir, projectDir, paths } = await initializeDemoProject();
  const { html } = await writeArtifactAndEvidence(paths);
  const artifactHash = sha256(html);
  const report = makeReport({ projectRevision: 0, artifactHash, status: "pass" });
  await writeJsonAtomic(paths.report, report);
  await commitProjectTree(projectDir);
  const verdict = makeVerdictInput(report);
  return { sourceDir, projectDir, paths, report, verdict };
}

async function regularTreeHash(root: string, relative = ""): Promise<string> {
  const directory = relative ? path.join(root, relative) : root;
  const entries: Array<{ path: string; type: string; hash?: string }> = [];
  for (const name of (await readdir(directory)).sort()) {
    const childRelative = relative ? path.join(relative, name) : name;
    const child = path.join(root, childRelative);
    const stats = await lstat(child);
    if (stats.isDirectory()) {
      entries.push({ path: childRelative, type: "directory" });
      entries.push({
        path: `${childRelative}/.tree`,
        type: "tree",
        hash: await regularTreeHash(root, childRelative),
      });
    } else if (stats.isFile()) {
      entries.push({
        path: childRelative,
        type: "file",
        hash: sha256(await readFile(child)),
      });
    } else {
      entries.push({ path: childRelative, type: "unsupported" });
    }
  }
  return sha256(JSON.stringify(entries));
}

async function publicationSnapshot(projectDir: string): Promise<{
  target: string;
  objectTreeHash: string;
  objects: string[];
}> {
  const publication = await resolveProjectPublication(projectDir);
  return {
    target: publication.target,
    objectTreeHash: await regularTreeHash(publication.objectDir),
    objects: (await readdir(publication.controlDir))
      .filter((entry) => entry.endsWith(".object"))
      .sort(),
  };
}

beforeEach(() => {
  projects.length = 0;
});

afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all(
    projects.splice(0).map(({ sourceDir }) => rm(sourceDir, { recursive: true, force: true })),
  );
});

// Placeholder imports that will exist after implementation.
const { publishDesignGate, assertDesignGateReady } = await import("../../src/design-gate.js");

describe("publishDesignGate", () => {
  it("publishes a passing design gate atomically and asserts ready", async () => {
    const { projectDir, paths, report, verdict } = await preparePassingProject();

    const result = await publishDesignGate(projectDir, verdict);

    expect(result.projectDir).toBe(projectDir);
    expect(result.gate.project_revision).toBe(report.projectRevision);
    expect(result.gate.artifact_hash).toBe(report.artifactHash);
    expect(result.gate.report_hash).toBe(sha256(await readFile(paths.report, "utf8")));
    expect(result.gate.status).toBe("pass");
    expect(result.gate.next_action).toBe("export");
    expect((await lstat(paths.designGate)).isFile()).toBe(true);

    const readyPaths = await assertDesignGateReady(projectDir);
    expect(readyPaths.designGate).toBe(paths.designGate);

    const gateOnDisk = JSON.parse(await readFile(paths.designGate, "utf8"));
    expect(gateOnDisk.project_revision).toBe(report.projectRevision);
    expect(gateOnDisk.artifact_hash).toBe(report.artifactHash);
    expect(gateOnDisk.evidence.screenshots).toEqual([...DESIGN_GATE_SCREENSHOTS]);

    const design = validateDesign(JSON.parse(await readFile(paths.design, "utf8")));
    expect(design.verification.status).toBe("pass");
    expect((await readdir(paths.verification)).filter((name) => name.startsWith("intent-r")))
      .toEqual([]);
  });

  it("rejects a non-pass verification report", async () => {
    const { projectDir, paths } = await initializeDemoProject();
    const { html } = await writeArtifactAndEvidence(paths);
    const artifactHash = sha256(html);
    const report = makeReport({ projectRevision: 0, artifactHash, status: "fixable" });
    await writeJsonAtomic(paths.report, report);
    await commitProjectTree(projectDir);
    const verdict = makeVerdictInput(report);

    await expect(publishDesignGate(projectDir, verdict)).rejects.toEqual(
      expect.objectContaining({ code: "verification_failed" }),
    );
  });

  it("rejects a verdict whose evidence does not match the report", async () => {
    const { projectDir, report, verdict } = await preparePassingProject();
    verdict.evidence.reference_role = "asset-only";
    expect(report.evidence.referenceRole).toBe("none");

    await expect(publishDesignGate(projectDir, verdict)).rejects.toEqual(
      expect.objectContaining({ code: "verification_failed" }),
    );
  });

  it("atomically rejects a report reference role that conflicts with the design", async () => {
    const { projectDir, paths, report } = await preparePassingProject();
    report.evidence.referenceRole = "asset-only";
    await writeJsonAtomic(paths.report, report);
    await commitProjectTree(projectDir);
    const before = await publicationSnapshot(projectDir);

    await expect(publishDesignGate(projectDir, makeVerdictInput(report))).rejects.toEqual(
      expect.objectContaining({ code: "verification_failed" }),
    );
    expect(await publicationSnapshot(projectDir)).toEqual(before);
  });

  it("rejects a verdict for a different project revision", async () => {
    const { projectDir, paths, verdict } = await preparePassingProject();
    await applyOperation(projectDir, makeOperation({ id: "op_001", baseRevision: 0 }));
    const afterPaths = getProjectPaths(projectDir);
    const design = validateDesign(JSON.parse(await readFile(afterPaths.design, "utf8")));
    expect(design.meta.revision).toBe(1);

    await expect(publishDesignGate(projectDir, verdict)).rejects.toEqual(
      expect.objectContaining({ code: "verification_failed" }),
    );
  });

  it("rejects non-schema evidence paths before reading or cloning publication data", async () => {
    const { projectDir, verdict } = await preparePassingProject();
    const escapingScreenshot = "../../verification/screenshots/desktop-poster.png";
    (verdict.evidence.screenshots as unknown as string[])[0] = escapingScreenshot;
    const before = await publicationSnapshot(projectDir);

    await expect(publishDesignGate(projectDir, verdict)).rejects.toEqual(
      expect.objectContaining({ code: "schema_invalid" }),
    );
    expect(await publicationSnapshot(projectDir)).toEqual(before);
  });
});

describe("assertDesignGateReady", () => {
  it("rejects a project with no design gate", async () => {
    const { projectDir } = await preparePassingProject();

    await expect(assertDesignGateReady(projectDir)).rejects.toEqual(
      expect.objectContaining({ code: "schema_invalid" }),
    );
  });

  it("rejects a direct unregistered gate write", async () => {
    const { projectDir, paths } = await preparePassingProject();
    const publication = await resolveProjectPublication(projectDir);
    await writeJsonAtomic(path.join(publication.objectDir, "verification", "design-gate.json"), {
      schema_version: "0.1.0",
      project_revision: 0,
    });

    await expect(assertProjectReady(projectDir)).rejects.toEqual(
      expect.objectContaining({ code: "schema_invalid" }),
    );
  });

  it("rejects tampering with the artifact hash binding", async () => {
    const { projectDir, paths } = await preparePassingProject();
    await publishDesignGate(projectDir, makeVerdictInput(
      validateVerificationReport(JSON.parse(await readFile(paths.report, "utf8"))),
    ));
    await writeFile(paths.canvas, "tampered artifact", "utf8");
    await commitProjectTree(projectDir);

    await expect(assertDesignGateReady(projectDir)).rejects.toEqual(
      expect.objectContaining({ code: "verification_failed" }),
    );
  });

  it("rejects tampering with the report hash binding", async () => {
    const { projectDir, paths } = await preparePassingProject();
    await publishDesignGate(projectDir, makeVerdictInput(
      validateVerificationReport(JSON.parse(await readFile(paths.report, "utf8"))),
    ));
    const report = validateVerificationReport(JSON.parse(await readFile(paths.report, "utf8")));
    report.warnings.push({ gate: "taste", issue: "tampered" });
    await writeJsonAtomic(paths.report, report);
    await commitProjectTree(projectDir);

    await expect(assertDesignGateReady(projectDir)).rejects.toEqual(
      expect.objectContaining({ code: "verification_failed" }),
    );
  });

  it("rejects a schema-valid gate whose evidence no longer matches the report", async () => {
    const { projectDir, paths, report } = await preparePassingProject();
    await publishDesignGate(projectDir, makeVerdictInput(report));
    const gate = validateDesignGate(JSON.parse(await readFile(paths.designGate, "utf8")));
    gate.evidence.reference_role = "asset-only";
    await writeJsonAtomic(paths.designGate, gate);
    await commitProjectTree(projectDir);

    await expect(assertDesignGateReady(projectDir)).rejects.toEqual(
      expect.objectContaining({ code: "verification_failed" }),
    );
  });

  it("rejects a schema-valid report whose revision no longer matches the design", async () => {
    const { projectDir, paths, report } = await preparePassingProject();
    await publishDesignGate(projectDir, makeVerdictInput(report));
    const gate = validateDesignGate(JSON.parse(await readFile(paths.designGate, "utf8")));
    const changedReport = validateVerificationReport(
      JSON.parse(await readFile(paths.report, "utf8")),
    );
    changedReport.projectRevision += 1;
    await writeJsonAtomic(paths.report, changedReport);
    gate.report_hash = sha256(await readFile(paths.report));
    await writeJsonAtomic(paths.designGate, gate);
    await commitProjectTree(projectDir);

    await expect(assertDesignGateReady(projectDir)).rejects.toEqual(
      expect.objectContaining({ code: "verification_failed" }),
    );
  });

  it("rejects tampering with evidence files", async () => {
    const { projectDir, paths } = await preparePassingProject();
    await publishDesignGate(projectDir, makeVerdictInput(
      validateVerificationReport(JSON.parse(await readFile(paths.report, "utf8"))),
    ));
    await writeFile(
      path.join(paths.root, "verification", "screenshots", "desktop-poster.png"),
      "tampered screenshot",
      "utf8",
    );
    await commitProjectTree(projectDir);

    await expect(assertDesignGateReady(projectDir)).rejects.toEqual(
      expect.objectContaining({ code: "verification_failed" }),
    );
  });

  it("rejects a gate whose revision binding is stale after a patch", async () => {
    const { projectDir, paths } = await preparePassingProject();
    await publishDesignGate(projectDir, makeVerdictInput(
      validateVerificationReport(JSON.parse(await readFile(paths.report, "utf8"))),
    ));
    await applyOperation(projectDir, makeOperation({ id: "op_001", baseRevision: 0 }));

    await expect(assertDesignGateReady(projectDir)).rejects.toEqual(
      expect.objectContaining({ code: "schema_invalid" }),
    );
  });

  it("ensures a patched revision removes the old gate", async () => {
    const { projectDir, paths } = await preparePassingProject();
    await publishDesignGate(projectDir, makeVerdictInput(
      validateVerificationReport(JSON.parse(await readFile(paths.report, "utf8"))),
    ));
    expect((await lstat(paths.designGate)).isFile()).toBe(true);

    await applyOperation(projectDir, makeOperation({ id: "op_001", baseRevision: 0 }));
    const afterPaths = getProjectPaths(projectDir);

    await expect(lstat(afterPaths.designGate)).rejects.toEqual(
      expect.objectContaining({ code: "ENOENT" }),
    );
    await expect(assertDesignGateReady(projectDir)).rejects.toEqual(
      expect.objectContaining({ code: "schema_invalid" }),
    );
  });
});

describe("design-gate failure boundaries", () => {
  it.each(["gate", "manifest", "validation", "cas"] as const)(
    "leaves the publication byte-identical when the %s boundary fails",
    async (boundary) => {
      const { projectDir, paths, verdict } = await preparePassingProject();
      const before = await publicationSnapshot(projectDir);

      if (boundary === "gate") {
        const original = writeJsonAtomic;
        vi.spyOn(await import("../../src/fs.js"), "writeJsonAtomic").mockImplementation(
          async (pathname, value) => {
            if (pathname.endsWith(`${path.sep}verification${path.sep}design-gate.json`)) {
              throw new Error("controlled gate write failure");
            }
            return original(pathname, value);
          },
        );
      } else if (boundary === "manifest") {
        const project = await import("../../src/project.js");
        vi.spyOn(project, "writePublicationManifest").mockRejectedValueOnce(
          new Error("controlled manifest failure"),
        );
      } else if (boundary === "validation") {
        const project = await import("../../src/project.js");
        vi.spyOn(project, "validatePublicationObject").mockRejectedValueOnce(
          new Error("controlled validation failure"),
        );
      } else {
        const project = await import("../../src/project.js");
        vi.spyOn(project, "compareAndSwapPublicationPointer").mockRejectedValueOnce(
          new Error("controlled CAS failure"),
        );
      }

      await expect(publishDesignGate(projectDir, verdict)).rejects.toThrow(
        `controlled ${boundary === "cas" ? "CAS" : boundary === "gate" ? "gate write" : boundary} failure`,
      );

      expect(await publicationSnapshot(projectDir)).toEqual(before);
      await expect(assertProjectReady(projectDir)).resolves.toBeDefined();
    },
  );
});

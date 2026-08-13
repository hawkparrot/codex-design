import { cp, mkdir, mkdtemp, readFile, readdir, readlink, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import {
  createVerificationIntent,
  readCollaborationStatus,
} from "../../src/collaboration.js";
import { assertDesignGateReady, publishDesignGate } from "../../src/design-gate.js";
import { readJson, sha256 } from "../../src/fs.js";
import {
  assertProjectReady,
  commitProjectTree,
  resolveProjectPublication,
} from "../../src/project.js";
import { readActiveWatcherLeases } from "../../src/watcher.js";
import { renderProject } from "../../src/renderer.js";
import { validateDesign, validateDesignGate } from "../../src/schema.js";
import {
  DESIGN_GATE_VIEWPORTS,
  WEB_DESIGN_GATE_REGIONS,
  WEB_DESIGN_GATE_SCREENSHOTS,
  WEB_DESIGN_GATE_STATES_OR_BEATS,
  type DesignGateVerdictInput,
} from "../../src/types.js";
import { verifyProject, verifyProjectInternal } from "../../src/verifier.js";
import { initializeWebWorkspace } from "../../src/workspace.js";

const fixture = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../../examples/web-app/directions/signal-chamber",
);
const temporaryRoots: string[] = [];

const LEGACY_WEB_STATES = [
  "browse",
  "annotate-preview",
  "annotate-composer",
  "adjust",
  "tweaks-simple",
  "tweaks-pro",
  "tweaks-code",
  "directions",
  "comment-pin",
  "rollback",
  "reduced-motion",
] as const;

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

const EXACT_WEB_SCREENSHOTS = [
  "verification/screenshots/desktop-browse.png",
  "verification/screenshots/mobile-browse.png",
  "verification/screenshots/desktop-annotate-preview.png",
  "verification/screenshots/desktop-annotate-composer.png",
  "verification/screenshots/desktop-adjust.png",
  "verification/screenshots/desktop-tweaks-simple.png",
  "verification/screenshots/desktop-tweaks-pro.png",
  "verification/screenshots/desktop-tweaks-code.png",
  "verification/screenshots/desktop-directions.png",
  "verification/screenshots/desktop-comment-pin.png",
  "verification/screenshots/desktop-rollback.png",
  "verification/screenshots/reduced-motion.png",
  "verification/screenshots/desktop-activity-open.png",
  "verification/screenshots/mobile-activity-open.png",
  "verification/screenshots/desktop-feedback-pending.png",
  "verification/screenshots/desktop-feedback-processing.png",
  "verification/screenshots/desktop-feedback-needs-input.png",
  "verification/screenshots/desktop-verification-waiting.png",
  "verification/screenshots/desktop-verification-running.png",
  "verification/screenshots/desktop-verification-pass.png",
  "verification/screenshots/desktop-verification-fail.png",
  "verification/screenshots/desktop-handoff-ready.png",
] as const;

afterEach(async () => {
  await Promise.all(temporaryRoots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

async function createNonBrowserVerifierProject(label: string): Promise<string> {
  const sourceDir = await mkdtemp(path.join(os.tmpdir(), `codex-design-${label}-`));
  temporaryRoots.push(sourceDir);
  await cp(fixture, sourceDir, { recursive: true });
  const paths = await initializeWebWorkspace({
    sourceDir,
    project: `${label}-${Date.now()}-${Math.random().toString(16).slice(2)}`,
    request: "Exercise verification publication without launching a browser",
    directions: [{ id: "signal", name: "Signal Chamber", sourceDir }],
  });
  await renderProject(paths.root);
  await createVerificationIntent(paths.root, { baseRevision: 0 });
  return paths.root;
}

async function writePassingWebEvidence(cloneRoot: string): Promise<void> {
  for (const screenshot of WEB_DESIGN_GATE_SCREENSHOTS) {
    const absolute = path.join(cloneRoot, ...screenshot.split("/"));
    await mkdir(path.dirname(absolute), { recursive: true });
    await writeFile(absolute, `simulated evidence:${screenshot}`);
  }
}

async function publicationEvidence(projectDir: string) {
  const publication = await resolveProjectPublication(projectDir);
  const tree = new Map<string, string>();
  const visit = async (directory: string, prefix: string): Promise<void> => {
    const entries = await readdir(directory, { withFileTypes: true });
    entries.sort((left, right) => left.name.localeCompare(right.name));
    for (const entry of entries) {
      const absolute = path.join(directory, entry.name);
      const relative = prefix ? path.posix.join(prefix, entry.name) : entry.name;
      if (entry.isDirectory()) await visit(absolute, relative);
      else if (entry.isSymbolicLink()) tree.set(relative, `symlink:${await readlink(absolute)}`);
      else if (entry.isFile()) tree.set(relative, sha256(await readFile(absolute)));
    }
  };
  await visit(publication.objectDir, "");
  const objectNames = (await readdir(publication.controlDir, { withFileTypes: true }))
    .filter((entry) => entry.isDirectory()
      && entry.name.startsWith(`.${publication.project}.`)
      && entry.name.endsWith(".object"))
    .map(({ name }) => name)
    .sort();
  return { target: publication.target, tree, objectNames };
}

async function pointerTempLinks(projectDir: string): Promise<string[]> {
  const publication = await resolveProjectPublication(projectDir);
  return (await readdir(publication.controlDir, { withFileTypes: true }))
    .filter((entry) => entry.isSymbolicLink()
      && entry.name.startsWith(`.${publication.project}.`)
      && entry.name.endsWith(".tmp"))
    .map(({ name }) => name)
    .sort();
}

describe("web/app Workbench verifier", () => {
  it("preserves legacy state names and adds the exact collaboration evidence contract", () => {
    expect(WEB_DESIGN_GATE_STATES_OR_BEATS).toEqual([
      ...LEGACY_WEB_STATES,
      ...COLLABORATION_STATES,
    ]);
    expect(WEB_DESIGN_GATE_SCREENSHOTS).toEqual(EXACT_WEB_SCREENSHOTS);
    expect(new Set(WEB_DESIGN_GATE_STATES_OR_BEATS).size)
      .toBe(WEB_DESIGN_GATE_STATES_OR_BEATS.length);
    expect(new Set(WEB_DESIGN_GATE_SCREENSHOTS).size)
      .toBe(WEB_DESIGN_GATE_SCREENSHOTS.length);
    expect(WEB_DESIGN_GATE_STATES_OR_BEATS.filter((state) => state.startsWith("tweaks-")))
      .toEqual(["tweaks-simple", "tweaks-pro", "tweaks-code"]);
  });

  it("keeps the verification lease through post-capture publication and CAS", async () => {
    const projectDir = await createNonBrowserVerifierProject("web-verify-publication-delay");
    let enteredPublication!: () => void;
    let releasePublication!: () => void;
    const publicationEntered = new Promise<void>((resolve) => { enteredPublication = resolve; });
    const publicationRelease = new Promise<void>((resolve) => { releasePublication = resolve; });

    const verification = verifyProjectInternal(projectDir, {
      captureWebEvidence: async (_projectDir, clonePaths) => {
        await writePassingWebEvidence(clonePaths.root);
        return {
          screenshots: [...WEB_DESIGN_GATE_SCREENSHOTS],
          viewports: [...DESIGN_GATE_VIEWPORTS],
          statesOrBeats: [...WEB_DESIGN_GATE_STATES_OR_BEATS],
          regions: [...WEB_DESIGN_GATE_REGIONS],
        };
      },
      beforeCompareAndSwap: async () => {
        expect((await readCollaborationStatus(projectDir)).verification.status).toBe("verifying");
        enteredPublication();
        await publicationRelease;
      },
    });

    await publicationEntered;
    expect((await readCollaborationStatus(projectDir)).verification.status).toBe("verifying");
    releasePublication();
    await expect(verification).resolves.toMatchObject({ status: "pass" });
    expect(await readActiveWatcherLeases(projectDir)).toEqual([]);
    expect((await readCollaborationStatus(projectDir)).verification.status)
      .toBe("waiting-for-codex");
  });

  it("clears the verification lease when post-capture publication fails", async () => {
    const projectDir = await createNonBrowserVerifierProject("web-verify-publication-failure");

    await expect(verifyProjectInternal(projectDir, {
      captureWebEvidence: async (_projectDir, clonePaths) => {
        await writePassingWebEvidence(clonePaths.root);
        return {
          screenshots: [...WEB_DESIGN_GATE_SCREENSHOTS],
          viewports: [...DESIGN_GATE_VIEWPORTS],
          statesOrBeats: [...WEB_DESIGN_GATE_STATES_OR_BEATS],
          regions: [...WEB_DESIGN_GATE_REGIONS],
        };
      },
      beforeCompareAndSwap: async () => {
        expect((await readCollaborationStatus(projectDir)).verification.status).toBe("verifying");
        throw new Error("controlled post-capture publication failure");
      },
    })).rejects.toThrow("controlled post-capture publication failure");

    expect(await readActiveWatcherLeases(projectDir)).toEqual([]);
    expect((await readCollaborationStatus(projectDir)).verification)
      .toMatchObject({ status: "waiting-for-codex", reportStatus: "not-run" });
  });

  it("keeps renewing throughout slow prepared CAS work before the pointer swap", async () => {
    const projectDir = await createNonBrowserVerifierProject("web-verify-slow-cas");
    let sawPreparedTempLink = false;

    await expect(verifyProjectInternal(projectDir, {
      captureWebEvidence: async (_projectDir, clonePaths) => {
        await writePassingWebEvidence(clonePaths.root);
        return {
          screenshots: [...WEB_DESIGN_GATE_SCREENSHOTS],
          viewports: [...DESIGN_GATE_VIEWPORTS],
          statesOrBeats: [...WEB_DESIGN_GATE_STATES_OR_BEATS],
          regions: [...WEB_DESIGN_GATE_REGIONS],
        };
      },
      beforeCompareAndSwap: async () => {
        await new Promise((resolve) => setTimeout(resolve, 160));
        sawPreparedTempLink = (await pointerTempLinks(projectDir)).length === 1;
        expect((await readCollaborationStatus(projectDir)).verification.status).toBe("verifying");
      },
      verificationLease: { timeoutMs: 120, renewalIntervalMs: 20 },
    })).resolves.toMatchObject({ status: "pass" });

    expect(sawPreparedTempLink).toBe(true);
    expect(await pointerTempLinks(projectDir)).toEqual([]);
    expect(await readActiveWatcherLeases(projectDir)).toEqual([]);
    expect((await readCollaborationStatus(projectDir)).verification.status)
      .toBe("waiting-for-codex");
  });

  it("rejects renewal failure before CAS without moving publication history", async () => {
    const projectDir = await createNonBrowserVerifierProject("web-verify-renewal-failure");
    const before = await publicationEvidence(projectDir);
    let sawPreparedTempLink = false;

    await expect(verifyProjectInternal(projectDir, {
      captureWebEvidence: async (_projectDir, clonePaths) => {
        await writePassingWebEvidence(clonePaths.root);
        return {
          screenshots: [...WEB_DESIGN_GATE_SCREENSHOTS],
          viewports: [...DESIGN_GATE_VIEWPORTS],
          statesOrBeats: [...WEB_DESIGN_GATE_STATES_OR_BEATS],
          regions: [...WEB_DESIGN_GATE_REGIONS],
        };
      },
      beforeCompareAndSwap: async () => {
        await new Promise((resolve) => setTimeout(resolve, 60));
        sawPreparedTempLink = (await pointerTempLinks(projectDir)).length === 1;
      },
      verificationLease: {
        timeoutMs: 120,
        renewalIntervalMs: 20,
        writeLeaseAtomic: async () => {
          throw new Error("controlled verification renewal write failure");
        },
      },
    })).rejects.toThrow("renewal failed");

    expect(sawPreparedTempLink).toBe(true);
    expect(await publicationEvidence(projectDir)).toEqual(before);
    expect(await pointerTempLinks(projectDir)).toEqual([]);
    expect(await readActiveWatcherLeases(projectDir)).toEqual([]);
    expect((await readCollaborationStatus(projectDir)).verification)
      .toMatchObject({ status: "waiting-for-codex", reportStatus: "not-run" });
  });

  it("captures every named Workbench state, publishes a passing report, and binds a current gate", async () => {
    const sourceDir = await mkdtemp(path.join(os.tmpdir(), "codex-design-web-verify-"));
    temporaryRoots.push(sourceDir);
    await cp(fixture, sourceDir, { recursive: true });
    const targetPath = path.join(sourceDir, "index.html");
    const targetBefore = await readFile(targetPath);
    const paths = await initializeWebWorkspace({
      sourceDir,
      project: "web-verifier",
      request: "Verify the local visual workbench without mutating the target",
      directions: [{ id: "signal", name: "Signal Chamber", sourceDir }],
    });
    await renderProject(paths.root);

    await expect(verifyProject(paths.root)).rejects.toMatchObject({
      code: "verification_failed",
    });
    expect((await readCollaborationStatus(paths.root)).verification.status).toBe("ready");

    await createVerificationIntent(paths.root, { baseRevision: 0 });
    expect((await readCollaborationStatus(paths.root)).verification.status)
      .toBe("waiting-for-codex");

    const verification = verifyProject(paths.root);
    const leaseDeadline = Date.now() + 10_000;
    let sawVerificationLease = false;
    while (Date.now() < leaseDeadline) {
      const leases = await readActiveWatcherLeases(paths.root);
      if (leases.some(({ purpose }) => purpose === "verification")) {
        sawVerificationLease = true;
        expect((await readCollaborationStatus(paths.root)).verification.status).toBe("verifying");
        break;
      }
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    expect(sawVerificationLease).toBe(true);
    const report = await verification;
    expect(await readActiveWatcherLeases(paths.root)).toEqual([]);
    expect(report).toMatchObject({
      surface: "web/app",
      projectRevision: 0,
      status: "pass",
      blocking: [],
      evidence: {
        artifact: "canvas.html",
        viewports: [...DESIGN_GATE_VIEWPORTS],
        statesOrBeats: [...WEB_DESIGN_GATE_STATES_OR_BEATS],
        regions: [...WEB_DESIGN_GATE_REGIONS],
        screenshots: [...WEB_DESIGN_GATE_SCREENSHOTS],
        console: "clean",
        lint: "clean",
      },
      nextAction: "export",
    });
    expect(WEB_DESIGN_GATE_STATES_OR_BEATS).toContain("tweaks-simple");
    expect(WEB_DESIGN_GATE_STATES_OR_BEATS).toEqual([
      ...LEGACY_WEB_STATES,
      ...COLLABORATION_STATES,
    ]);
    expect(report.evidence.screenshots)
      .toContain("verification/screenshots/desktop-tweaks-simple.png");
    expect(report.evidence.screenshots).toEqual(EXACT_WEB_SCREENSHOTS);
    expect(await readFile(targetPath)).toEqual(targetBefore);

    const publication = await assertProjectReady(paths.root);
    const screenshotHashes = new Map<string, string[]>();
    for (const relative of WEB_DESIGN_GATE_SCREENSHOTS) {
      const bytes = await readFile(path.join(publication.root, ...relative.split("/")));
      expect([...bytes.subarray(0, 8)]).toEqual([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
      const hash = sha256(bytes);
      screenshotHashes.set(hash, [...(screenshotHashes.get(hash) ?? []), relative]);
    }
    expect([...screenshotHashes.values()].filter((paths) => paths.length > 1)).toEqual([]);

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

    const beforeGatePaths = await assertProjectReady(paths.root);
    await rm(path.join(beforeGatePaths.verification, "intent-r0000.json"));
    await commitProjectTree(paths.root);
    await expect(publishDesignGate(paths.root, verdict)).rejects.toMatchObject({
      code: "verification_failed",
    });
    await createVerificationIntent(paths.root, { baseRevision: 0 });

    const published = await publishDesignGate(paths.root, verdict);
    expect(published.gate.evidence).toEqual(verdict.evidence);
    const ready = await assertDesignGateReady(paths.root);
    expect(validateDesignGate(await readJson(ready.designGate)).status).toBe("pass");
    expect(validateDesign(await readJson((await assertProjectReady(paths.root)).design)).verification.status)
      .toBe("pass");
    expect((await readCollaborationStatus(paths.root)).verification.status).toBe("passed");
    expect(await readFile(targetPath)).toEqual(targetBefore);
  }, 60_000);
});

import { cp, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { runCli } from "../../src/cli.js";
import { readJson, sha256, writeJsonAtomic } from "../../src/fs.js";
import { commitProjectTree, getProjectPaths, initializeProject } from "../../src/project.js";
import {
  DESIGN_GATE_REGIONS,
  DESIGN_GATE_SCREENSHOTS,
  DESIGN_GATE_STATES_OR_BEATS,
  DESIGN_GATE_VIEWPORTS,
  type DesignGateEvidence,
  type DesignGateVerdictInput,
} from "../../src/types.js";
import { makeReport } from "../helpers/factories.js";
import { validateDesign } from "../../src/schema.js";
import { applyWorkspaceOperation } from "../../src/workspace-operations.js";
import { initializeWebWorkspace } from "../../src/workspace.js";
import { renderProject } from "../../src/renderer.js";
import type { WorkbenchServer } from "../../src/workbench-server.js";
import { withWatcherLease } from "../../src/watcher.js";

const fixture = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../fixtures/animation-demo-source",
);
const webFixture = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../fixtures/web-app-source",
);

interface CliResult {
  exitCode: number;
  stdout: string[];
  stderr: string[];
}

async function invoke(
  argv: string[],
  waitForWorkbenchClose?: (server: WorkbenchServer) => Promise<void>,
): Promise<CliResult> {
  const stdout: string[] = [];
  const stderr: string[] = [];
  const exitCode = await runCli(
    argv,
    {
      stdout: (line) => stdout.push(line),
      stderr: (line) => stderr.push(line),
    },
    waitForWorkbenchClose === undefined ? {} : { waitForWorkbenchClose },
  );
  return { exitCode, stdout, stderr };
}

describe("runCli init", () => {
  it("prints a machine-readable project result", async () => {
    const sourceDir = await mkdtemp(path.join(os.tmpdir(), "codex-design-cli-"));
    await cp(fixture, sourceDir, { recursive: true });

    try {
      const result = await invoke([
        "init",
        sourceDir,
        "--project",
        "demo",
        "--request",
        "四段式动画 demo",
      ]);

      expect(result.exitCode).toBe(0);
      expect(result.stderr).toEqual([]);
      expect(JSON.parse(result.stdout[0] ?? "{}")).toMatchObject({
        command: "init",
        project: "demo",
        revision: 0,
      });
    } finally {
      await rm(sourceDir, { recursive: true, force: true });
    }
  });

  it("normalizes a missing request file as schema_invalid", async () => {
    const sourceDir = await mkdtemp(path.join(os.tmpdir(), "codex-design-cli-"));

    try {
      const result = await invoke([
        "init",
        sourceDir,
        "--project",
        "demo",
        "--request-file",
        path.join(sourceDir, "missing.md"),
      ]);

      expect(result.exitCode).toBe(2);
      expect(result.stdout).toEqual([]);
      expect(JSON.parse(result.stderr[0] ?? "{}")).toMatchObject({ error: "schema_invalid" });
    } finally {
      await rm(sourceDir, { recursive: true, force: true });
    }
  });

  it("rejects an unknown surface with a structured schema error", async () => {
    const result = await invoke([
      "init",
      ".",
      "--project",
      "demo",
      "--request",
      "animation demo",
      "--surface",
      "poster",
    ]);

    expect(result.exitCode).toBe(2);
    expect(result.stdout).toEqual([]);
    expect(JSON.parse(result.stderr[0] ?? "{}")).toMatchObject({ error: "schema_invalid" });
  });

  it("rejects more than one source directory", async () => {
    const result = await invoke([
      "init",
      ".",
      "extra-source",
      "--project",
      "demo",
      "--request",
      "animation demo",
    ]);

    expect(result.exitCode).toBe(2);
    expect(result.stdout).toEqual([]);
    expect(JSON.parse(result.stderr[0] ?? "{}")).toMatchObject({ error: "schema_invalid" });
  });

  it.each([
    ["source directory", ["init", "--project", "demo", "--request", "animation demo"]],
    ["project", ["init", ".", "--request", "animation demo"]],
    ["request", ["init", ".", "--project", "demo"]],
  ])("rejects a missing %s with a structured schema error", async (_label, argv) => {
    const result = await invoke(argv);

    expect(result.exitCode).toBe(2);
    expect(result.stdout).toEqual([]);
    expect(JSON.parse(result.stderr[0] ?? "{}")).toMatchObject({ error: "schema_invalid" });
  });
});

describe("runCli init-web", () => {
  it("prints a machine-readable web workspace result", async () => {
    const sourceDir = await mkdtemp(path.join(os.tmpdir(), "codex-design-cli-web-"));
    const directionDir = await mkdtemp(path.join(os.tmpdir(), "codex-design-cli-direction-"));
    await cp(webFixture, sourceDir, { recursive: true });
    await cp(webFixture, directionDir, { recursive: true });

    try {
      const result = await invoke([
        "init-web",
        sourceDir,
        "--project",
        "web-demo",
        "--request",
        "Redesign NEON VOID",
        "--direction",
        `direction-a:Signal-Chamber:${directionDir}`,
      ]);

      expect(result.exitCode).toBe(0);
      expect(result.stderr).toEqual([]);
      expect(JSON.parse(result.stdout[0] ?? "{}")).toMatchObject({
        command: "init-web",
        project: "web-demo",
        revision: 0,
        selectedDirectionId: "direction-a",
      });
    } finally {
      await Promise.all([
        rm(sourceDir, { recursive: true, force: true }),
        rm(directionDir, { recursive: true, force: true }),
      ]);
    }
  });

  it("rejects malformed and duplicate direction options", async () => {
    const malformed = await invoke([
      "init-web",
      ".",
      "--project",
      "web-demo",
      "--request",
      "Redesign",
      "--direction",
      "missing-parts",
    ]);
    expect(JSON.parse(malformed.stderr[0] ?? "{}")).toMatchObject({ error: "schema_invalid" });

    const duplicate = await invoke([
      "init-web",
      ".",
      "--project",
      "web-demo",
      "--request",
      "Redesign",
      "--direction",
      "direction-a:A:.",
      "--direction",
      "direction-a:B:.",
    ]);
    expect(JSON.parse(duplicate.stderr[0] ?? "{}")).toMatchObject({ error: "schema_invalid" });
  });

  it("creates exactly one direction when --direction is omitted", async () => {
    const sourceDir = await mkdtemp(path.join(os.tmpdir(), "codex-design-cli-web-default-"));
    await cp(webFixture, sourceDir, { recursive: true });
    try {
      const result = await invoke([
        "init-web",
        sourceDir,
        "--project",
        "web-default",
        "--request",
        "Create one first direction",
      ]);
      expect(result.exitCode).toBe(0);
      const output = JSON.parse(result.stdout[0] ?? "{}") as { root?: string };
      const design = validateDesign(await readJson(getProjectPaths(output.root ?? "").design));
      expect(design.workspace?.directions).toHaveLength(1);
      expect(design.workspace?.directions[0]?.id).toBe("direction-a");
    } finally {
      await rm(sourceDir, { recursive: true, force: true });
    }
  });
});

describe("runCli add-direction and preview-check", () => {
  async function initWeb(project: string, mutate?: (sourceDir: string) => Promise<void>) {
    const sourceDir = await mkdtemp(path.join(os.tmpdir(), "codex-design-cli-preview-"));
    await cp(webFixture, sourceDir, { recursive: true });
    await mutate?.(sourceDir);
    const paths = await initializeWebWorkspace({
      sourceDir,
      project,
      request: "Exercise draft preview commands",
      directions: [{ id: "direction-a", name: "Signal Chamber", sourceDir }],
    });
    await renderProject(paths.root);
    return { sourceDir, projectDir: paths.root };
  }

  it("adds a direction with exact machine-readable hashes", async () => {
    const { sourceDir, projectDir } = await initWeb("cli-add-direction");
    const alternate = await mkdtemp(path.join(os.tmpdir(), "codex-design-cli-alternate-"));
    await cp(webFixture, alternate, { recursive: true });
    try {
      const result = await invoke([
        "add-direction",
        projectDir,
        "--direction",
        `direction-b:Editorial-Current:${alternate}`,
        "--base-revision",
        "0",
      ]);
      expect(result).toMatchObject({ exitCode: 0, stderr: [] });
      expect(JSON.parse(result.stdout[0] ?? "{}")).toMatchObject({
        command: "add-direction",
        revision: 1,
        directionId: "direction-b",
        sourceHash: expect.stringMatching(/^[a-f0-9]{64}$/),
        artifactHash: expect.stringMatching(/^[a-f0-9]{64}$/),
      });
    } finally {
      await Promise.all([
        rm(sourceDir, { recursive: true, force: true }),
        rm(alternate, { recursive: true, force: true }),
      ]);
    }
  });

  it("prints preview pass and exits 1 for a bounded preview reject", async () => {
    const passing = await initWeb("cli-preview-pass");
    const failing = await initWeb("cli-preview-reject", async (sourceDir) => {
      const indexPath = path.join(sourceDir, "index.html");
      await writeFile(
        indexPath,
        (await readFile(indexPath, "utf8")).replace("</body>", '<script>console.error("cli preview reject")</script></body>'),
        "utf8",
      );
    });
    try {
      const pass = await invoke(["preview-check", passing.projectDir]);
      expect(pass).toMatchObject({ exitCode: 0, stderr: [] });
      expect(JSON.parse(pass.stdout[0] ?? "{}")).toMatchObject({
        command: "preview-check",
        status: "pass",
        revision: 0,
        findings: [],
      });

      const reject = await invoke(["preview-check", failing.projectDir]);
      expect(reject).toMatchObject({ exitCode: 1, stderr: [] });
      expect(JSON.parse(reject.stdout[0] ?? "{}")).toMatchObject({
        command: "preview-check",
        status: "reject",
        revision: 0,
        findings: expect.arrayContaining([
          expect.objectContaining({ code: "fatal-console" }),
        ]),
      });
    } finally {
      await Promise.all([
        rm(passing.sourceDir, { recursive: true, force: true }),
        rm(failing.sourceDir, { recursive: true, force: true }),
      ]);
    }
  }, 60_000);

  it.each([
    ["add missing direction", ["add-direction", "/tmp/demo", "--base-revision", "0"]],
    ["add duplicate direction", ["add-direction", "/tmp/demo", "--direction", "a:A:/tmp/a", "--direction", "b:B:/tmp/b", "--base-revision", "0"]],
    ["add missing revision", ["add-direction", "/tmp/demo", "--direction", "a:A:/tmp/a"]],
    ["add duplicate revision", ["add-direction", "/tmp/demo", "--direction", "a:A:/tmp/a", "--base-revision", "0", "--base-revision", "1"]],
    ["add negative revision", ["add-direction", "/tmp/demo", "--direction", "a:A:/tmp/a", "--base-revision", "-1"]],
    ["preview missing project", ["preview-check"]],
    ["preview extra positional", ["preview-check", "/tmp/demo", "extra"]],
  ])("rejects strict draft command usage: %s", async (_label, argv) => {
    const result = await invoke(argv);
    expect(result.exitCode).toBe(2);
    expect(result.stdout).toEqual([]);
    expect(JSON.parse(result.stderr[0] ?? "{}")).toMatchObject({ error: "schema_invalid" });
  });

  it("rejects add-direction and preview-check for animation-demo", async () => {
    const sourceDir = await mkdtemp(path.join(os.tmpdir(), "codex-design-cli-animation-preview-"));
    await cp(fixture, sourceDir, { recursive: true });
    const alternate = await mkdtemp(path.join(os.tmpdir(), "codex-design-cli-animation-alternate-"));
    await cp(webFixture, alternate, { recursive: true });
    try {
      const paths = await initializeProject({
        sourceDir,
        project: "animation-preview",
        request: "Four beat animation demo",
        surface: "animation-demo",
      });
      for (const argv of [
        ["add-direction", paths.root, "--direction", `direction-b:B:${alternate}`, "--base-revision", "0"],
        ["preview-check", paths.root],
      ]) {
        const result = await invoke(argv);
        expect(result.exitCode).not.toBe(0);
        expect(JSON.parse(result.stderr[0] ?? "{}")).toMatchObject({ error: "unsupported_surface" });
      }
    } finally {
      await Promise.all([
        rm(sourceDir, { recursive: true, force: true }),
        rm(alternate, { recursive: true, force: true }),
      ]);
    }
  });
});

describe("runCli patch", () => {
  async function initProject(): Promise<{ sourceDir: string; projectDir: string }> {
    const sourceDir = await mkdtemp(path.join(os.tmpdir(), "codex-design-cli-patch-"));
    await cp(fixture, sourceDir, { recursive: true });
    const paths = await initializeProject({
      sourceDir,
      project: "demo",
      request: "四段式动画 demo",
      surface: "animation-demo",
    });
    return { sourceDir, projectDir: paths.root };
  }

  it("applies a patch from an operation file", async () => {
    const { sourceDir, projectDir } = await initProject();
    try {
      const operationFile = path.join(sourceDir, "operation.json");
      await writeFile(
        operationFile,
        JSON.stringify({
          id: "op_001",
          op: "setText",
          target: "hero.title",
          value: "Patched headline",
          expectedChange: "Update hero title",
          verification: { regions: ["hero.title"], viewports: ["desktop"] },
          baseRevision: 0,
        }),
        "utf8",
      );

      const result = await invoke(["patch", projectDir, "--operation", operationFile]);

      expect(result.exitCode).toBe(0);
      expect(result.stderr).toEqual([]);
      const parsed = JSON.parse(result.stdout[0] ?? "{}");
      expect(parsed).toMatchObject({ command: "patch", applied: true, revision: 1 });
      expect(parsed.artifactHash).toMatch(/^[a-f0-9]{64}$/);
    } finally {
      await rm(sourceDir, { recursive: true, force: true });
    }
  });

  it("rejects missing project positional", async () => {
    const result = await invoke(["patch", "--operation", "operation.json"]);

    expect(result.exitCode).toBe(2);
    expect(result.stdout).toEqual([]);
    expect(JSON.parse(result.stderr[0] ?? "{}")).toMatchObject({ error: "schema_invalid" });
  });

  it("rejects missing operation option", async () => {
    const result = await invoke(["patch", "/tmp/demo"]);

    expect(result.exitCode).toBe(2);
    expect(result.stdout).toEqual([]);
    expect(JSON.parse(result.stderr[0] ?? "{}")).toMatchObject({ error: "schema_invalid" });
  });

  it("rejects extra positionals", async () => {
    const result = await invoke([
      "patch",
      "/tmp/demo",
      "extra",
      "--operation",
      "operation.json",
    ]);

    expect(result.exitCode).toBe(2);
    expect(result.stdout).toEqual([]);
    expect(JSON.parse(result.stderr[0] ?? "{}")).toMatchObject({ error: "schema_invalid" });
  });

  it("rejects a duplicate operation option instead of silently using the last one", async () => {
    const { sourceDir, projectDir } = await initProject();
    try {
      const first = path.join(sourceDir, "first.json");
      const second = path.join(sourceDir, "second.json");
      const operation = {
        id: "op_001",
        op: "setText",
        target: "hero.title",
        value: "Patched headline",
        expectedChange: "Update hero title",
        verification: { regions: ["hero.title"], viewports: ["desktop"] },
        baseRevision: 0,
      };
      await writeFile(first, JSON.stringify(operation), "utf8");
      await writeFile(second, JSON.stringify(operation), "utf8");

      const result = await invoke([
        "patch",
        projectDir,
        "--operation",
        first,
        "--operation",
        second,
      ]);

      expect(result.exitCode).toBe(2);
      expect(result.stdout).toEqual([]);
      expect(JSON.parse(result.stderr[0] ?? "{}")).toMatchObject({ error: "schema_invalid" });
    } finally {
      await rm(sourceDir, { recursive: true, force: true });
    }
  });
});

describe("runCli workspace revisions", () => {
  it("rejects feedback claims through the untrusted patch command without system evidence", async () => {
    const sourceDir = await mkdtemp(path.join(os.tmpdir(), "codex-design-cli-feedback-trust-"));
    await cp(webFixture, sourceDir, { recursive: true });
    try {
      const paths = await initializeWebWorkspace({
        sourceDir,
        project: "feedback-trust",
        request: "Reject untrusted feedback actors",
        directions: [{ id: "direction-a", name: "Signal Chamber", sourceDir }],
      });
      const addResult = await applyWorkspaceOperation(paths.root, {
        id: "comment-1",
        op: "addComment",
        target: "comment-1",
        value: {
          directionId: "direction-a",
          target: {
            bbox: { x: 0.1, y: 0.2, width: 0.5, height: 0.2 },
            viewport: "desktop",
          },
          text: "Check the title hierarchy",
          proposedAdjustments: [],
        },
        expectedChange: "Record trusted user feedback",
        verification: { regions: ["hero"], viewports: ["desktop"] },
        baseRevision: 0,
      }, {
        actor: "user",
        now: () => new Date("2026-07-20T00:00:00.000Z"),
      });
      const operationFile = path.join(sourceDir, "claim-operation.json");
      await writeJsonAtomic(operationFile, {
        id: "claim-comment-1",
        op: "claimComment",
        target: "comment-1",
        value: { claimId: "watcher-1", leaseMs: 60_000 },
        expectedChange: "Must not claim without a trusted Codex boundary",
        verification: { regions: ["hero"], viewports: ["desktop"] },
        baseRevision: 1,
      });

      const result = await invoke(["patch", paths.root, "--operation", operationFile]);

      expect(result.exitCode).toBe(2);
      expect(result.stdout).toEqual([]);
      expect(JSON.parse(result.stderr[0] ?? "{}")).toMatchObject({
        error: "schema_invalid",
      });
      const design = validateDesign(await readJson(getProjectPaths(paths.root).design));
      expect(design.meta.revision).toBe(1);
      expect(design.meta.appliedOperations["claim-comment-1"]).toBeUndefined();
      expect(design.workspace?.comments[0]).toMatchObject({ status: "pending" });
      expect(await readJson(addResult.diffPath)).toMatchObject({
        evidence: { actor: "user" },
      });
    } finally {
      await rm(sourceDir, { recursive: true, force: true });
    }
  });

  it("snapshots and rolls back a trusted web direction operation through machine-readable commands", async () => {
    const sourceDir = await mkdtemp(path.join(os.tmpdir(), "codex-design-cli-workspace-"));
    await cp(webFixture, sourceDir, { recursive: true });
    try {
      const paths = await initializeWebWorkspace({
        sourceDir,
        project: "web-workspace",
        request: "Exercise reversible visual changes",
        directions: [{ id: "direction-a", name: "Signal Chamber", sourceDir }],
      });
      const operationFile = path.join(sourceDir, "adjust-operation.json");
      await writeJsonAtomic(operationFile, {
        id: "adjust-title-cli",
        op: "adjustNode",
        target: "hero.title",
        directionId: "direction-a",
        value: [{ property: "fontSize", value: 104 }],
        expectedChange: "Resize the hero title",
        verification: { regions: ["hero"], viewports: ["desktop", "mobile"] },
        baseRevision: 0,
      });

      const patched = await applyWorkspaceOperation(
        paths.root,
        await readJson(operationFile),
        { actor: "system" },
      );
      expect(patched).toMatchObject({ revision: 1, directionRevision: 1 });

      const snapshotResult = await invoke([
        "snapshot",
        paths.root,
        "--label",
        "Before alternate spacing",
      ]);
      expect(snapshotResult.exitCode).toBe(0);
      expect(JSON.parse(snapshotResult.stdout[0] ?? "{}")).toMatchObject({
        command: "snapshot",
        revision: 2,
      });

      const rollbackResult = await invoke([
        "rollback",
        paths.root,
        "--snapshot",
        patched.snapshotId,
      ]);
      expect(rollbackResult.exitCode).toBe(0);
      expect(JSON.parse(rollbackResult.stdout[0] ?? "{}")).toMatchObject({
        command: "rollback",
        revision: 3,
        directionRevision: 2,
      });
    } finally {
      await rm(sourceDir, { recursive: true, force: true });
    }
  });

  it.each([
    ["snapshot", ["snapshot", "/tmp/demo"]],
    ["rollback", ["rollback", "/tmp/demo"]],
    ["snapshot duplicate", ["snapshot", "/tmp/demo", "--label", "a", "--label", "b"]],
    ["rollback duplicate", ["rollback", "/tmp/demo", "--snapshot", "a", "--snapshot", "b"]],
  ])("rejects missing options for %s", async (_command, argv) => {
    const result = await invoke(argv);
    expect(result.exitCode).toBe(2);
    expect(JSON.parse(result.stderr[0] ?? "{}")).toMatchObject({ error: "schema_invalid" });
  });
});

describe("runCli collaboration commands", () => {
  async function initProject(project: string) {
    const sourceDir = await mkdtemp(path.join(os.tmpdir(), "codex-design-cli-collaboration-"));
    await cp(webFixture, sourceDir, { recursive: true });
    const paths = await initializeWebWorkspace({
      sourceDir,
      project,
      request: "Exercise Codex collaboration commands",
      directions: [{ id: "direction-a", name: "Signal Chamber", sourceDir }],
    });
    return { sourceDir, projectDir: paths.root };
  }

  it("prints exactly one JSON status record", async () => {
    const { sourceDir, projectDir } = await initProject("cli-status");
    try {
      const result = await invoke(["status", projectDir, "--json"]);
      expect(result).toMatchObject({ exitCode: 0, stderr: [] });
      expect(result.stdout).toHaveLength(1);
      expect(JSON.parse(result.stdout[0] ?? "{}")).toMatchObject({
        command: "status",
        project: "cli-status",
        revision: 0,
        watcher: { connected: false },
      });
    } finally {
      await rm(sourceDir, { recursive: true, force: true });
    }
  });

  it("prints bounded watch events as NDJSON", async () => {
    const { sourceDir, projectDir } = await initProject("cli-watch");
    try {
      const result = await invoke([
        "watch",
        projectDir,
        "--after-revision",
        "0",
        "--timeout",
        "100",
      ]);
      expect(result).toMatchObject({ exitCode: 0, stderr: [] });
      expect(result.stdout.length).toBeGreaterThanOrEqual(2);
      expect(result.stdout.map((line) => JSON.parse(line))).toMatchObject([
        { command: "watch", event: "connected", watcherId: expect.any(String) },
        { command: "watch", event: "complete", timedOut: true },
      ]);
    } finally {
      await rm(sourceDir, { recursive: true, force: true });
    }
  });

  it("applies workspace-op with a trusted Codex actor and matching watcher", async () => {
    const { sourceDir, projectDir } = await initProject("cli-workspace-op");
    try {
      await applyWorkspaceOperation(projectDir, {
        id: "comment-1",
        op: "addComment",
        target: "comment-1",
        value: {
          directionId: "direction-a",
          target: {
            bbox: { x: 0.1, y: 0.2, width: 0.5, height: 0.2 },
            viewport: "desktop",
          },
          text: "Check hierarchy",
          proposedAdjustments: [],
        },
        expectedChange: "Record feedback",
        verification: { regions: ["hero"], viewports: ["desktop"] },
        baseRevision: 0,
      }, { actor: "user" });
      const operationFile = path.join(sourceDir, "claim.json");
      await writeJsonAtomic(operationFile, {
        id: "claim-1",
        op: "claimComment",
        target: "comment-1",
        value: { claimId: "watcher-cli", leaseMs: 60_000 },
        expectedChange: "Claim feedback",
        verification: { regions: ["hero"], viewports: ["desktop"] },
        baseRevision: 1,
      });

      await withWatcherLease(projectDir, {
        id: "watcher-cli",
        purpose: "collaboration",
        timeoutMs: 60_000,
      }, async () => {
        const result = await invoke(["workspace-op", projectDir, "--operation", operationFile]);
        expect(result).toMatchObject({ exitCode: 0, stderr: [] });
        expect(JSON.parse(result.stdout[0] ?? "{}")).toMatchObject({
          command: "workspace-op",
          revision: 2,
          evidence: { actor: "codex" },
        });
      });
    } finally {
      await rm(sourceDir, { recursive: true, force: true });
    }
  });

  it.each([
    ["status missing json", ["status", "/tmp/demo"]],
    ["status duplicate json", ["status", "/tmp/demo", "--json", "--json"]],
    ["watch missing after", ["watch", "/tmp/demo", "--timeout", "2000"]],
    ["watch duplicate timeout", ["watch", "/tmp/demo", "--after-revision", "0", "--timeout", "100", "--timeout", "200"]],
    ["watch negative revision", ["watch", "/tmp/demo", "--after-revision", "-1", "--timeout", "2000"]],
    ["watch short timeout", ["watch", "/tmp/demo", "--after-revision", "0", "--timeout", "99"]],
    ["watch long timeout", ["watch", "/tmp/demo", "--after-revision", "0", "--timeout", "60001"]],
    ["workspace-op missing operation", ["workspace-op", "/tmp/demo"]],
    ["workspace-op duplicate operation", ["workspace-op", "/tmp/demo", "--operation", "a", "--operation", "b"]],
  ])("rejects strict collaboration usage: %s", async (_label, argv) => {
    const result = await invoke(argv);
    expect(result.exitCode).toBe(2);
    expect(result.stdout).toEqual([]);
    expect(JSON.parse(result.stderr[0] ?? "{}")).toMatchObject({ error: "schema_invalid" });
  });

  it("rejects workspace-op for animation-demo", async () => {
    const sourceDir = await mkdtemp(path.join(os.tmpdir(), "codex-design-cli-animation-workspace-op-"));
    await cp(fixture, sourceDir, { recursive: true });
    try {
      const paths = await initializeProject({
        sourceDir,
        project: "animation-workspace-op",
        request: "Four beat animation demo",
        surface: "animation-demo",
      });
      const operationFile = path.join(sourceDir, "operation.json");
      await writeJsonAtomic(operationFile, {
        id: "set-title",
        op: "setText",
        target: "hero.title",
        value: "No generic workspace mutation",
        expectedChange: "Reject animation input",
        verification: { regions: ["hero"], viewports: ["desktop"] },
        baseRevision: 0,
      });
      for (const argv of [
        ["status", paths.root, "--json"],
        ["watch", paths.root, "--after-revision", "0", "--timeout", "100"],
        ["workspace-op", paths.root, "--operation", operationFile],
      ]) {
        const result = await invoke(argv);
        expect(result.exitCode).not.toBe(0);
        expect(JSON.parse(result.stderr[0] ?? "{}")).toMatchObject({ error: "unsupported_surface" });
      }
    } finally {
      await rm(sourceDir, { recursive: true, force: true });
    }
  });
});

describe("runCli workbench", () => {
  it("prints the tokenized loopback URL and remains available until shutdown", async () => {
    const sourceDir = await mkdtemp(path.join(os.tmpdir(), "codex-design-cli-workbench-"));
    await cp(webFixture, sourceDir, { recursive: true });
    try {
      const paths = await initializeWebWorkspace({
        sourceDir,
        project: "web-workbench",
        request: "Serve the local workbench",
        directions: [{ id: "direction-a", name: "Signal Chamber", sourceDir }],
      });
      let observedState: unknown;
      let presentResult: CliResult | undefined;
      const result = await invoke(
        ["workbench", paths.root, "--port", "0"],
        async (server) => {
          observedState = await fetch(`${server.origin}/api/state?token=${encodeURIComponent(server.token)}`)
            .then((response) => response.json());
          presentResult = await invoke(["workbench", paths.root, "--present"]);
          await server.close();
        },
      );
      expect(result.exitCode).toBe(0);
      expect(result.stderr).toEqual([]);
      expect(JSON.parse(result.stdout[0] ?? "{}")).toMatchObject({
        command: "workbench",
        project: "web-workbench",
        revision: 0,
        url: expect.stringMatching(/^http:\/\/127\.0\.0\.1:\d+\/\?token=/),
      });
      expect(observedState).toMatchObject({ project: "web-workbench", revision: 0 });
      expect(JSON.parse(presentResult?.stdout[0] ?? "{}")).toMatchObject({
        command: "workbench",
        present: true,
        reused: true,
        url: JSON.parse(result.stdout[0] ?? "{}").url,
      });
      await expect(readFile(path.join(path.dirname(paths.root), ".web-workbench.workbench-session.json")))
        .rejects.toMatchObject({ code: "ENOENT" });
    } finally {
      await rm(sourceDir, { recursive: true, force: true });
    }
  });

  it.each([
    ["missing project", ["workbench"]],
    ["invalid port", ["workbench", "/tmp/demo", "--port", "70000"]],
    ["duplicate port", ["workbench", "/tmp/demo", "--port", "0", "--port", "1"]],
  ])("rejects %s", async (_label, argv) => {
    const result = await invoke(argv);
    expect(result.exitCode).toBe(2);
    expect(JSON.parse(result.stderr[0] ?? "{}")).toMatchObject({ error: "schema_invalid" });
  });
});

describe("runCli design-gate", () => {
  async function initPassingProject(): Promise<{ sourceDir: string; projectDir: string }> {
    const sourceDir = await mkdtemp(path.join(os.tmpdir(), "codex-design-cli-gate-"));
    await cp(fixture, sourceDir, { recursive: true });
    const paths = await initializeProject({
      sourceDir,
      project: "demo",
      request: "四段式动画 demo，主体是一张持续展开的学习报告",
      surface: "animation-demo",
    });

    const html = "<!doctype html><html><head><title>demo</title></head><body>demo</body></html>";
    await writeFile(paths.canvas, html, "utf8");
    for (const screenshot of DESIGN_GATE_SCREENSHOTS) {
      await writeFile(path.join(paths.root, ...screenshot.split("/")), `screenshot:${screenshot}`, "utf8");
    }
    const artifactHash = sha256(html);
    const report = makeReport({ projectRevision: 0, artifactHash, status: "pass" });
    await writeJsonAtomic(paths.report, report);
    await commitProjectTree(paths.root);

    const verdict: DesignGateVerdictInput = {
      status: "pass",
      blocking: [],
      warnings: [],
      evidence: {
        artifact: "canvas.html",
        viewports: [...DESIGN_GATE_VIEWPORTS] as DesignGateEvidence["viewports"],
        states_or_beats: [...DESIGN_GATE_STATES_OR_BEATS] as DesignGateEvidence["states_or_beats"],
        regions: [...DESIGN_GATE_REGIONS] as DesignGateEvidence["regions"],
        screenshots: [...DESIGN_GATE_SCREENSHOTS] as DesignGateEvidence["screenshots"],
        console: "clean",
        lint: "clean",
        reference_role: "none",
      },
      next_action: "export",
    };

    const verdictFile = path.join(sourceDir, "verdict.json");
    await writeFile(verdictFile, JSON.stringify(verdict), "utf8");

    return { sourceDir, projectDir: paths.root };
  }

  it("publishes a design gate and prints a structured result", async () => {
    const { sourceDir, projectDir } = await initPassingProject();
    try {
      const result = await invoke(["design-gate", projectDir, "--verdict", path.join(sourceDir, "verdict.json")]);

      expect(result.exitCode).toBe(0);
      expect(result.stderr).toEqual([]);
      const parsed = JSON.parse(result.stdout[0] ?? "{}");
      expect(parsed).toMatchObject({ command: "design-gate", status: "pass" });
      expect(parsed.gate.project_revision).toBe(0);
      expect(parsed.gate.artifact_hash).toMatch(/^[a-f0-9]{64}$/);
      expect(parsed.gate.report_hash).toMatch(/^[a-f0-9]{64}$/);
      expect(parsed.gate.evidence_digest).toMatch(/^[a-f0-9]{64}$/);

      const paths = getProjectPaths(projectDir);
      expect(JSON.parse(await readFile(paths.designGate, "utf8"))).toMatchObject({
        schema_version: "0.1.0",
        status: "pass",
      });
    } finally {
      await rm(sourceDir, { recursive: true, force: true });
    }
  });

  it("rejects missing project positional", async () => {
    const result = await invoke(["design-gate", "--verdict", "verdict.json"]);

    expect(result.exitCode).toBe(2);
    expect(result.stdout).toEqual([]);
    expect(JSON.parse(result.stderr[0] ?? "{}")).toMatchObject({ error: "schema_invalid" });
  });

  it("rejects missing verdict option", async () => {
    const result = await invoke(["design-gate", "/tmp/demo"]);

    expect(result.exitCode).toBe(2);
    expect(result.stdout).toEqual([]);
    expect(JSON.parse(result.stderr[0] ?? "{}")).toMatchObject({ error: "schema_invalid" });
  });

  it("rejects extra positionals", async () => {
    const result = await invoke([
      "design-gate",
      "/tmp/demo",
      "extra",
      "--verdict",
      "verdict.json",
    ]);

    expect(result.exitCode).toBe(2);
    expect(result.stdout).toEqual([]);
    expect(JSON.parse(result.stderr[0] ?? "{}")).toMatchObject({ error: "schema_invalid" });
  });

  it("rejects a duplicate verdict option", async () => {
    const { sourceDir, projectDir } = await initPassingProject();
    try {
      const verdictFile = path.join(sourceDir, "verdict.json");
      const result = await invoke([
        "design-gate",
        projectDir,
        "--verdict",
        verdictFile,
        "--verdict",
        verdictFile,
      ]);

      expect(result.exitCode).toBe(2);
      expect(result.stdout).toEqual([]);
      expect(JSON.parse(result.stderr[0] ?? "{}")).toMatchObject({ error: "schema_invalid" });
    } finally {
      await rm(sourceDir, { recursive: true, force: true });
    }
  });

  it("rejects an invalid verdict file", async () => {
    const { sourceDir, projectDir } = await initPassingProject();
    try {
      const badVerdict = path.join(sourceDir, "bad-verdict.json");
      await writeFile(badVerdict, JSON.stringify({ status: "pass" }), "utf8");

      const result = await invoke(["design-gate", projectDir, "--verdict", badVerdict]);

      expect(result.exitCode).toBe(2);
      expect(result.stdout).toEqual([]);
      expect(JSON.parse(result.stderr[0] ?? "{}")).toMatchObject({ error: "schema_invalid" });
    } finally {
      await rm(sourceDir, { recursive: true, force: true });
    }
  });
});

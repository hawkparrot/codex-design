#!/usr/bin/env node
import { readFile } from "node:fs/promises";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { CodexDesignError } from "./errors.js";
import { readJson } from "./fs.js";
import { assertProjectReady, initializeProject, type InitializeOptions } from "./project.js";
import { applyOperation } from "./operations.js";
import { renderProject } from "./renderer.js";
import { verifyProject } from "./verifier.js";
import { publishDesignGate } from "./design-gate.js";
import { validateDesign } from "./schema.js";
import type { Surface } from "./types.js";
import {
  addWebDirection,
  initializeWebWorkspace,
  reviseWebDirection,
  type DirectionInput,
} from "./workspace.js";
import { previewCheckProject } from "./preview-check.js";
import {
  createWorkspaceSnapshot,
  rollbackWorkspaceSnapshot,
} from "./workspace-operations.js";
import {
  startWorkbenchServer,
  type WorkbenchServer,
} from "./workbench-server.js";
import {
  findHealthyWorkbenchSession,
  removeWorkbenchSession,
  writeWorkbenchSession,
} from "./workbench-session.js";
import {
  applyCodexWorkspaceOperation,
  readCollaborationStatus,
  watchCollaborationStatus,
} from "./collaboration.js";

interface CliIo {
  stdout(line: string): void;
  stderr(line: string): void;
}

export interface CliRuntime {
  waitForWorkbenchClose?: (server: WorkbenchServer) => Promise<void>;
}

const defaultIo: CliIo = {
  stdout: (line) => process.stdout.write(`${line}\n`),
  stderr: (line) => process.stderr.write(`${line}\n`),
};

function parseSurface(value: string | undefined): Surface | undefined {
  if (value === undefined) return undefined;
  if (["web/app", "animation-demo", "deck/document", "hybrid"].includes(value)) {
    return value as Surface;
  }
  throw new CodexDesignError("schema_invalid", `Unknown surface: ${value}`);
}

function parseDirectionOption(value: string): DirectionInput {
  const [id, name, ...pathParts] = value.split(":");
  const sourceDir = pathParts.join(":");
  if (!id || !name || !sourceDir) {
    throw new CodexDesignError(
      "schema_invalid",
      "--direction must use <id>:<name>:<source-dir>",
    );
  }
  return { id, name, sourceDir };
}

async function waitForProcessSignal(): Promise<void> {
  await new Promise<void>((resolve) => {
    const finish = () => {
      process.off("SIGINT", finish);
      process.off("SIGTERM", finish);
      resolve();
    };
    process.once("SIGINT", finish);
    process.once("SIGTERM", finish);
  });
}

export async function runCli(
  argv: string[],
  io: CliIo = defaultIo,
  runtime: CliRuntime = {},
): Promise<number> {
  try {
    const command = argv[0];
    if (command === "status") {
      const jsonCount = argv.slice(1).filter((argument) => argument === "--json").length;
      if (jsonCount !== 1) {
        throw new CodexDesignError(
          "schema_invalid",
          "status requires exactly one project-dir and --json",
        );
      }
      const parsed = parseArgs({
        args: argv.slice(1),
        allowPositionals: true,
        options: { json: { type: "boolean" } },
      });
      if (parsed.positionals.length !== 1 || parsed.values.json !== true) {
        throw new CodexDesignError(
          "schema_invalid",
          "status requires exactly one project-dir and --json",
        );
      }
      const status = await readCollaborationStatus(parsed.positionals[0] as string);
      io.stdout(JSON.stringify({ command: "status", ...status }));
      return 0;
    }
    if (command === "watch") {
      const afterCount = argv.slice(1).filter(
        (argument) => argument === "--after-revision" || argument.startsWith("--after-revision="),
      ).length;
      const timeoutCount = argv.slice(1).filter(
        (argument) => argument === "--timeout" || argument.startsWith("--timeout="),
      ).length;
      if (afterCount !== 1 || timeoutCount !== 1) {
        throw new CodexDesignError(
          "schema_invalid",
          "watch requires exactly one project-dir, --after-revision <n>, and --timeout <ms>",
        );
      }
      const parsed = parseArgs({
        args: argv.slice(1),
        allowPositionals: true,
        options: {
          "after-revision": { type: "string" },
          timeout: { type: "string" },
        },
      });
      const after = parsed.values["after-revision"];
      const timeout = parsed.values.timeout;
      if (
        parsed.positionals.length !== 1
        || typeof after !== "string"
        || !/^\d+$/.test(after)
        || typeof timeout !== "string"
        || !/^\d+$/.test(timeout)
      ) {
        throw new CodexDesignError(
          "schema_invalid",
          "watch requires a non-negative revision and integer timeout",
        );
      }
      const afterRevision = Number(after);
      const timeoutMs = Number(timeout);
      if (!Number.isSafeInteger(afterRevision) || timeoutMs < 100 || timeoutMs > 60_000) {
        throw new CodexDesignError(
          "schema_invalid",
          "watch revision must be non-negative and timeout must be from 100 to 60000 milliseconds",
        );
      }
      for await (const event of watchCollaborationStatus(parsed.positionals[0] as string, {
        afterRevision,
        timeoutMs,
      })) {
        io.stdout(JSON.stringify({ command: "watch", ...event }));
      }
      return 0;
    }
    if (command === "workspace-op") {
      const operationCount = argv.slice(1).filter(
        (argument) => argument === "--operation" || argument.startsWith("--operation="),
      ).length;
      if (operationCount !== 1) {
        throw new CodexDesignError(
          "schema_invalid",
          "workspace-op requires exactly one project-dir and one --operation <file>",
        );
      }
      const parsed = parseArgs({
        args: argv.slice(1),
        allowPositionals: true,
        options: { operation: { type: "string" } },
      });
      if (parsed.positionals.length !== 1 || typeof parsed.values.operation !== "string") {
        throw new CodexDesignError(
          "schema_invalid",
          "workspace-op requires exactly one project-dir and one --operation <file>",
        );
      }
      const result = await applyCodexWorkspaceOperation(
        parsed.positionals[0] as string,
        await readJson(parsed.values.operation),
      );
      io.stdout(JSON.stringify({ command: "workspace-op", ...result }));
      return 0;
    }
    if (command === "add-direction") {
      const directionCount = argv.slice(1).filter(
        (argument) => argument === "--direction" || argument.startsWith("--direction="),
      ).length;
      const revisionCount = argv.slice(1).filter(
        (argument) => argument === "--base-revision" || argument.startsWith("--base-revision="),
      ).length;
      if (directionCount !== 1 || revisionCount !== 1) {
        throw new CodexDesignError(
          "schema_invalid",
          "add-direction requires exactly one project-dir, --direction <id>:<name>:<source-dir>, and --base-revision <n>",
        );
      }
      const parsed = parseArgs({
        args: argv.slice(1),
        allowPositionals: true,
        options: {
          direction: { type: "string" },
          "base-revision": { type: "string" },
        },
      });
      const rawRevision = parsed.values["base-revision"];
      if (
        parsed.positionals.length !== 1
        || typeof parsed.values.direction !== "string"
        || typeof rawRevision !== "string"
        || !/^\d+$/.test(rawRevision)
      ) {
        throw new CodexDesignError(
          "schema_invalid",
          "add-direction requires one project-dir, one direction, and a non-negative base revision",
        );
      }
      const baseRevision = Number(rawRevision);
      if (!Number.isSafeInteger(baseRevision)) {
        throw new CodexDesignError("schema_invalid", "add-direction base revision is invalid");
      }
      const direction = parseDirectionOption(parsed.values.direction);
      const result = await addWebDirection(parsed.positionals[0] as string, {
        ...direction,
        baseRevision,
      }, { actor: "codex" });
      io.stdout(JSON.stringify({ command: "add-direction", ...result }));
      return 0;
    }
    if (command === "revise-direction") {
      const directionCount = argv.slice(1).filter(
        (argument) => argument === "--direction" || argument.startsWith("--direction="),
      ).length;
      const sourceCount = argv.slice(1).filter(
        (argument) => argument === "--source-dir" || argument.startsWith("--source-dir="),
      ).length;
      const revisionCount = argv.slice(1).filter(
        (argument) => argument === "--base-revision" || argument.startsWith("--base-revision="),
      ).length;
      if (directionCount !== 1 || sourceCount !== 1 || revisionCount !== 1) {
        throw new CodexDesignError(
          "schema_invalid",
          "revise-direction requires exactly one project-dir, --direction <id>, --source-dir <dir>, and --base-revision <n>",
        );
      }
      const parsed = parseArgs({
        args: argv.slice(1),
        allowPositionals: true,
        options: {
          direction: { type: "string" },
          "source-dir": { type: "string" },
          "base-revision": { type: "string" },
        },
      });
      const rawRevision = parsed.values["base-revision"];
      if (
        parsed.positionals.length !== 1
        || typeof parsed.values.direction !== "string"
        || typeof parsed.values["source-dir"] !== "string"
        || typeof rawRevision !== "string"
        || !/^\d+$/.test(rawRevision)
      ) {
        throw new CodexDesignError(
          "schema_invalid",
          "revise-direction requires one project-dir, one direction, one source directory, and a non-negative base revision",
        );
      }
      const baseRevision = Number(rawRevision);
      if (!Number.isSafeInteger(baseRevision)) {
        throw new CodexDesignError("schema_invalid", "revise-direction base revision is invalid");
      }
      const result = await reviseWebDirection(parsed.positionals[0] as string, {
        directionId: parsed.values.direction,
        sourceDir: parsed.values["source-dir"],
        baseRevision,
      }, { actor: "codex" });
      io.stdout(JSON.stringify({ command: "revise-direction", ...result }));
      return 0;
    }
    if (command === "preview-check") {
      const projectDir = argv[1];
      if (!projectDir || argv.length !== 2) {
        throw new CodexDesignError("schema_invalid", "preview-check requires exactly one project-dir");
      }
      const result = await previewCheckProject(projectDir);
      io.stdout(JSON.stringify({ command: "preview-check", ...result }));
      return result.status === "pass" ? 0 : 1;
    }
    if (command === "workbench") {
      const portOptionCount = argv.slice(1).filter(
        (argument) => argument === "--port" || argument.startsWith("--port="),
      ).length;
      const presentOptionCount = argv.slice(1).filter((argument) => argument === "--present").length;
      if (portOptionCount > 1 || presentOptionCount > 1) {
        throw new CodexDesignError(
          "schema_invalid",
          "workbench accepts exactly one project-dir, at most one --port <0-65535>, and at most one --present",
        );
      }
      const parsed = parseArgs({
        args: argv.slice(1),
        allowPositionals: true,
        options: { port: { type: "string" }, present: { type: "boolean" } },
      });
      if (parsed.positionals.length !== 1) {
        throw new CodexDesignError(
          "schema_invalid",
          "workbench requires exactly one project-dir",
        );
      }
      const rawPort = parsed.values.port ?? "0";
      if (!/^\d+$/.test(rawPort)) {
        throw new CodexDesignError("schema_invalid", "workbench port must be an integer");
      }
      const port = Number(rawPort);
      if (!Number.isInteger(port) || port < 0 || port > 65_535) {
        throw new CodexDesignError("schema_invalid", "workbench port must be from 0 to 65535");
      }
      const projectDir = parsed.positionals[0] as string;
      if (parsed.values.present === true) {
        const existing = await findHealthyWorkbenchSession(projectDir);
        if (existing !== null) {
          const design = validateDesign(await readJson((await assertProjectReady(projectDir)).design));
          io.stdout(JSON.stringify({
            command: "workbench",
            present: true,
            reused: true,
            url: existing.url,
            project: design.meta.project,
            revision: design.meta.revision,
          }));
          return 0;
        }
      }
      const server = await startWorkbenchServer({ projectDir, port });
      const session = await writeWorkbenchSession(projectDir, {
        url: server.url,
        token: new URL(server.url).searchParams.get("token") ?? "",
      });
      try {
        const design = validateDesign(await readJson((await assertProjectReady(projectDir)).design));
        io.stdout(JSON.stringify({
          command: "workbench",
          present: parsed.values.present === true,
          reused: false,
          url: server.url,
          project: design.meta.project,
          revision: design.meta.revision,
        }));
        await (runtime.waitForWorkbenchClose ?? (async () => waitForProcessSignal()))(server);
      } finally {
        await server.close();
        await removeWorkbenchSession(projectDir, session.id);
      }
      return 0;
    }
    if (command === "snapshot") {
      const labelOptionCount = argv.slice(1).filter(
        (argument) => argument === "--label" || argument.startsWith("--label="),
      ).length;
      if (labelOptionCount !== 1) {
        throw new CodexDesignError(
          "schema_invalid",
          "snapshot requires exactly one project-dir and one --label <text>",
        );
      }
      const parsed = parseArgs({
        args: argv.slice(1),
        allowPositionals: true,
        options: { label: { type: "string" } },
      });
      if (parsed.positionals.length !== 1 || !parsed.values.label?.trim()) {
        throw new CodexDesignError(
          "schema_invalid",
          "snapshot requires exactly one project-dir and --label <text>",
        );
      }
      const result = await createWorkspaceSnapshot(
        parsed.positionals[0] as string,
        parsed.values.label.trim(),
      );
      io.stdout(JSON.stringify({ command: "snapshot", ...result }));
      return 0;
    }
    if (command === "rollback") {
      const snapshotOptionCount = argv.slice(1).filter(
        (argument) => argument === "--snapshot" || argument.startsWith("--snapshot="),
      ).length;
      if (snapshotOptionCount !== 1) {
        throw new CodexDesignError(
          "schema_invalid",
          "rollback requires exactly one project-dir and one --snapshot <id>",
        );
      }
      const parsed = parseArgs({
        args: argv.slice(1),
        allowPositionals: true,
        options: { snapshot: { type: "string" } },
      });
      if (parsed.positionals.length !== 1 || !parsed.values.snapshot) {
        throw new CodexDesignError(
          "schema_invalid",
          "rollback requires exactly one project-dir and --snapshot <id>",
        );
      }
      const result = await rollbackWorkspaceSnapshot(
        parsed.positionals[0] as string,
        parsed.values.snapshot,
      );
      io.stdout(JSON.stringify({ command: "rollback", ...result }));
      return 0;
    }
    if (command === "init-web") {
      const parsed = parseArgs({
        args: argv.slice(1),
        allowPositionals: true,
        options: {
          project: { type: "string" },
          request: { type: "string" },
          "request-file": { type: "string" },
          direction: { type: "string", multiple: true },
        },
      });
      if (parsed.positionals.length !== 1) {
        throw new CodexDesignError("schema_invalid", "init-web requires exactly one source-dir");
      }
      const sourceDir = parsed.positionals[0];
      const project = parsed.values.project;
      const rawRequest = parsed.values.request ?? (
        parsed.values["request-file"]
          ? await readFile(parsed.values["request-file"], "utf8")
          : undefined
      );
      const request = rawRequest?.trim();
      if (!sourceDir || !project || !request) {
        throw new CodexDesignError(
          "schema_invalid",
          "init-web requires source-dir, --project, and --request or --request-file",
        );
      }
      const directions = (parsed.values.direction ?? []).map(parseDirectionOption);
      const paths = await initializeWebWorkspace({
        sourceDir,
        project,
        request,
        directions: directions.length > 0
          ? directions
          : [{ id: "direction-a", name: "Direction A", sourceDir }],
      });
      const design = validateDesign(await readJson(paths.design));
      if (design.surface !== "web/app") {
        throw new CodexDesignError("schema_invalid", "init-web did not produce a web/app design");
      }
      io.stdout(JSON.stringify({
        command: "init-web",
        project: design.meta.project,
        revision: design.meta.revision,
        selectedDirectionId: design.workspace.selectedDirectionId,
        root: paths.root,
      }));
      return 0;
    }
    if (command === "verify") {
      const projectDir = argv[1];
      if (!projectDir || argv.length > 2) {
        throw new CodexDesignError("schema_invalid", "verify requires exactly one project-dir");
      }
      const report = await verifyProject(projectDir);
      io.stdout(JSON.stringify({
        command: "verify",
        status: report.status,
        revision: report.projectRevision,
        blocking: report.blocking.length,
      }));
      return report.status === "pass" ? 0 : 1;
    }
    if (command === "design-gate") {
      const verdictOptionCount = argv.slice(1).filter(
        (argument) => argument === "--verdict" || argument.startsWith("--verdict="),
      ).length;
      if (verdictOptionCount !== 1) {
        throw new CodexDesignError(
          "schema_invalid",
          "design-gate requires exactly one project-dir and one --verdict <file>",
        );
      }
      const parsed = parseArgs({
        args: argv.slice(1),
        allowPositionals: true,
        options: { verdict: { type: "string" } },
      });
      if (parsed.positionals.length !== 1 || typeof parsed.values.verdict !== "string") {
        throw new CodexDesignError(
          "schema_invalid",
          "design-gate requires exactly one project-dir and one --verdict <file>",
        );
      }
      const projectDir = parsed.positionals[0] as string;
      const verdictFile = parsed.values.verdict as string;
      const result = await publishDesignGate(projectDir, await readJson(verdictFile));
      io.stdout(JSON.stringify({
        command: "design-gate",
        status: result.gate.status,
        revision: result.gate.project_revision,
        artifactHash: result.gate.artifact_hash,
        reportHash: result.gate.report_hash,
        evidenceDigest: result.gate.evidence_digest,
        gate: result.gate,
      }));
      return 0;
    }
    if (command === "patch") {
      const operationOptionCount = argv.slice(1).filter(
        (argument) => argument === "--operation" || argument.startsWith("--operation="),
      ).length;
      if (operationOptionCount !== 1) {
        throw new CodexDesignError(
          "schema_invalid",
          "patch requires exactly one project-dir and one --operation <file>",
        );
      }
      const parsed = parseArgs({
        args: argv.slice(1),
        allowPositionals: true,
        options: { operation: { type: "string" } },
      });
      if (parsed.positionals.length !== 1 || typeof parsed.values.operation !== "string") {
        throw new CodexDesignError(
          "schema_invalid",
          "patch requires exactly one project-dir and one --operation <file>",
        );
      }
      const projectDir = parsed.positionals[0] as string;
      const operationFile = parsed.values.operation as string;
      const result = await applyOperation(projectDir, await readJson(operationFile));
      io.stdout(JSON.stringify({ command: "patch", ...result }));
      return 0;
    }
    if (command === "render") {
      const projectDir = argv[1];
      if (!projectDir || argv.length > 2) {
        throw new CodexDesignError("schema_invalid", "render requires exactly one project-dir");
      }
      const result = await renderProject(projectDir);
      io.stdout(JSON.stringify({ command: "render", ...result }));
      return 0;
    }
    if (command !== "init") {
      throw new CodexDesignError("schema_invalid", "Usage: codex-design <init|init-web|status|watch|workspace-op|add-direction|revise-direction|preview-check|workbench|render|patch|snapshot|rollback|verify|design-gate> ...");
    }

    const parsed = parseArgs({
      args: argv.slice(1),
      allowPositionals: true,
      options: {
        project: { type: "string" },
        request: { type: "string" },
        "request-file": { type: "string" },
        surface: { type: "string" },
      },
    });
    if (parsed.positionals.length !== 1) {
      throw new CodexDesignError("schema_invalid", "init requires exactly one source-dir");
    }
    const sourceDir = parsed.positionals[0];
    const project = parsed.values.project;
    const rawRequest = parsed.values.request ?? (
      parsed.values["request-file"]
        ? await readFile(parsed.values["request-file"], "utf8")
        : undefined
    );
    const request = rawRequest?.trim();
    if (!sourceDir || !project || !request) {
      throw new CodexDesignError(
        "schema_invalid",
        "init requires source-dir, --project, and --request or --request-file",
      );
    }

    const surface = parseSurface(parsed.values.surface);
    const initializeOptions: InitializeOptions = { sourceDir, project, request };
    if (surface !== undefined) initializeOptions.surface = surface;
    const paths = await initializeProject(initializeOptions);
    const design = validateDesign(await readJson(paths.design));
    io.stdout(JSON.stringify({
      command: "init",
      project: design.meta.project,
      revision: design.meta.revision,
      root: paths.root,
    }));
    return 0;
  } catch (error) {
    const normalized = error instanceof CodexDesignError
      ? error
      : new CodexDesignError(
        "schema_invalid",
        error instanceof Error ? error.message : String(error),
      );
    io.stderr(JSON.stringify({ error: normalized.code, message: normalized.message }));
    return normalized.exitCode;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exitCode = await runCli(process.argv.slice(2));
}

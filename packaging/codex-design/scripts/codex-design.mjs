#!/usr/bin/env node

import { spawn } from "node:child_process";
import { access, readFile } from "node:fs/promises";
import path from "node:path";
import process from "node:process";
import { fileURLToPath, pathToFileURL } from "node:url";

const pluginRoot = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "..",
);
const runtimeRoot = path.join(pluginRoot, "runtime");
const cliPath = path.join(runtimeRoot, "dist/cli.js");
const playwrightCliPath = path.join(
  runtimeRoot,
  "node_modules/playwright/cli.js",
);

function parseNodeVersion(version) {
  const match = /^v?(\d+)\.(\d+)\.(\d+)/.exec(version);
  if (!match) {
    return null;
  }
  return match.slice(1).map(Number);
}

function nodeVersionSupported(version) {
  const parsed = parseNodeVersion(version);
  if (!parsed) {
    return false;
  }
  const [major, minor] = parsed;
  return major > 20 || (major === 20 && minor >= 19);
}

async function pathExists(targetPath) {
  try {
    await access(targetPath);
    return true;
  } catch {
    return false;
  }
}

function runNode(scriptPath, args) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [scriptPath, ...args], {
      cwd: process.cwd(),
      env: process.env,
      stdio: "inherit",
    });
    child.once("error", reject);
    child.once("exit", (code, signal) => {
      if (signal) {
        process.kill(process.pid, signal);
        return;
      }
      resolve(code ?? 1);
    });
  });
}

async function printDoctor() {
  const runtimePackagePath = path.join(runtimeRoot, "package.json");
  const runtimePackage = JSON.parse(
    await readFile(runtimePackagePath, "utf8"),
  );
  let browserExecutable = null;
  let browserReady = false;
  try {
    const playwrightModule = await import(
      pathToFileURL(
        path.join(runtimeRoot, "node_modules/@playwright/test/index.mjs"),
      ).href
    );
    browserExecutable = playwrightModule.chromium.executablePath();
    browserReady = await pathExists(browserExecutable);
  } catch {
    browserReady = false;
  }

  process.stdout.write(
    `${JSON.stringify({
      status:
        nodeVersionSupported(process.version) &&
        (await pathExists(cliPath)) &&
        browserReady
          ? "ready"
          : "needs-setup",
      pluginRoot,
      runtimeVersion: runtimePackage.version,
      node: {
        version: process.version,
        supported: nodeVersionSupported(process.version),
      },
      cli: {
        path: cliPath,
        ready: await pathExists(cliPath),
      },
      browser: {
        executable: browserExecutable,
        ready: browserReady,
        installCommand:
          '"<node>" "<plugin-root>/scripts/codex-design.mjs" install-browser',
      },
    })}\n`,
  );
}

function printHelp() {
  process.stdout.write(`Codex Design packaged runtime

Usage:
  codex-design init <source-dir> --project <slug> --surface animation-demo --request <text>
  codex-design init-web <target-dir> --project <slug> --request <text> --direction <id:name:path>
  codex-design status <project-dir> --json
  codex-design render <project-dir>
  codex-design preview-check <project-dir>
  codex-design workbench <project-dir> --port 0
  codex-design workspace-op <project-dir> --operation <operation.json>
  codex-design add-direction <project-dir> --direction <id:name:path>
  codex-design patch <project-dir> --operation <operation.json>
  codex-design verify <project-dir>
  codex-design design-gate <project-dir> --verdict <verdict.json>

Plugin helpers:
  codex-design doctor
  codex-design install-browser
`);
}

async function main() {
  if (!nodeVersionSupported(process.version)) {
    throw new Error(
      `Codex Design requires Node.js >=20.19.0; received ${process.version}`,
    );
  }

  const args = process.argv.slice(2);
  if (args.length === 0 || args[0] === "--help" || args[0] === "-h") {
    printHelp();
    return 0;
  }
  if (args[0] === "doctor") {
    await printDoctor();
    return 0;
  }
  if (args[0] === "install-browser") {
    if (!(await pathExists(playwrightCliPath))) {
      throw new Error("The packaged Playwright CLI is missing.");
    }
    return runNode(playwrightCliPath, ["install", "chromium"]);
  }
  if (!(await pathExists(cliPath))) {
    throw new Error(`The packaged Codex Design CLI is missing: ${cliPath}`);
  }
  return runNode(cliPath, args);
}

try {
  const code = await main();
  process.exitCode = code;
} catch (error) {
  const message = error instanceof Error ? error.message : String(error);
  process.stderr.write(`${message}\n`);
  process.exitCode = 1;
}

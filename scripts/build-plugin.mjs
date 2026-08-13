#!/usr/bin/env node

import { createHash } from "node:crypto";
import { spawn } from "node:child_process";
import {
  chmod,
  cp,
  mkdir,
  readFile,
  realpath,
  readdir,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

const scriptPath = fileURLToPath(import.meta.url);
const repoRoot = path.resolve(path.dirname(scriptPath), "..");
const packagingRoot = path.join(repoRoot, "packaging/codex-design");
const canonicalSkillRoot = path.join(
  repoRoot,
  ".agents/skills/codex-design",
);
const runtimeDependencyRoots = [
  "ajv",
  "parse5",
  "postcss",
  "postcss-value-parser",
  "srcset",
  "@playwright/test",
];

function parseArguments(args) {
  let output = path.join(repoRoot, "release");
  let archive = true;
  for (let index = 0; index < args.length; index += 1) {
    const argument = args[index];
    if (argument === "--output") {
      const value = args[index + 1];
      if (!value) {
        throw new Error("--output requires a path");
      }
      output = path.resolve(value);
      index += 1;
      continue;
    }
    if (argument === "--no-archive") {
      archive = false;
      continue;
    }
    throw new Error(`Unknown argument: ${argument}`);
  }
  if (output === repoRoot || output === path.parse(output).root) {
    throw new Error("Refusing to use a broad output directory.");
  }
  return { output, archive };
}

async function run(command, args, options = {}) {
  await new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      ...options,
      stdio: ["ignore", "ignore", "inherit"],
    });
    child.once("error", reject);
    child.once("exit", (code) => {
      if (code === 0) {
        resolve();
      } else {
        reject(new Error(`${command} exited with code ${code ?? "unknown"}`));
      }
    });
  });
}

async function copyFileTree(source, destination) {
  await cp(source, destination, {
    recursive: true,
    dereference: true,
    errorOnExist: false,
    force: true,
  });
}

async function writeVersionedDocument(source, destination, version) {
  const document = await readFile(source, "utf8");
  await writeFile(
    destination,
    document.replaceAll("{{VERSION}}", version),
    "utf8",
  );
}

function portableSkillText(source) {
  const runtimeIntro = `## Installed plugin runtime

The absolute path shown for this skill ends in
\`/skills/codex-design/SKILL.md\`. Remove that suffix to determine
\`<plugin-root>\`. In the commands below, \`<node>\` means a Node.js
\`>=20.19.0\` executable. Use \`node\` from PATH when available; otherwise use
the Node.js executable returned by Codex's workspace dependency loader.
\`<python>\` likewise means a Python 3 executable from PATH or that loader.

Run \`"<node>" "<plugin-root>/scripts/codex-design.mjs" doctor\` before the
first project. If only the Playwright-managed Chromium executable is missing,
install it explicitly with \`install-browser\`; do not launch Google Chrome or
the system browser.
`;
  return source
    .replace(
      "# Codex Design\n",
      `# Codex Design\n\n${runtimeIntro}\n`,
    )
    .replaceAll(
      "npm run codex-design -- ",
      '"<node>" "<plugin-root>/scripts/codex-design.mjs" ',
    )
    .replaceAll(
      ".agents/skills/codex-design",
      "<plugin-root>/skills/codex-design",
    )
    .replaceAll(
      "python3 <plugin-root>/skills/codex-design/scripts/design_lint.py",
      '"<python>" "<plugin-root>/skills/codex-design/scripts/design_lint.py"',
    );
}

async function copyPortableSkill(pluginRoot) {
  const destinationRoot = path.join(pluginRoot, "skills/codex-design");
  await copyFileTree(canonicalSkillRoot, destinationRoot);
  const pendingDirectories = [destinationRoot];
  while (pendingDirectories.length > 0) {
    const directory = pendingDirectories.pop();
    if (!directory) {
      continue;
    }
    for (const entry of await readdir(directory, { withFileTypes: true })) {
      const entryPath = path.join(directory, entry.name);
      if (entry.isDirectory()) {
        pendingDirectories.push(entryPath);
      } else if (entry.isFile() && entry.name.endsWith(".md")) {
        const source = await readFile(entryPath, "utf8");
        await writeFile(entryPath, portableSkillText(source), "utf8");
      }
    }
  }
}

async function copyRuntimeDependency(
  dependencyName,
  runtimeNodeModules,
  copied,
) {
  if (copied.has(dependencyName)) {
    return;
  }
  const sourcePath = await realpath(
    path.join(repoRoot, "node_modules", dependencyName),
  );
  const packageJson = JSON.parse(
    await readFile(path.join(sourcePath, "package.json"), "utf8"),
  );
  copied.add(dependencyName);
  await copyFileTree(
    sourcePath,
    path.join(runtimeNodeModules, dependencyName),
  );
  for (const childName of Object.keys(packageJson.dependencies ?? {}).sort()) {
    await copyRuntimeDependency(childName, runtimeNodeModules, copied);
  }
}

async function createPlugin(pluginRoot, manifest) {
  await mkdir(path.join(pluginRoot, ".codex-plugin"), { recursive: true });
  await writeFile(
    path.join(pluginRoot, ".codex-plugin/plugin.json"),
    `${JSON.stringify(manifest, null, 2)}\n`,
    "utf8",
  );
  await writeVersionedDocument(
    path.join(packagingRoot, "README.md"),
    path.join(pluginRoot, "README.md"),
    manifest.version,
  );
  await writeVersionedDocument(
    path.join(packagingRoot, "INTRODUCTION.md"),
    path.join(pluginRoot, "INTRODUCTION.md"),
    manifest.version,
  );
  await copyFileTree(
    path.join(packagingRoot, "scripts"),
    path.join(pluginRoot, "scripts"),
  );
  await chmod(path.join(pluginRoot, "scripts/codex-design.mjs"), 0o755);
  await copyPortableSkill(pluginRoot);

  const runtimeRoot = path.join(pluginRoot, "runtime");
  await copyFileTree(path.join(repoRoot, "dist"), path.join(runtimeRoot, "dist"));
  await copyFileTree(
    path.join(repoRoot, "schemas"),
    path.join(runtimeRoot, "schemas"),
  );
  await copyFileTree(
    path.join(repoRoot, "workbench"),
    path.join(runtimeRoot, "workbench"),
  );
  await writeFile(
    path.join(runtimeRoot, "package.json"),
    `${JSON.stringify(
      {
        name: "@codex-design/runtime",
        version: manifest.version,
        private: true,
        type: "module",
        engines: { node: ">=20.19.0" },
      },
      null,
      2,
    )}\n`,
    "utf8",
  );
  const runtimeNodeModules = path.join(runtimeRoot, "node_modules");
  await mkdir(runtimeNodeModules, { recursive: true });
  const copied = new Set();
  for (const dependencyName of runtimeDependencyRoots) {
    await copyRuntimeDependency(
      dependencyName,
      runtimeNodeModules,
      copied,
    );
  }
  const thirdPartyRows = [];
  for (const dependencyName of [...copied].sort()) {
    const dependencyPackage = JSON.parse(
      await readFile(
        path.join(runtimeNodeModules, dependencyName, "package.json"),
        "utf8",
      ),
    );
    thirdPartyRows.push(
      `| ${dependencyPackage.name} | ${dependencyPackage.version} | ${dependencyPackage.license ?? "See package files"} |`,
    );
  }
  await writeFile(
    path.join(pluginRoot, "THIRD_PARTY_NOTICES.md"),
    `# Third-party packages

The packaged JavaScript runtime includes the following dependencies. Their
license texts remain inside the corresponding \`runtime/node_modules\` package
directories.

| Package | Version | License |
| --- | --- | --- |
${thirdPartyRows.join("\n")}
`,
    "utf8",
  );
}

async function archiveDirectory(output, directoryName, archivePath) {
  await rm(archivePath, { force: true });
  await run("zip", ["-qry", archivePath, directoryName], { cwd: output });
}

async function sha256(targetPath) {
  const hash = createHash("sha256");
  const handle = await import("node:fs").then(({ createReadStream }) =>
    createReadStream(targetPath),
  );
  await new Promise((resolve, reject) => {
    handle.on("data", (chunk) => hash.update(chunk));
    handle.once("error", reject);
    handle.once("end", resolve);
  });
  return hash.digest("hex");
}

async function directorySize(targetPath) {
  let bytes = 0;
  for (const entry of await readdir(targetPath, { withFileTypes: true })) {
    const entryPath = path.join(targetPath, entry.name);
    if (entry.isDirectory()) {
      bytes += await directorySize(entryPath);
    } else if (entry.isFile()) {
      bytes += (await stat(entryPath)).size;
    }
  }
  return bytes;
}

async function main() {
  const { output, archive } = parseArguments(process.argv.slice(2));
  const manifest = JSON.parse(
    await readFile(
      path.join(packagingRoot, ".codex-plugin/plugin.json"),
      "utf8",
    ),
  );
  const version = manifest.version;
  const pluginBundleName = `codex-design-plugin-${version}`;
  const marketplaceBundleName = `codex-design-marketplace-${version}`;
  const pluginBundleRoot = path.join(output, pluginBundleName);
  const pluginRoot = path.join(pluginBundleRoot, "codex-design");
  const marketplaceRoot = path.join(output, marketplaceBundleName);
  const marketplacePluginRoot = path.join(
    marketplaceRoot,
    "plugins/codex-design",
  );

  await mkdir(output, { recursive: true });
  await rm(pluginBundleRoot, { recursive: true, force: true });
  await rm(marketplaceRoot, { recursive: true, force: true });
  await createPlugin(pluginRoot, manifest);
  await mkdir(
    path.join(marketplaceRoot, ".agents/plugins"),
    { recursive: true },
  );
  await copyFileTree(pluginRoot, marketplacePluginRoot);
  await copyFileTree(
    path.join(packagingRoot, "marketplace.json"),
    path.join(marketplaceRoot, ".agents/plugins/marketplace.json"),
  );
  await writeVersionedDocument(
    path.join(packagingRoot, "README.md"),
    path.join(marketplaceRoot, "README.md"),
    version,
  );
  await writeVersionedDocument(
    path.join(packagingRoot, "INTRODUCTION.md"),
    path.join(marketplaceRoot, "INTRODUCTION.md"),
    version,
  );

  const result = {
    pluginRoot,
    marketplaceRoot,
    pluginBytes: await directorySize(pluginRoot),
    archives: [],
  };
  if (archive) {
    const pluginArchive = path.join(output, `${pluginBundleName}.zip`);
    const marketplaceArchive = path.join(
      output,
      `${marketplaceBundleName}.zip`,
    );
    await archiveDirectory(pluginBundleRoot, "codex-design", pluginArchive);
    await archiveDirectory(output, marketplaceBundleName, marketplaceArchive);
    const archiveEntries = [];
    for (const archivePath of [pluginArchive, marketplaceArchive]) {
      archiveEntries.push({
        path: archivePath,
        bytes: (await stat(archivePath)).size,
        sha256: await sha256(archivePath),
      });
    }
    result.archives = archiveEntries;
    await writeFile(
      path.join(output, "SHA256SUMS"),
      `${archiveEntries
        .map(
          (entry) =>
            `${entry.sha256}  ${path.basename(entry.path)}`,
        )
        .join("\n")}\n`,
      "utf8",
    );
  }

  process.stdout.write(`${JSON.stringify(result)}\n`);
}

main().catch((error) => {
  const message = error instanceof Error ? error.stack ?? error.message : String(error);
  process.stderr.write(`${message}\n`);
  process.exitCode = 1;
});

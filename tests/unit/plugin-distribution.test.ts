import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { afterEach, describe, expect, it } from "vitest";

const execFileAsync = promisify(execFile);
const repoRoot = path.resolve(import.meta.dirname, "../..");
const manifestPath = path.join(
  repoRoot,
  "packaging/codex-design/.codex-plugin/plugin.json",
);
const builderPath = path.join(repoRoot, "scripts/build-plugin.mjs");
const packagePath = path.join(repoRoot, "package.json");
const temporaryRoots: string[] = [];

afterEach(async () => {
  await Promise.all(
    temporaryRoots.splice(0).map((temporaryRoot) =>
      rm(temporaryRoot, { recursive: true, force: true }),
    ),
  );
});

describe("Codex plugin distribution", () => {
  it("declares an installable skills plugin with truthful product metadata", async () => {
    const manifest = JSON.parse(await readFile(manifestPath, "utf8")) as {
      name?: string;
      version?: string;
      skills?: string;
      interface?: {
        displayName?: string;
        capabilities?: string[];
        defaultPrompt?: string[];
      };
    };

    expect(manifest.name).toBe("codex-design");
    const packageContract = JSON.parse(await readFile(packagePath, "utf8")) as {
      version?: string;
    };

    expect(manifest.version).toBe("0.2.0");
    expect(packageContract.version).toBe(manifest.version);
    expect(manifest.skills).toBe("./skills/");
    expect(manifest.interface).toMatchObject({
      displayName: "Codex Design",
      capabilities: ["Interactive", "Read", "Write"],
    });
    expect(manifest.interface?.defaultPrompt).toHaveLength(3);
  });

  it("builds a self-contained plugin and marketplace without repository-only commands", async () => {
    const temporaryRoot = await mkdtemp(
      path.join(tmpdir(), "codex-design-plugin-test-"),
    );
    temporaryRoots.push(temporaryRoot);

    const { stdout } = await execFileAsync(
      process.execPath,
      [builderPath, "--output", temporaryRoot, "--no-archive"],
      { cwd: repoRoot },
    );
    const result = JSON.parse(stdout) as {
      pluginRoot: string;
      marketplaceRoot: string;
    };
    const packagedSkill = await readFile(
      path.join(result.pluginRoot, "skills/codex-design/SKILL.md"),
      "utf8",
    );
    const introduction = await readFile(
      path.join(result.pluginRoot, "INTRODUCTION.md"),
      "utf8",
    );
    const packagedReadme = await readFile(
      path.join(result.pluginRoot, "README.md"),
      "utf8",
    );
    const marketplace = JSON.parse(
      await readFile(
        path.join(result.marketplaceRoot, ".agents/plugins/marketplace.json"),
        "utf8",
      ),
    ) as {
      name?: string;
      plugins?: Array<{
        name?: string;
        source?: { path?: string };
      }>;
    };

    expect(packagedSkill).toContain("<plugin-root>/scripts/codex-design.mjs");
    expect(packagedSkill).not.toContain("npm run codex-design --");
    expect(packagedSkill).not.toContain(
      ".agents/skills/codex-design/scripts/design_lint.py",
    );
    for (const required of [
      "它是什么",
      "怎么安装",
      "怎么使用",
      "反馈",
      "可直接转发的推荐文案",
    ]) {
      expect(introduction).toContain(required);
    }
    expect(introduction).toContain("Codex Design 0.2.0");
    expect(introduction).not.toContain("{{VERSION}}");
    expect(packagedReadme).toContain("codex-design-marketplace-0.2.0.zip");
    expect(packagedReadme).not.toContain("{{VERSION}}");
    await expect(
      stat(path.join(result.pluginRoot, "runtime/dist/cli.js")),
    ).resolves.toBeDefined();
    await expect(
      stat(path.join(result.pluginRoot, "runtime/workbench/index.html")),
    ).resolves.toBeDefined();
    await expect(
      stat(path.join(result.pluginRoot, "runtime/node_modules/@playwright/test")),
    ).resolves.toBeDefined();
    expect(marketplace.name).toBe("codex-design-local");
    expect(marketplace.plugins?.[0]).toMatchObject({
      name: "codex-design",
      source: { path: "./plugins/codex-design" },
    });
  });

  it("runs the packaged deterministic CLI without the source repository", async () => {
    const temporaryRoot = await mkdtemp(
      path.join(tmpdir(), "codex-design-plugin-cli-"),
    );
    temporaryRoots.push(temporaryRoot);

    const { stdout } = await execFileAsync(
      process.execPath,
      [builderPath, "--output", temporaryRoot, "--no-archive"],
      { cwd: repoRoot },
    );
    const { pluginRoot } = JSON.parse(stdout) as { pluginRoot: string };
    const result = await execFileAsync(
      process.execPath,
      [path.join(pluginRoot, "scripts/codex-design.mjs"), "--help"],
      { cwd: temporaryRoot },
    );

    expect(result.stdout).toContain("codex-design init-web");
    expect(result.stdout).toContain("codex-design workbench");
    expect(result.stdout).toContain("codex-design verify");
  });
});

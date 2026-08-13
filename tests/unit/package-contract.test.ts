import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

interface PackageContract {
  engines?: {
    node?: string;
  };
  scripts?: Record<string, string>;
}

const packageContract = JSON.parse(
  readFileSync(new URL("../../package.json", import.meta.url), "utf8"),
) as PackageContract;

describe("package contract", () => {
  it("declares the minimum Node.js version supported by the pinned toolchain", () => {
    expect(packageContract.engines?.node).toBe(">=20.19.0");
  });

  it("runs browser-capable CLI commands from compiled JavaScript instead of tsx transforms", () => {
    expect(packageContract.scripts?.["codex-design"])
      .toBe("tsc -p tsconfig.json && node dist/cli.js");
    expect(packageContract.scripts?.["verify:example"])
      .toBe("tsc -p tsconfig.json && node dist/cli.js verify examples/animation-demo/.codex-design/demo");
  });

  it("builds the shareable Codex plugin only after compiling the runtime", () => {
    expect(packageContract.scripts?.["package:plugin"])
      .toBe("npm run build && node scripts/build-plugin.mjs");
  });
});

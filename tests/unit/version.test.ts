import { describe, expect, it } from "vitest";
import { CODEX_DESIGN_VERSION } from "../../src/version.js";
import { assertProtocolSchemaVersion } from "../../src/schema.js";

describe("toolchain", () => {
  it("exposes the protocol implementation version", () => {
    expect(CODEX_DESIGN_VERSION).toBe("0.1.0");
  });

  it("rejects a schema whose declared version drifts from the runtime", () => {
    expect(() =>
      assertProtocolSchemaVersion({
        properties: { schemaVersion: { const: "9.9.9" } },
      }, "drifted.schema.json"),
    ).toThrowError(/9\.9\.9.*0\.1\.0/);
  });
});

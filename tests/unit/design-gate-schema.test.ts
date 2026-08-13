import { describe, expect, it } from "vitest";
import { CodexDesignError } from "../../src/errors.js";
import { validateCurrentDesignGate, validateDesignGate } from "../../src/schema.js";
import {
  WEB_DESIGN_GATE_REGIONS,
  WEB_DESIGN_GATE_SCREENSHOTS,
  WEB_DESIGN_GATE_STATES_OR_BEATS,
} from "../../src/types.js";
import type { DesignGate, DesignGateVerdictInput } from "../../src/types.js";
import { CODEX_DESIGN_VERSION } from "../../src/version.js";

const screenshotPaths: DesignGateVerdictInput["evidence"]["screenshots"] = [
  "verification/screenshots/desktop-poster.png",
  "verification/screenshots/desktop-evidence.png",
  "verification/screenshots/desktop-fold.png",
  "verification/screenshots/desktop-final.png",
  "verification/screenshots/mobile-final.png",
  "verification/screenshots/material-report-sheet.png",
  "verification/screenshots/dense-report-summary.png",
  "verification/screenshots/reduced-motion.png",
];

function makeDesignGate(overrides: Partial<DesignGate> = {}): DesignGate {
  return {
    schema_version: CODEX_DESIGN_VERSION,
    project_revision: 1,
    artifact_hash: "a".repeat(64),
    report_hash: "b".repeat(64),
    evidence_digest: "c".repeat(64),
    status: "pass",
    blocking: [],
    warnings: [],
    evidence: {
      artifact: "canvas.html",
      viewports: ["1440x900", "390x844"],
      states_or_beats: ["poster", "evidence", "fold", "final", "pause", "replay", "reduced-motion"],
      regions: ["full-stage", "report.sheet", "report.summary"],
      screenshots: [...screenshotPaths],
      console: "clean",
      lint: "clean",
      reference_role: "none",
    },
    next_action: "export",
    ...overrides,
  };
}

describe("design-gate protocol", () => {
  it("accepts a revision- and hash-bound pass verdict with the exact V1 evidence paths", () => {
    const gate = validateDesignGate(makeDesignGate());

    expect(gate.project_revision).toBe(1);
    expect(gate.artifact_hash).toHaveLength(64);
    expect(gate.report_hash).toHaveLength(64);
    expect(gate.evidence_digest).toHaveLength(64);
    expect(gate.status).toBe("pass");
    expect(gate.blocking).toEqual([]);
    expect(gate.evidence.artifact).toBe("canvas.html");
    expect(gate.evidence.screenshots).toEqual(screenshotPaths);
    expect(gate.next_action).toBe("export");
  });

  it("reads exact legacy 11/12 and current 20/22 web gates but writes current only", () => {
    const current = {
      ...makeDesignGate(),
      evidence: {
        artifact: "canvas.html",
        viewports: ["1440x900", "390x844"],
        states_or_beats: [...WEB_DESIGN_GATE_STATES_OR_BEATS],
        regions: [...WEB_DESIGN_GATE_REGIONS],
        screenshots: [...WEB_DESIGN_GATE_SCREENSHOTS],
        console: "clean",
        lint: "clean",
        reference_role: "none",
      },
    };
    const legacy = structuredClone(current);
    legacy.evidence.states_or_beats = legacy.evidence.states_or_beats.slice(0, 11) as typeof legacy.evidence.states_or_beats;
    legacy.evidence.screenshots = legacy.evidence.screenshots.slice(0, 12) as typeof legacy.evidence.screenshots;
    const mixed = structuredClone(current);
    mixed.evidence.states_or_beats = mixed.evidence.states_or_beats.slice(0, 11) as typeof mixed.evidence.states_or_beats;

    expect(validateDesignGate(legacy)).toEqual(legacy);
    expect(validateDesignGate(current)).toEqual(current);
    expect(() => validateDesignGate(mixed)).toThrowError(CodexDesignError);
    expect(() => validateCurrentDesignGate(legacy)).toThrowError(CodexDesignError);
    expect(validateCurrentDesignGate(current)).toEqual(current);
  });

  it.each([
    ["a negative project revision", { project_revision: -1 }],
    ["an uppercase artifact hash", { artifact_hash: "A".repeat(64) }],
    ["a short report hash", { report_hash: "b".repeat(63) }],
    ["a non-hex evidence digest", { evidence_digest: "z".repeat(64) }],
    ["a non-pass status", { status: "fixable" }],
    ["a blocking finding", { blocking: [{ gate: "layout", target: "report.sheet", issue: "clips", fix: "resize" }] }],
    ["a non-export next action", { next_action: "patch" }],
    ["a drifted schema version", { schema_version: "9.9.9" }],
  ])("rejects %s", (_label, overrides) => {
    expect(() => validateDesignGate({ ...makeDesignGate(), ...overrides })).toThrowError(
      CodexDesignError,
    );
  });

  it("rejects substituted, missing, duplicated, or reordered screenshot evidence paths", () => {
    const substituted: string[] = [...screenshotPaths];
    substituted[0] = "../../desktop-poster.png";

    const missing = screenshotPaths.slice(0, -1);
    const duplicated = [...screenshotPaths.slice(0, -1), screenshotPaths[6]];
    const reordered = [...screenshotPaths];
    [reordered[0], reordered[1]] = [reordered[1], reordered[0]];

    for (const screenshots of [substituted, missing, duplicated, reordered]) {
      const gate = makeDesignGate();
      expect(() => validateDesignGate({
        ...gate,
        evidence: { ...gate.evidence, screenshots },
      })).toThrowError(CodexDesignError);
    }
  });

  it.each([
    ["desktop viewport", "viewports", "1440x900"],
    ["pause state", "states_or_beats", "pause"],
    ["material region", "regions", "report.sheet"],
  ] as const)("rejects a verdict missing the %s", (_label, field, missing) => {
    const gate = makeDesignGate();
    expect(() => validateDesignGate({
      ...gate,
      evidence: {
        ...gate.evidence,
        [field]: gate.evidence[field].filter((entry) => entry !== missing),
      },
    })).toThrowError(CodexDesignError);
  });

  it.each([
    ["unchecked console", { console: "not-checked" }],
    ["lint findings", { lint: "findings" }],
    ["an external artifact path", { artifact: "/tmp/canvas.html" }],
  ])("rejects %s", (_label, evidenceOverrides) => {
    const gate = makeDesignGate();
    expect(() => validateDesignGate({
      ...gate,
      evidence: { ...gate.evidence, ...evidenceOverrides },
    })).toThrowError(CodexDesignError);
  });

  it("rejects undeclared root properties", () => {
    expect(() => validateDesignGate({ ...makeDesignGate(), verdict: "pass" })).toThrowError(
      CodexDesignError,
    );
  });
});

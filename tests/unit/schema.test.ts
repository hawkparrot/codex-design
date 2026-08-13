import { readFileSync } from "node:fs";
import { Ajv2020 } from "ajv/dist/2020.js";
import { describe, expect, it } from "vitest";
import { CodexDesignError } from "../../src/errors.js";
import {
  validateCurrentVerificationReport,
  validateDesign,
  validateOperation,
  validateVerificationReport,
} from "../../src/schema.js";
import { CODEX_DESIGN_VERSION } from "../../src/version.js";
import {
  DESIGN_GATE_VIEWPORTS,
  WEB_DESIGN_GATE_REGIONS,
  WEB_DESIGN_GATE_SCREENSHOTS,
  WEB_DESIGN_GATE_STATES_OR_BEATS,
} from "../../src/types.js";
import { makeDesign, makeOperation, makeReport } from "../helpers/factories.js";

const WORKSPACE_HASH = "a".repeat(64);

function compilePersistentDesignSchema() {
  const workspaceSchema = JSON.parse(readFileSync(
    new URL("../../schemas/workspace.schema.json", import.meta.url),
    "utf8",
  )) as object;
  const designSchema = JSON.parse(readFileSync(
    new URL("../../schemas/design-cxd.schema.json", import.meta.url),
    "utf8",
  )) as object;
  const ajv = new Ajv2020({ allErrors: true, strict: true });
  ajv.addSchema(workspaceSchema);
  return ajv.compile(designSchema);
}

function makeWebDesign(): unknown {
  const { animation: _animation, ...base } = makeDesign();
  return {
    ...base,
    surface: "web/app",
    workspace: {
      workspaceVersion: 2,
      selectedDirectionId: "direction-a",
      directions: [{
        id: "direction-a",
        name: "Signal Chamber",
        status: "selected",
        sourcePath: "directions/direction-a/source/index.html",
        sourceHash: WORKSPACE_HASH,
        artifactPath: "directions/direction-a/canvas.html",
        artifactHash: WORKSPACE_HASH,
        revision: 0,
        adjustments: {},
      }],
      comments: [],
      snapshots: [],
      generation: { status: "idle" },
    },
  };
}

describe("protocol schemas", () => {
  it("keeps the persistent workspace schema union closed", () => {
    const validatePersistentDesign = compilePersistentDesignSchema();
    const current = makeWebDesign() as { workspace: Record<string, unknown> };
    expect(validatePersistentDesign(current)).toBe(true);

    expect(validatePersistentDesign({ ...current, workspace: {} })).toBe(false);
    expect(validatePersistentDesign({
      ...current,
      workspace: {
        ...current.workspace,
        comments: [{
          id: "comment-open",
          directionId: "direction-a",
          target: {
            bbox: { x: 0.1, y: 0.2, width: 0.5, height: 0.25 },
            viewport: "desktop",
          },
          text: "Legacy-only status in a current workspace",
          proposedAdjustments: [],
          status: "open",
          createdAt: "2026-07-16T00:00:00.000Z",
        }],
      },
    })).toBe(false);
    expect(validatePersistentDesign({
      ...current,
      workspace: {
        ...current.workspace,
        comments: [{
          id: "comment-pending-with-claim",
          directionId: "direction-a",
          target: {
            bbox: { x: 0.1, y: 0.2, width: 0.5, height: 0.25 },
            viewport: "desktop",
          },
          text: "Pending cannot retain a processing claim",
          proposedAdjustments: [],
          status: "pending",
          claim: {
            id: "watcher-1",
            claimedAt: "2026-07-20T00:00:00.000Z",
            expiresAt: "2026-07-20T00:05:00.000Z",
          },
          createdAt: "2026-07-16T00:00:00.000Z",
        }],
      },
    })).toBe(false);

    const legacy = structuredClone(current);
    delete legacy.workspace.workspaceVersion;
    legacy.workspace.comments = [{
      id: "comment-open",
      directionId: "direction-a",
      target: {
        bbox: { x: 0.1, y: 0.2, width: 0.5, height: 0.25 },
        viewport: "desktop",
      },
      text: "Readable legacy feedback",
      proposedAdjustments: [],
      status: "open",
      createdAt: "2026-07-16T00:00:00.000Z",
    }];
    expect(validatePersistentDesign(legacy)).toBe(true);
  });

  it("accepts the canonical design, operation, and report", () => {
    expect(validateDesign(makeDesign()).meta.revision).toBe(0);
    expect(validateOperation(makeOperation(), { persistent: true }).baseRevision).toBe(0);
    expect(validateVerificationReport(makeReport()).status).toBe("pass");
  });

  it("rejects a design without a state revision", () => {
    const design = makeDesign() as unknown as { meta: Record<string, unknown> };
    delete design.meta.revision;
    expect(() => validateDesign(design)).toThrowError(CodexDesignError);
  });

  it("requires baseRevision for persistent operations", () => {
    const operation = makeOperation();
    delete operation.baseRevision;
    expect(() => validateOperation(operation, { persistent: true })).toThrowError(
      "Persistent operations require baseRevision",
    );
  });

  it("rejects a string timing value", () => {
    const operation = makeOperation({ op: "setTiming", path: "durationMs", value: "slow" });
    expect(() => validateOperation(operation, { persistent: true })).toThrowError(
      /failed schema validation/,
    );
  });

  it.each([
    ["timeMs", 0],
    ["durationMs", 1],
  ] as const)("accepts a valid %s timing operation", (path, value) => {
    expect(validateOperation(
      makeOperation({ op: "setTiming", path, value }),
      { persistent: true },
    ).value).toBe(value);
  });

  it("rejects a zero duration timing operation", () => {
    expect(() => validateOperation(
      makeOperation({ op: "setTiming", path: "durationMs", value: 0 }),
      { persistent: true },
    )).toThrowError(CodexDesignError);
  });

  it.each(["setText", "setClass"] as const)("rejects an irrelevant path on %s", (op) => {
    expect(() => validateOperation(
      makeOperation({ op, path: "durationMs" }),
      { persistent: true },
    )).toThrowError(CodexDesignError);
  });

  it("rejects path-like operation ids", () => {
    expect(() => validateOperation(makeOperation({ id: "../../escape" }), { persistent: true })).toThrowError(
      /failed schema validation/,
    );
  });

  it("rejects path-like applied operation keys", () => {
    const design = makeDesign();
    design.meta.appliedOperations["../../escape"] = {
      payloadHash: "a".repeat(64),
      resultRevision: 1,
    };

    expect(() => validateDesign(design)).toThrowError(CodexDesignError);
  });

  it.each([
    [
      "blocking findings",
      { blocking: [{ gate: "layout", target: "report.sheet", issue: "clips", fix: "resize" }] },
    ],
    ["unchecked console", { evidence: { ...makeReport().evidence, console: "not-checked" } }],
    ["unchecked lint", { evidence: { ...makeReport().evidence, lint: "not-checked" } }],
    ["a non-export next action", { nextAction: "patch" }],
  ] as const)("rejects a pass report with %s", (_label, overrides) => {
    expect(() => validateVerificationReport(makeReport(overrides))).toThrowError(CodexDesignError);
  });

  it.each([
    ["1440x900", "viewports"],
    ["390x844", "viewports"],
    ["poster", "statesOrBeats"],
    ["evidence", "statesOrBeats"],
    ["fold", "statesOrBeats"],
    ["final", "statesOrBeats"],
    ["pause", "statesOrBeats"],
    ["replay", "statesOrBeats"],
    ["reduced-motion", "statesOrBeats"],
    ["full-stage", "regions"],
    ["report.sheet", "regions"],
    ["report.summary", "regions"],
  ] as const)("rejects a pass report missing required %s evidence", (required, field) => {
    const evidence = makeReport().evidence;
    const report = makeReport({
      evidence: {
        ...evidence,
        [field]: evidence[field].filter((entry) => entry !== required),
      },
    });

    expect(() => validateVerificationReport(report)).toThrowError(CodexDesignError);
  });

  it.each([
    "desktop-poster",
    "desktop-evidence",
    "desktop-fold",
    "desktop-final",
    "mobile-final",
    "material-report-sheet",
    "dense-report-summary",
    "reduced-motion",
  ])(
    "rejects a pass report missing the %s screenshot",
    (missing) => {
      const evidence = makeReport().evidence;
      const report = makeReport({
        evidence: {
          ...evidence,
          screenshots: evidence.screenshots.filter((path) => !path.includes(missing)),
        },
      });

      expect(() => validateVerificationReport(report)).toThrowError(CodexDesignError);
    },
  );

  it("requires the report to declare the V1 animation-demo surface", () => {
    const withSurface = { ...makeReport(), surface: "animation-demo" as const };
    expect(validateVerificationReport(withSurface).surface).toBe("animation-demo");

    const { surface: _surface, ...missingSurface } = withSurface;
    expect(() => validateVerificationReport(missingSurface)).toThrowError(CodexDesignError);
  });

  it("accepts pass reports for the V2 web/app contract and rejects unsupported surfaces", () => {
    const webReport = makeReport({
      surface: "web/app",
      evidence: {
        artifact: "canvas.html",
        viewports: [...DESIGN_GATE_VIEWPORTS],
        statesOrBeats: [...WEB_DESIGN_GATE_STATES_OR_BEATS],
        regions: [...WEB_DESIGN_GATE_REGIONS],
        screenshots: [...WEB_DESIGN_GATE_SCREENSHOTS],
        console: "clean",
        lint: "clean",
        referenceRole: "none",
      },
    });
    expect(validateVerificationReport(webReport).surface)
      .toBe("web/app");
    expect(() => validateVerificationReport({ ...makeReport(), surface: "deck/document" }))
      .toThrowError(CodexDesignError);
  });

  it("reads only exact legacy 11/12 or current 20/22 web evidence", () => {
    const current = makeReport({
      surface: "web/app",
      evidence: {
        artifact: "canvas.html",
        viewports: [...DESIGN_GATE_VIEWPORTS],
        statesOrBeats: [...WEB_DESIGN_GATE_STATES_OR_BEATS],
        regions: [...WEB_DESIGN_GATE_REGIONS],
        screenshots: [...WEB_DESIGN_GATE_SCREENSHOTS],
        console: "clean",
        lint: "clean",
        referenceRole: "none",
      },
    });
    const legacy = structuredClone(current);
    legacy.evidence.statesOrBeats = legacy.evidence.statesOrBeats.slice(0, 11);
    legacy.evidence.screenshots = legacy.evidence.screenshots.slice(0, 12);
    const mixed = structuredClone(current);
    mixed.evidence.statesOrBeats = mixed.evidence.statesOrBeats.slice(0, 11);

    expect(validateVerificationReport(legacy)).toEqual(legacy);
    expect(validateVerificationReport(current)).toEqual(current);
    expect(() => validateVerificationReport(mixed)).toThrowError(CodexDesignError);
    expect(() => validateCurrentVerificationReport(legacy)).toThrowError(CodexDesignError);
    expect(validateCurrentVerificationReport(current)).toEqual(current);
  });

  it("accepts a not-run web/app report before the V2 verifier runs", () => {
    const report = makeReport({
      surface: "web/app",
      status: "not-run",
      evidence: {
        artifact: "directions/direction-a/canvas.html",
        viewports: [],
        statesOrBeats: [],
        regions: [],
        screenshots: [],
        console: "not-checked",
        lint: "not-checked",
        referenceRole: "none",
      },
      nextAction: "patch",
    });
    expect(validateVerificationReport(report).surface).toBe("web/app");
  });

  it("keeps non-pass reports permissive", () => {
    expect(() =>
      validateVerificationReport(makeReport({
        status: "fixable",
        blocking: [{ gate: "layout", target: "report.sheet", issue: "clips", fix: "resize" }],
        evidence: {
          artifact: "canvas.html",
          viewports: [],
          statesOrBeats: [],
          regions: [],
          screenshots: [],
          console: "not-checked",
          lint: "not-checked",
          referenceRole: "none",
        },
        nextAction: "patch",
      }))).not.toThrow();
  });

  it("requires a valid editable workspace for web/app designs", () => {
    expect(validateDesign(makeWebDesign()).surface).toBe("web/app");

    const withoutWorkspace = makeWebDesign() as Record<string, unknown>;
    delete withoutWorkspace.workspace;
    expect(() => validateDesign(withoutWorkspace)).toThrowError(CodexDesignError);

    const missingSelection = makeWebDesign() as {
      workspace: { selectedDirectionId: string };
    };
    missingSelection.workspace.selectedDirectionId = "direction-missing";
    expect(() => validateDesign(missingSelection)).toThrowError(/selected direction/i);
  });

  it("normalizes legacy web feedback without mutating the publication object", () => {
    const current = makeWebDesign() as {
      meta: { revision: number };
      workspace: Record<string, unknown> & {
        directions: Array<Record<string, unknown>>;
      };
    };
    delete current.workspace.workspaceVersion;
    current.workspace.approvedDirectionId = "direction-a";
    current.workspace.directions[0]!.status = "approved";
    current.workspace.comments = [{
      id: "comment-legacy",
      directionId: "direction-a",
      target: {
        nodeId: "hero.title",
        bbox: { x: 0.1, y: 0.2, width: 0.5, height: 0.25 },
        viewport: "desktop",
      },
      text: "Legacy note",
      proposedAdjustments: [],
      status: "open",
      createdAt: "2026-07-16T00:00:00.000Z",
    }];
    current.meta.revision = 7;
    const before = structuredClone(current);

    const design = validateDesign(current);

    expect(design.workspace).toMatchObject({
      workspaceVersion: 2,
      directions: [expect.objectContaining({ id: "direction-a", status: "selected" })],
      comments: [{ status: "pending" }],
    });
    expect(design.workspace).not.toHaveProperty("approvedDirectionId");
    expect(current).toEqual(before);
  });

  it.each([
    ["approval id does not exist", "direction-missing", "direction-a", ["approved"]],
    ["approval id differs from selected", "direction-b", "direction-a", ["selected", "approved"]],
    ["multiple approved directions", "direction-a", "direction-a", ["approved", "approved"]],
    ["approved direction is not selected", "direction-a", "direction-a", ["selected", "approved"]],
  ])("rejects contradictory persisted approval compatibility: %s", (
    _label,
    approvedDirectionId,
    selectedDirectionId,
    statuses,
  ) => {
    const design = makeWebDesign() as {
      workspace: Record<string, unknown> & { directions: Array<Record<string, unknown>> };
    };
    design.workspace.approvedDirectionId = approvedDirectionId;
    design.workspace.selectedDirectionId = selectedDirectionId;
    design.workspace.directions = statuses.map((status, index) => ({
      ...design.workspace.directions[0],
      id: index === 0 ? "direction-a" : "direction-b",
      name: index === 0 ? "Direction A" : "Direction B",
      status,
      sourcePath: `directions/direction-${index === 0 ? "a" : "b"}/source/index.html`,
      artifactPath: `directions/direction-${index === 0 ? "a" : "b"}/canvas.html`,
    }));

    expect(() => validateDesign(design)).toThrowError(
      expect.objectContaining({ code: "schema_invalid" }),
    );
  });

  it("rejects editable workspace state on the V1 animation surface", () => {
    expect(() => validateDesign({
      ...makeDesign(),
      workspace: (makeWebDesign() as { workspace: unknown }).workspace,
    })).toThrowError(CodexDesignError);
  });
});

describe("protocol version consumption", () => {
  it("accepts the current CODEX_DESIGN_VERSION in design and report schemaVersion", () => {
    expect(validateDesign(makeDesign()).meta.schemaVersion).toBe(CODEX_DESIGN_VERSION);
    expect(validateVerificationReport(makeReport()).schemaVersion).toBe(CODEX_DESIGN_VERSION);
  });

  it("rejects a design whose schemaVersion drifts from CODEX_DESIGN_VERSION", () => {
    expect(() =>
      validateDesign(
        makeDesign({ meta: { ...makeDesign().meta, schemaVersion: "0.0.0-drift" } }),
      ),
    ).toThrowError(CodexDesignError);
  });

  it("rejects a report whose schemaVersion drifts from CODEX_DESIGN_VERSION", () => {
    expect(() =>
      validateVerificationReport(makeReport({ schemaVersion: "0.0.0-drift" })),
    ).toThrowError(CodexDesignError);
  });
});

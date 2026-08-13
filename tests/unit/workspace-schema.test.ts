import { describe, expect, it } from "vitest";
import { CodexDesignError } from "../../src/errors.js";
import {
  validateGenerateRequest,
  validateCurrentWorkspace,
  validateNodeAdjustment,
  validateVerificationIntent,
  validateWorkspace,
  validateWorkspaceOperation,
  validateWorkspaceSnapshot,
} from "../../src/workspace-schema.js";
import type {
  CommentAnchor,
  EditableWorkspace,
  GenerateRequest,
  NodeAdjustment,
  VerificationIntent,
  WorkspaceSnapshotState,
} from "../../src/workspace-types.js";
import { CURRENT_WORKSPACE_VERSION } from "../../src/workspace-types.js";
import {
  migrateWorkspaceForMutation,
  normalizeWorkspaceForRead,
} from "../../src/workspace-migration.js";
import { CODEX_DESIGN_VERSION } from "../../src/version.js";

const HASH = "a".repeat(64);

function makeWorkspace(overrides: Partial<EditableWorkspace> = {}): EditableWorkspace {
  return {
    workspaceVersion: CURRENT_WORKSPACE_VERSION,
    selectedDirectionId: "direction-a",
    directions: [
      {
        id: "direction-a",
        name: "Signal Chamber",
        status: "selected",
        sourcePath: "directions/direction-a/source/index.html",
        sourceHash: HASH,
        artifactPath: "directions/direction-a/canvas.html",
        artifactHash: HASH,
        revision: 0,
        adjustments: {
          "hero.title": [
            { property: "fontSize", value: 82 },
            { property: "color", value: "#f05b36" },
          ],
        },
      },
    ],
    comments: [
      {
        id: "comment-001",
        directionId: "direction-a",
        target: {
          nodeId: "hero.title",
          bbox: { x: 0.1, y: 0.2, width: 0.5, height: 0.25 },
          viewport: "desktop",
        },
        text: "Delay the title until the field settles.",
        proposedAdjustments: [
          { property: "fontSize", value: 82 },
          { property: "letterSpacing", value: -3 },
        ],
        status: "pending",
        createdAt: "2026-07-16T00:00:00.000Z",
      },
    ],
    snapshots: [
      {
        id: "snapshot-001",
        directionId: "direction-a",
        label: "Initial direction",
        projectRevision: 0,
        directionRevision: 0,
        sourceHash: HASH,
        artifactHash: HASH,
        statePath: "snapshots/snapshot-001.json",
        stateHash: HASH,
        createdAt: "2026-07-16T00:00:00.000Z",
      },
    ],
    generation: { status: "idle" },
    ...overrides,
  };
}

function makeComment(overrides: Partial<CommentAnchor> = {}): CommentAnchor {
  return {
    ...makeWorkspace().comments[0]!,
    ...overrides,
  };
}

function makeGenerateRequest(overrides: Partial<GenerateRequest> = {}): GenerateRequest {
  return {
    schema: "codex-design.generate-request",
    schemaVersion: CODEX_DESIGN_VERSION,
    project: "cool-page",
    projectRevision: 4,
    createdAt: "2026-07-16T00:00:00.000Z",
    design: { path: "design.cxd.json", hash: HASH },
    target: {
      path: "/Users/example/Desktop/cool-page/index.html",
      baselineHash: HASH,
      currentHash: HASH,
    },
    direction: {
      id: "direction-a",
      sourcePath: "directions/direction-a/source/index.html",
      sourceHash: HASH,
      artifactPath: "directions/direction-a/canvas.html",
      artifactHash: HASH,
    },
    gate: {
      status: "pass",
      path: "verification/design-gate.json",
      hash: HASH,
    },
    report: {
      path: "verification/report.json",
      hash: HASH,
    },
    operations: [
      {
        id: "op-001",
        diffPath: "operations/r0004-op-001.json",
        diffHash: HASH,
      },
    ],
    ...overrides,
  };
}

describe("editable workspace schema", () => {
  it("accepts isolated directions, normalized anchors, and immutable snapshots", () => {
    expect(validateWorkspace(makeWorkspace())).toEqual(makeWorkspace());
  });

  it("accepts at most three directions", () => {
    const base = makeWorkspace().directions[0]!;
    const directions = ["a", "b", "c"].map((suffix, index) => ({
      ...base,
      id: `direction-${suffix}`,
      name: `Direction ${suffix.toUpperCase()}`,
      status: index === 0 ? "selected" as const : "draft" as const,
      sourcePath: `directions/direction-${suffix}/source/index.html`,
      artifactPath: `directions/direction-${suffix}/canvas.html`,
    }));
    expect(validateWorkspace(makeWorkspace({ directions }))).toBeDefined();

    expect(() => validateWorkspace(makeWorkspace({
      directions: [...directions, {
        ...base,
        id: "direction-d",
        name: "Direction D",
        sourcePath: "directions/direction-d/source/index.html",
        artifactPath: "directions/direction-d/canvas.html",
      }],
    }))).toThrowError(CodexDesignError);
  });

  it("requires the selected direction to exist and rejects approval fields in current writes", () => {
    expect(() => validateWorkspace(makeWorkspace({ selectedDirectionId: "direction-missing" })))
      .toThrowError(/selected direction/i);
    expect(() => validateCurrentWorkspace({
      ...makeWorkspace(),
      approvedDirectionId: "direction-a",
    })).toThrowError(CodexDesignError);
    expect(() => validateCurrentWorkspace({
      ...makeWorkspace(),
      directions: [{ ...makeWorkspace().directions[0]!, status: "approved" }],
    })).toThrowError(CodexDesignError);
  });

  it("rejects duplicate direction, comment, and snapshot ids", () => {
    const workspace = makeWorkspace();
    expect(() => validateWorkspace({
      ...workspace,
      directions: [...workspace.directions, { ...workspace.directions[0]! }],
    })).toThrowError(/duplicate direction/i);
    expect(() => validateWorkspace({
      ...workspace,
      comments: [...workspace.comments, { ...workspace.comments[0]! }],
    })).toThrowError(/duplicate comment/i);
    expect(() => validateWorkspace({
      ...workspace,
      snapshots: [...workspace.snapshots, { ...workspace.snapshots[0]! }],
    })).toThrowError(/duplicate snapshot/i);
  });

  it.each([
    "/absolute/source.html",
    "directions/../escape.html",
    "directions//source.html",
    "./directions/source.html",
  ])("rejects unsafe publication path %s", (sourcePath) => {
    const direction = { ...makeWorkspace().directions[0]!, sourcePath };
    expect(() => validateWorkspace(makeWorkspace({ directions: [direction] })))
      .toThrowError(CodexDesignError);
  });

  it("rejects anchors outside the normalized viewport", () => {
    const comment = {
      ...makeWorkspace().comments[0]!,
      target: {
        ...makeWorkspace().comments[0]!.target,
        bbox: { x: 0.8, y: 0.2, width: 0.4, height: 0.2 },
      },
    };
    expect(() => validateWorkspace(makeWorkspace({ comments: [comment] })))
      .toThrowError(/normalized viewport/i);
  });

  it("requires generation requestPath only for requested state", () => {
    expect(() => validateWorkspace(makeWorkspace({
      generation: { status: "requested" },
    }))).toThrowError(CodexDesignError);
    expect(() => validateWorkspace(makeWorkspace({
      generation: { status: "idle", requestPath: "handoff/generate-request-r0001.json" },
    }))).toThrowError(CodexDesignError);
  });

  it("accepts exact collaboration lifecycle companion fields", () => {
    const processing = makeComment({
      status: "processing",
      claim: {
        id: "watcher-1",
        claimedAt: "2026-07-20T00:00:00.000Z",
        expiresAt: "2026-07-20T00:05:00.000Z",
      },
    });
    expect(validateCurrentWorkspace(makeWorkspace({ comments: [processing] })))
      .toMatchObject({ workspaceVersion: 2 });

    const resolved = makeComment({
      status: "resolved",
      resolvedRevision: 7,
      resolution: "Applied type scale",
    });
    expect(validateCurrentWorkspace(makeWorkspace({ comments: [resolved] })).comments[0])
      .toEqual(resolved);

    const needsInput = makeComment({
      status: "needs-input",
      resolution: "Choose whether the title should wrap on mobile.",
    });
    expect(validateCurrentWorkspace(makeWorkspace({ comments: [needsInput] })).comments[0])
      .toEqual(needsInput);
  });

  it.each([
    makeComment({ status: "processing" }),
    makeComment({ status: "resolved", resolution: "Applied type scale" }),
    makeComment({ status: "resolved", resolvedRevision: 7 }),
    makeComment({ status: "needs-input" }),
    makeComment({ status: "pending", claim: {
      id: "watcher-1",
      claimedAt: "2026-07-20T00:00:00.000Z",
      expiresAt: "2026-07-20T00:05:00.000Z",
    } }),
    makeComment({ status: "resolved", resolvedRevision: 7, resolution: "Applied", claim: {
      id: "watcher-1",
      claimedAt: "2026-07-20T00:00:00.000Z",
      expiresAt: "2026-07-20T00:05:00.000Z",
    } }),
  ])("rejects illegal collaboration lifecycle companions %#", (comment) => {
    expect(() => validateCurrentWorkspace(makeWorkspace({ comments: [comment] })))
      .toThrowError(CodexDesignError);
  });

  it.each([
    ["negative", "2026-07-20T00:05:00.000Z", "2026-07-20T00:00:00.000Z"],
    ["zero", "2026-07-20T00:05:00.000Z", "2026-07-20T00:05:00.000Z"],
  ])("rejects a %s processing lease interval", (_label, claimedAt, expiresAt) => {
    expect(() => validateCurrentWorkspace(makeWorkspace({
      comments: [makeComment({
        status: "processing",
        claim: { id: "watcher-1", claimedAt, expiresAt },
      })],
    }))).toThrowError(/expiresAt/);
  });

  it("rejects legacy-only fields in a current workspace", () => {
    expect(() => validateCurrentWorkspace({
      ...makeWorkspace(),
      comments: [{ ...makeComment(), status: "open" }],
    })).toThrowError(CodexDesignError);
    const { workspaceVersion: _workspaceVersion, ...legacy } = makeWorkspace();
    expect(() => validateCurrentWorkspace(legacy)).toThrowError(CodexDesignError);
  });

  it("rejects unsafe node ids and duplicate properties inside direction adjustments", () => {
    const direction = makeWorkspace().directions[0]!;
    expect(() => validateWorkspace(makeWorkspace({
      directions: [{
        ...direction,
        adjustments: { "../../escape": [{ property: "fontSize", value: 82 }] },
      }],
    }))).toThrowError(CodexDesignError);
    expect(() => validateWorkspace(makeWorkspace({
      directions: [{
        ...direction,
        adjustments: {
          "hero.title": [
            { property: "fontSize", value: 82 },
            { property: "fontSize", value: 64 },
          ],
        },
      }],
    }))).toThrowError(/duplicate adjustment/i);
  });
});

describe("legacy workspace migration", () => {
  it("keeps a status-only transitional approved workspace readable and normalizes it", () => {
    const transitional = {
      ...makeWorkspace(),
      directions: [{ ...makeWorkspace().directions[0]!, status: "approved" }],
    };

    const normalized = normalizeWorkspaceForRead(transitional, 7);

    expect(normalized).toMatchObject({
      legacy: true,
      workspace: {
        workspaceVersion: 2,
        selectedDirectionId: "direction-a",
        directions: [{ id: "direction-a", status: "selected" }],
      },
    });
    expect(migrateWorkspaceForMutation(normalized.workspace, 7)).toMatchObject({
      comments: [{
        target: {
          kind: "node",
          nodeId: "hero.title",
          bbox: { x: 0.1, y: 0.2, width: 0.5, height: 0.25 },
          viewport: "desktop",
        },
      }],
    });
  });

  it.each([
    {
      label: "approval id does not exist",
      workspace: {
        ...makeWorkspace(),
        approvedDirectionId: "direction-missing",
        directions: [{ ...makeWorkspace().directions[0]!, status: "approved" }],
      },
    },
    {
      label: "approval id differs from the selected id",
      workspace: {
        ...makeWorkspace(),
        approvedDirectionId: "direction-b",
        directions: [
          makeWorkspace().directions[0]!,
          {
            ...makeWorkspace().directions[0]!,
            id: "direction-b",
            name: "Direction B",
            status: "approved",
            sourcePath: "directions/direction-b/source/index.html",
            artifactPath: "directions/direction-b/canvas.html",
          },
        ],
      },
    },
    {
      label: "multiple directions are approved",
      workspace: {
        ...makeWorkspace(),
        approvedDirectionId: "direction-a",
        directions: [
          { ...makeWorkspace().directions[0]!, status: "approved" },
          {
            ...makeWorkspace().directions[0]!,
            id: "direction-b",
            name: "Direction B",
            status: "approved",
            sourcePath: "directions/direction-b/source/index.html",
            artifactPath: "directions/direction-b/canvas.html",
          },
        ],
      },
    },
    {
      label: "the approved direction is not selected",
      workspace: {
        ...makeWorkspace(),
        approvedDirectionId: "direction-a",
        directions: [
          makeWorkspace().directions[0]!,
          {
            ...makeWorkspace().directions[0]!,
            id: "direction-b",
            name: "Direction B",
            status: "approved",
            sourcePath: "directions/direction-b/source/index.html",
            artifactPath: "directions/direction-b/canvas.html",
          },
        ],
      },
    },
  ])("rejects contradictory approval compatibility: $label", ({ workspace }) => {
    expect(() => normalizeWorkspaceForRead(workspace, 7)).toThrowError(
      expect.objectContaining({ code: "schema_invalid" }),
    );
  });

  it("normalizes legacy feedback in memory while preserving all other values", () => {
    const { workspaceVersion: _workspaceVersion, ...legacy } = structuredClone(makeWorkspace());
    Object.assign(legacy, {
      approvedDirectionId: "direction-a",
      directions: [{ ...makeWorkspace().directions[0]!, status: "approved" }],
      generation: { status: "requested", requestPath: "handoff/generate-request-r0007.json" },
    });
    legacy.comments = [
      { ...makeComment(), status: "open" } as never,
      { ...makeComment({ id: "comment-002" }), status: "resolved" } as never,
    ];
    const before = structuredClone(legacy);

    const normalized = normalizeWorkspaceForRead(legacy, 7);

    expect(normalized.legacy).toBe(true);
    expect(normalized.workspace).toMatchObject({
      workspaceVersion: 2,
      generation: { status: "requested", requestPath: "handoff/generate-request-r0007.json" },
      comments: [
        { status: "pending" },
        {
          status: "resolved",
          resolvedRevision: 7,
          resolution: "Migrated legacy resolution; exact resolving revision unavailable.",
        },
      ],
    });
    expect(normalized.workspace.directions[0]).toMatchObject({ id: "direction-a", status: "selected" });
    expect(normalized.workspace).not.toHaveProperty("approvedDirectionId");
    expect(normalized.workspace.snapshots).toEqual(makeWorkspace().snapshots);
    expect(legacy).toEqual(before);
  });

  it("migrates only at the exact base revision", () => {
    const { workspaceVersion: _workspaceVersion, ...legacy } = makeWorkspace();
    legacy.comments = [{ ...makeComment(), status: "open" } as never];
    const normalized = normalizeWorkspaceForRead(legacy, 7);

    expect(() => migrateWorkspaceForMutation(normalized.workspace, 6))
      .toThrowError(/revision/i);
    expect(migrateWorkspaceForMutation(normalized.workspace, 7)).toMatchObject({
      workspaceVersion: 2,
      selectedDirectionId: "direction-a",
      directions: [{ id: "direction-a", status: "selected" }],
    });
    expect(migrateWorkspaceForMutation(normalized.workspace, 7)).not.toHaveProperty("approvedDirectionId");
  });
});

describe("verification intent schema", () => {
  it("accepts an exact revision and hash-bound intent", () => {
    const intent: VerificationIntent = {
      schema: "codex-design.verification-intent",
      project: "cool-page",
      projectRevision: 7,
      directionId: "direction-a",
      directionRevision: 3,
      sourceHash: HASH,
      artifactHash: HASH,
      createdAt: "2026-07-20T00:00:00.000Z",
    };
    expect(validateVerificationIntent(intent)).toEqual(intent);
    expect(() => validateVerificationIntent({ ...intent, projectRevision: -1 }))
      .toThrowError(CodexDesignError);
    expect(() => validateVerificationIntent({ ...intent, unexpected: true }))
      .toThrowError(CodexDesignError);
  });
});

describe("node adjustment schema", () => {
  it.each<NodeAdjustment>([
    { property: "fontFamily", value: "Inter Tight" },
    { property: "fontSize", value: 82 },
    { property: "lineHeight", value: 0.9 },
    { property: "letterSpacing", value: -3 },
    { property: "color", value: "#f05b36" },
    { property: "backgroundColor", value: "#080b0e" },
    { property: "padding", value: 24 },
    { property: "gap", value: 12 },
    { property: "borderRadius", value: 18 },
    { property: "opacity", value: 0.75 },
    { property: "width", value: 640 },
    { property: "height", value: 360 },
    { property: "x", value: 48 },
    { property: "y", value: -12 },
    { property: "textAlign", value: "left" },
    { property: "motionDelay", value: 640 },
    { property: "motionDuration", value: 880 },
    { property: "motionEasing", value: "expo.out" },
  ])("accepts $property", (adjustment) => {
    expect(validateNodeAdjustment(adjustment)).toEqual(adjustment);
  });

  it.each([
    { property: "cssText", value: "position:fixed" },
    { property: "backgroundImage", value: "url(https://evil.example/x)" },
    { property: "selector", value: "body" },
    { property: "fontFamily", value: "Inter; background:red" },
    { property: "color", value: "url(javascript:alert(1))" },
    { property: "opacity", value: 2 },
    { property: "fontSize", value: "82px" },
    { property: "motionDuration", value: -1 },
  ])("rejects unsafe adjustment %#", (adjustment) => {
    expect(() => validateNodeAdjustment(adjustment)).toThrowError(CodexDesignError);
  });
});

describe("workspace operation and snapshot protocols", () => {
  it("accepts explicit direction, node, and document-region feedback targets", () => {
    const targets = [
      { kind: "direction" },
      {
        kind: "node",
        nodeId: "hero.title",
        bbox: { x: 0.1, y: 0.2, width: 0.5, height: 0.2 },
        viewport: "desktop",
      },
      {
        kind: "region",
        documentRect: { x: 0.1, y: 0.72, width: 0.5, height: 0.2 },
        viewport: "mobile",
      },
    ] as const;
    for (const target of targets) {
      expect(validateWorkspaceOperation({
        ...base,
        op: "addComment",
        target: `comment-${target.kind}`,
        value: {
          directionId: "direction-a",
          target,
          text: `Accept ${target.kind} feedback`,
          proposedAdjustments: [],
        },
      })).toMatchObject({ value: { target } });
    }
  });

  it("accepts a source-level revision operation without a filesystem path", () => {
    const operation = {
      ...base,
      id: "revise-direction-a-r3",
      op: "reviseDirection",
      target: "direction-a",
      value: { sourceHash: "a".repeat(64) },
      expectedChange: "Revise the selected direction source",
      verification: { regions: ["full-stage"], viewports: ["desktop", "mobile"] },
    };
    expect(validateWorkspaceOperation(operation)).toEqual(operation);
    expect(() => validateWorkspaceOperation({
      ...operation,
      value: { ...operation.value, sourceDir: "/tmp/unsafe" },
    })).toThrowError(CodexDesignError);
  });

  const base = {
    id: "workspace-op-001",
    target: "direction-a",
    expectedChange: "Persist one bounded workspace change",
    verification: { regions: ["full-stage"], viewports: ["desktop"] },
    baseRevision: 0,
  };

  it.each([
    { ...base, op: "selectDirection" },
    { ...base, op: "setDirectionStatus", value: "selected" },
    {
      ...base,
      op: "addComment",
      target: "comment-001",
      value: {
        directionId: "direction-a",
        target: {
          nodeId: "hero.title",
          bbox: { x: 0.1, y: 0.2, width: 0.5, height: 0.25 },
          viewport: "desktop",
        },
        text: "Anchor this note",
        proposedAdjustments: [{ property: "fontSize", value: 82 }],
      },
    },
    {
      ...base,
      op: "claimComment",
      target: "comment-001",
      value: { claimId: "watcher-1", leaseMs: 60_000 },
    },
    {
      ...base,
      op: "releaseComment",
      target: "comment-001",
      value: { claimId: "watcher-1" },
    },
    {
      ...base,
      op: "requestCommentInput",
      target: "comment-001",
      value: { claimId: "watcher-1", reason: "Choose a hierarchy" },
    },
    { ...base, op: "reopenComment", target: "comment-001" },
    {
      ...base,
      op: "resolveComment",
      target: "comment-001",
      value: {
        resolution: "Applied the hierarchy",
        operationIds: ["adjust-comment-001"],
      },
    },
    {
      ...base,
      op: "adjustNode",
      target: "hero.title",
      directionId: "direction-a",
      value: [{ property: "letterSpacing", value: -2 }],
    },
    { ...base, op: "createSnapshot", label: "Before motion pass" },
    { ...base, op: "rollbackSnapshot", target: "snapshot-001" },
    {
      ...base,
      op: "requestGeneration",
      value: { targetPath: "/Users/example/Desktop/cool-page/index.html", baselineHash: HASH },
    },
  ])("accepts $op", (operation) => {
    expect(validateWorkspaceOperation(operation).op).toBe(operation.op);
  });

  it("rejects duplicate adjustments, raw CSS, irrelevant fields, and overflowing anchors", () => {
    expect(() => validateWorkspaceOperation({
      ...base,
      op: "setDirectionStatus",
      value: "approved",
    })).toThrowError(CodexDesignError);
    expect(() => validateWorkspaceOperation({
      ...base,
      op: "adjustNode",
      target: "hero.title",
      directionId: "direction-a",
      value: [
        { property: "fontSize", value: 82 },
        { property: "fontSize", value: 96 },
      ],
    })).toThrowError(/duplicate adjustment/i);
    expect(() => validateWorkspaceOperation({
      ...base,
      op: "adjustNode",
      target: "hero.title",
      directionId: "direction-a",
      value: [{ property: "fontSize", value: "82px;display:none" }],
    })).toThrowError(CodexDesignError);
    expect(() => validateWorkspaceOperation({ ...base, op: "selectDirection", value: "draft" }))
      .toThrowError(CodexDesignError);
    for (const operationIds of [
      [],
      ["adjust-1", "adjust-1"],
      Array.from({ length: 33 }, (_, index) => `adjust-${index}`),
      ["not a safe id"],
    ]) {
      expect(() => validateWorkspaceOperation({
        ...base,
        op: "resolveComment",
        target: "comment-001",
        value: { resolution: "Applied the hierarchy", operationIds },
      })).toThrowError(CodexDesignError);
    }
    expect(() => validateWorkspaceOperation({
      ...base,
      op: "addComment",
      target: "comment-001",
      value: {
        directionId: "direction-a",
        target: { bbox: { x: 0.8, y: 0.2, width: 0.4, height: 0.2 }, viewport: "desktop" },
        text: "Outside viewport",
        proposedAdjustments: [],
      },
    })).toThrowError(/normalized viewport/i);
  });

  it("validates an exact immutable snapshot state", () => {
    const direction = makeWorkspace().directions[0]!;
    const snapshot: WorkspaceSnapshotState = {
      schema: "codex-design.workspace-snapshot",
      schemaVersion: CODEX_DESIGN_VERSION,
      id: "snapshot-001",
      project: "cool-page",
      label: "Initial direction",
      projectRevision: 0,
      directionRevision: 0,
      directionId: "direction-a",
      selectedDirectionId: "direction-a",
      direction,
      createdAt: "2026-07-16T00:00:00.000Z",
    };
    expect(validateWorkspaceSnapshot(snapshot)).toEqual(snapshot);
    expect(() => validateWorkspaceSnapshot({ ...snapshot, unexpected: true }))
      .toThrowError(CodexDesignError);
    expect(() => validateWorkspaceSnapshot({ ...snapshot, directionRevision: 2 }))
      .toThrowError(/identity/i);
  });
});

describe("generate request schema", () => {
  it("accepts a current selected, gate-bound, drift-free request without approval state", () => {
    expect(validateGenerateRequest(makeGenerateRequest())).toEqual(makeGenerateRequest());
  });

  it("keeps a legacy approved request with its required snapshot readable", () => {
    const current = makeGenerateRequest();
    const legacy = {
      ...current,
      direction: { ...current.direction, status: "approved" },
      snapshot: {
        id: "snapshot-001",
        path: "snapshots/snapshot-001.json",
        hash: HASH,
      },
    };
    expect(validateGenerateRequest(legacy)).toEqual(legacy);
  });

  it("rejects a non-passing gate", () => {
    expect(() => validateGenerateRequest(makeGenerateRequest({
      gate: { ...makeGenerateRequest().gate, status: "fixable" as "pass" },
    }))).toThrowError(CodexDesignError);
  });

  it("rejects target drift", () => {
    expect(() => validateGenerateRequest(makeGenerateRequest({
      target: { ...makeGenerateRequest().target, currentHash: "b".repeat(64) },
    }))).toThrowError(/target drift/i);
  });

  it("rejects transitional status state, incomplete legacy approval, and unsafe target path", () => {
    expect(() => validateGenerateRequest(makeGenerateRequest({
      direction: { ...makeGenerateRequest().direction, status: "selected" },
    }))).toThrowError(CodexDesignError);
    expect(() => validateGenerateRequest({
      ...makeGenerateRequest(),
      direction: { ...makeGenerateRequest().direction, status: "approved" },
    })).toThrowError(CodexDesignError);
    expect(() => validateGenerateRequest(makeGenerateRequest({
      target: { ...makeGenerateRequest().target, path: "relative/index.html" },
    }))).toThrowError(CodexDesignError);
  });
});

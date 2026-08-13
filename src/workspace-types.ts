import { CODEX_DESIGN_VERSION } from "./version.js";

export type DirectionStatus = "draft" | "selected" | "frozen";
export type ViewportName = "desktop" | "mobile";
export const CURRENT_WORKSPACE_VERSION = 2 as const;
export type FeedbackStatus = "pending" | "processing" | "resolved" | "needs-input";
export type OperationActor = "user" | "codex" | "system";

export interface WorkspaceOperationEvidence {
  actor: OperationActor;
  createdAt: string;
  resultRevision: number;
}

export interface NormalizedRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

export type CommentTarget =
  | { kind: "direction" }
  | {
      kind: "node";
      nodeId: string;
      /** Selection context only; the bridge supplies the live visual anchor. */
      bbox: NormalizedRect;
      viewport: ViewportName;
    }
  | {
      kind: "region";
      /** Normalized against the full canvas document. */
      documentRect: NormalizedRect;
      viewport: ViewportName;
    };

/** Read compatibility for immutable V2 publications; canonicalized before mutation. */
export interface LegacyCommentTarget {
  nodeId?: string;
  bbox: NormalizedRect;
  viewport: ViewportName;
}

export type ReadableCommentTarget = CommentTarget | LegacyCommentTarget;

export const ADJUSTABLE_PROPERTIES = [
  "fontFamily",
  "fontSize",
  "lineHeight",
  "letterSpacing",
  "color",
  "backgroundColor",
  "padding",
  "gap",
  "borderRadius",
  "opacity",
  "width",
  "height",
  "x",
  "y",
  "textAlign",
  "motionDelay",
  "motionDuration",
  "motionEasing",
] as const;

export type AdjustableProperty = (typeof ADJUSTABLE_PROPERTIES)[number];

export interface NodeAdjustment {
  property: AdjustableProperty;
  value: string | number;
}

export interface DirectionDefinition {
  id: string;
  name: string;
  status: DirectionStatus;
  sourcePath: string;
  sourceHash: string;
  artifactPath: string;
  artifactHash: string;
  revision: number;
  adjustments: Record<string, NodeAdjustment[]>;
}

export interface FeedbackClaim {
  id: string;
  claimedAt: string;
  expiresAt: string;
}

export interface CommentAnchor {
  id: string;
  directionId: string;
  target: ReadableCommentTarget;
  text: string;
  proposedAdjustments: NodeAdjustment[];
  status: FeedbackStatus;
  claim?: FeedbackClaim;
  resolvedRevision?: number;
  resolution?: string;
  createdAt: string;
}

export interface SnapshotRecord {
  id: string;
  directionId: string;
  label: string;
  projectRevision: number;
  directionRevision: number;
  sourceHash: string;
  artifactHash: string;
  statePath: string;
  stateHash: string;
  createdAt: string;
}

export interface EditableWorkspace {
  workspaceVersion: typeof CURRENT_WORKSPACE_VERSION;
  selectedDirectionId: string;
  directions: DirectionDefinition[];
  comments: CommentAnchor[];
  snapshots: SnapshotRecord[];
  generation:
    | { status: "idle"; requestPath?: never }
    | { status: "requested"; requestPath: string };
}

export interface WorkspaceOperationBase {
  id: string;
  target: string;
  reason?: string;
  expectedChange: string;
  verification: { regions: string[]; viewports: ViewportName[] };
  baseRevision: number;
}

export type WorkspaceOperation =
  | (WorkspaceOperationBase & {
      op: "addDirection";
      value: { name: string; sourceHash: string };
    })
  | (WorkspaceOperationBase & {
      op: "reviseDirection";
      value: { sourceHash: string };
    })
  | (WorkspaceOperationBase & { op: "selectDirection" })
  | (WorkspaceOperationBase & {
      op: "setDirectionStatus";
      value: DirectionStatus;
    })
  | (WorkspaceOperationBase & {
      op: "addComment";
      value: Omit<
        CommentAnchor,
        "id" | "status" | "claim" | "resolvedRevision" | "resolution" | "createdAt"
      >;
    })
  | (WorkspaceOperationBase & {
      op: "claimComment";
      value: { claimId: string; leaseMs: number };
    })
  | (WorkspaceOperationBase & {
      op: "releaseComment";
      value: { claimId: string };
    })
  | (WorkspaceOperationBase & {
      op: "requestCommentInput";
      value: { claimId: string; reason: string };
    })
  | (WorkspaceOperationBase & { op: "reopenComment" })
  | (WorkspaceOperationBase & {
      op: "resolveComment";
      value: { claimId?: string; resolution: string; operationIds?: string[] };
    })
  | (WorkspaceOperationBase & {
      op: "adjustNode";
      directionId: string;
      value: NodeAdjustment[];
    })
  | (WorkspaceOperationBase & { op: "createSnapshot"; label: string })
  | (WorkspaceOperationBase & { op: "rollbackSnapshot" })
  | (WorkspaceOperationBase & {
      op: "requestGeneration";
      value: { targetPath: string; baselineHash: string };
    });

export type LegacyWorkspaceOperation =
  | (WorkspaceOperationBase & { op: "resolveComment" })
  | (WorkspaceOperationBase & {
      op: "setDirectionStatus";
      value: "approved";
    });
export type StoredWorkspaceOperation = WorkspaceOperation | LegacyWorkspaceOperation;

export interface WorkspaceSnapshotState {
  schema: "codex-design.workspace-snapshot";
  schemaVersion: typeof CODEX_DESIGN_VERSION;
  id: string;
  project: string;
  label: string;
  projectRevision: number;
  directionRevision: number;
  directionId: string;
  selectedDirectionId: string;
  approvedDirectionId?: string;
  direction: DirectionDefinition;
  createdAt: string;
}

export interface GenerateRequest {
  schema: "codex-design.generate-request";
  schemaVersion: typeof CODEX_DESIGN_VERSION;
  project: string;
  projectRevision: number;
  createdAt: string;
  design: {
    path: "design.cxd.json";
    hash: string;
  };
  target: {
    path: string;
    baselineHash: string;
    currentHash: string;
  };
  direction: {
    id: string;
    sourcePath: string;
    sourceHash: string;
    artifactPath: string;
    artifactHash: string;
  };
  gate: {
    status: "pass";
    path: "verification/design-gate.json";
    hash: string;
  };
  report: {
    path: "verification/report.json";
    hash: string;
  };
  snapshot?: {
    id: string;
    path: string;
    hash: string;
  };
  operations: Array<{
    id: string;
    diffPath: string;
    diffHash: string;
  }>;
}

export interface LegacyGenerateRequest extends Omit<GenerateRequest, "direction" | "snapshot"> {
  direction: GenerateRequest["direction"] & { status: "approved" };
  snapshot: NonNullable<GenerateRequest["snapshot"]>;
}

export type ReadableGenerateRequest = GenerateRequest | LegacyGenerateRequest;

export interface VerificationIntent {
  schema: "codex-design.verification-intent";
  project: string;
  projectRevision: number;
  directionId: string;
  directionRevision: number;
  sourceHash: string;
  artifactHash: string;
  createdAt: string;
}

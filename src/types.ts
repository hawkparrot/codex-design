import { CODEX_DESIGN_VERSION } from "./version.js";
import type { EditableWorkspace } from "./workspace-types.js";
export type {
  FeedbackClaim,
  FeedbackStatus,
  OperationActor,
  VerificationIntent,
} from "./workspace-types.js";

export type Surface = "web/app" | "animation-demo" | "deck/document" | "hybrid";
export type ReferenceRole = "structural" | "asset-only" | "mood-only" | "none";
export type VerificationStatus = "not-run" | "pass" | "fixable" | "reject";
export type OperationName = "setText" | "setClass" | "setStyleToken" | "setTiming";
export const STYLE_BINDING_PROPERTIES = ["color", "backgroundColor", "fontSize"] as const;
export type StyleBindingProperty = (typeof STYLE_BINDING_PROPERTIES)[number];

export const DESIGN_GATE_VIEWPORTS = ["1440x900", "390x844"] as const;
export const DESIGN_GATE_STATES_OR_BEATS = [
  "poster",
  "evidence",
  "fold",
  "final",
  "pause",
  "replay",
  "reduced-motion",
] as const;
export const DESIGN_GATE_REGIONS = ["full-stage", "report.sheet", "report.summary"] as const;
export const DESIGN_GATE_SCREENSHOTS = [
  "verification/screenshots/desktop-poster.png",
  "verification/screenshots/desktop-evidence.png",
  "verification/screenshots/desktop-fold.png",
  "verification/screenshots/desktop-final.png",
  "verification/screenshots/mobile-final.png",
  "verification/screenshots/material-report-sheet.png",
  "verification/screenshots/dense-report-summary.png",
  "verification/screenshots/reduced-motion.png",
] as const;

export const WEB_DESIGN_GATE_STATES_OR_BEATS = [
  "browse",
  "annotate-preview",
  "annotate-composer",
  "adjust",
  "tweaks-simple",
  "tweaks-pro",
  "tweaks-code",
  "directions",
  "comment-pin",
  "rollback",
  "reduced-motion",
  "activity-open",
  "feedback-pending",
  "feedback-processing",
  "feedback-needs-input",
  "verification-waiting",
  "verification-running",
  "verification-pass",
  "verification-fail",
  "handoff-ready",
] as const;
export const LEGACY_WEB_DESIGN_GATE_STATES_OR_BEATS = [
  "browse",
  "annotate-preview",
  "annotate-composer",
  "adjust",
  "tweaks-simple",
  "tweaks-pro",
  "tweaks-code",
  "directions",
  "comment-pin",
  "rollback",
  "reduced-motion",
] as const;
export const WEB_DESIGN_GATE_REGIONS = [
  "full-canvas",
  "hero.title",
  "workbench.controls",
] as const;
export const WEB_DESIGN_GATE_SCREENSHOTS = [
  "verification/screenshots/desktop-browse.png",
  "verification/screenshots/mobile-browse.png",
  "verification/screenshots/desktop-annotate-preview.png",
  "verification/screenshots/desktop-annotate-composer.png",
  "verification/screenshots/desktop-adjust.png",
  "verification/screenshots/desktop-tweaks-simple.png",
  "verification/screenshots/desktop-tweaks-pro.png",
  "verification/screenshots/desktop-tweaks-code.png",
  "verification/screenshots/desktop-directions.png",
  "verification/screenshots/desktop-comment-pin.png",
  "verification/screenshots/desktop-rollback.png",
  "verification/screenshots/reduced-motion.png",
  "verification/screenshots/desktop-activity-open.png",
  "verification/screenshots/mobile-activity-open.png",
  "verification/screenshots/desktop-feedback-pending.png",
  "verification/screenshots/desktop-feedback-processing.png",
  "verification/screenshots/desktop-feedback-needs-input.png",
  "verification/screenshots/desktop-verification-waiting.png",
  "verification/screenshots/desktop-verification-running.png",
  "verification/screenshots/desktop-verification-pass.png",
  "verification/screenshots/desktop-verification-fail.png",
  "verification/screenshots/desktop-handoff-ready.png",
] as const;
export const LEGACY_WEB_DESIGN_GATE_SCREENSHOTS = [
  "verification/screenshots/desktop-browse.png",
  "verification/screenshots/mobile-browse.png",
  "verification/screenshots/desktop-annotate-preview.png",
  "verification/screenshots/desktop-annotate-composer.png",
  "verification/screenshots/desktop-adjust.png",
  "verification/screenshots/desktop-tweaks-simple.png",
  "verification/screenshots/desktop-tweaks-pro.png",
  "verification/screenshots/desktop-tweaks-code.png",
  "verification/screenshots/desktop-directions.png",
  "verification/screenshots/desktop-comment-pin.png",
  "verification/screenshots/desktop-rollback.png",
  "verification/screenshots/reduced-motion.png",
] as const;

export interface AnimationDesignGateEvidence {
  artifact: "canvas.html";
  viewports: [...typeof DESIGN_GATE_VIEWPORTS];
  states_or_beats: [...typeof DESIGN_GATE_STATES_OR_BEATS];
  regions: [...typeof DESIGN_GATE_REGIONS];
  screenshots: [...typeof DESIGN_GATE_SCREENSHOTS];
  console: "clean";
  lint: "clean";
  reference_role: ReferenceRole;
}

export interface WebDesignGateEvidence {
  artifact: "canvas.html";
  viewports: [...typeof DESIGN_GATE_VIEWPORTS];
  states_or_beats: [...typeof WEB_DESIGN_GATE_STATES_OR_BEATS];
  regions: [...typeof WEB_DESIGN_GATE_REGIONS];
  screenshots: [...typeof WEB_DESIGN_GATE_SCREENSHOTS];
  console: "clean";
  lint: "clean";
  reference_role: ReferenceRole;
}

export interface LegacyWebDesignGateEvidence {
  artifact: "canvas.html";
  viewports: [...typeof DESIGN_GATE_VIEWPORTS];
  states_or_beats: [...typeof LEGACY_WEB_DESIGN_GATE_STATES_OR_BEATS];
  regions: [...typeof WEB_DESIGN_GATE_REGIONS];
  screenshots: [...typeof LEGACY_WEB_DESIGN_GATE_SCREENSHOTS];
  console: "clean";
  lint: "clean";
  reference_role: ReferenceRole;
}

export type DesignGateEvidence = AnimationDesignGateEvidence | WebDesignGateEvidence;
export type ReadableDesignGateEvidence = DesignGateEvidence | LegacyWebDesignGateEvidence;

export interface DesignGateVerdictInput {
  status: "pass";
  blocking: [];
  warnings: Array<{ gate: VerificationFinding["gate"]; issue: string }>;
  evidence: DesignGateEvidence;
  next_action: "export";
}

export interface DesignGate extends Omit<DesignGateVerdictInput, "evidence"> {
  schema_version: typeof CODEX_DESIGN_VERSION;
  project_revision: number;
  artifact_hash: string;
  report_hash: string;
  evidence_digest: string;
  evidence: ReadableDesignGateEvidence;
}

export interface AppliedOperationRecord {
  payloadHash: string;
  resultRevision: number;
  diffPath: string;
  artifactHash: string;
  diffHash: string;
}

interface DesignCxdBase {
  meta: {
    schema: "codex-design.cxd";
    schemaVersion: typeof CODEX_DESIGN_VERSION;
    project: string;
    createdAt: string;
    updatedAt: string;
    revision: number;
    appliedOperations: Record<string, AppliedOperationRecord>;
  };
  contract: {
    primarySubject: string;
    compositionIntent: string;
    referenceRole: ReferenceRole;
    handoffTarget: "self-contained-html";
  };
  tokens: { manifest: "tokens.json" };
  frames: Array<{ id: string; type: "stage"; aspectRatio: string }>;
  nodes: Array<{
    id: string;
    type: "text" | "image" | "shape" | "component" | "chart" | "stage" | "beat-subject" | "control" | "group";
    frame: string;
    text?: string;
    role: string;
    className?: string;
    bindings?: Partial<Record<StyleBindingProperty, string>>;
    dom: { selector: string };
  }>;
  references: Array<{ id: string; path: string; role: ReferenceRole; notes?: string }>;
  verification: { status: VerificationStatus; report: "verification/report.json" };
}

interface AnimationDefinition {
  durationMs: number;
  qaHooks: {
    setStep: "window.setDemoStep";
    play: "window.playDemo";
    pause: "window.pauseDemo";
    replay: "window.replayDemo";
  };
  beats: Array<{ id: string; timeMs: number; durationMs: number; label: string; state: string }>;
}

export type DesignCxd = DesignCxdBase & (
  | { surface: "animation-demo"; animation: AnimationDefinition; workspace?: never }
  | { surface: "web/app"; animation?: never; workspace: EditableWorkspace }
  | { surface: Exclude<Surface, "animation-demo" | "web/app">; animation?: AnimationDefinition; workspace?: never }
);

interface OperationBase {
  id: string;
  target: string;
  reason?: string;
  expectedChange: string;
  verification: { regions: string[]; viewports: Array<"desktop" | "mobile"> };
  baseRevision?: number;
}

export type Operation =
  | (OperationBase & { op: "setText"; path?: never; value: string })
  | (OperationBase & { op: "setClass"; path?: never; value: string })
  | (OperationBase & { op: "setStyleToken"; path: string; value: string })
  | (OperationBase & { op: "setTiming"; path: "timeMs" | "durationMs"; value: number });

export interface TokenEntry {
  value: string;
  source: "tokens-json" | "css-variable" | "fallback";
  sourcePath: string;
}

export interface TokenManifest {
  schemaVersion: typeof CODEX_DESIGN_VERSION;
  values: Record<string, TokenEntry>;
  assets: Array<{ id: string; kind: "image" | "font"; sourcePath: string; outputPath: string }>;
}

export interface ComponentManifest {
  schemaVersion: typeof CODEX_DESIGN_VERSION;
  classes: Array<{ name: string; sourcePath: string }>;
}

export interface VerificationFinding {
  gate: "runtime" | "layout" | "reference" | "taste" | "surface" | "delivery";
  target: string;
  issue: string;
  fix: string;
}

export interface VerificationReport {
  schemaVersion: typeof CODEX_DESIGN_VERSION;
  surface: "animation-demo" | "web/app";
  projectRevision: number;
  artifactHash: string;
  status: VerificationStatus;
  blocking: VerificationFinding[];
  warnings: Array<{ gate: VerificationFinding["gate"]; issue: string }>;
  evidence: {
    artifact: string;
    viewports: string[];
    statesOrBeats: string[];
    regions: string[];
    screenshots: string[];
    console: "clean" | "errors" | "not-checked";
    lint: "clean" | "findings" | "not-checked";
    referenceRole: ReferenceRole;
  };
  nextAction: "export" | "patch" | "regenerate";
}

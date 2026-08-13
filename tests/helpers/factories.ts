import type {
  DesignCxd,
  Operation,
  TokenManifest,
  VerificationReport,
} from "../../src/types.js";
import {
  DESIGN_GATE_VIEWPORTS,
  WEB_DESIGN_GATE_REGIONS,
  WEB_DESIGN_GATE_SCREENSHOTS,
  WEB_DESIGN_GATE_STATES_OR_BEATS,
} from "../../src/types.js";
import { CODEX_DESIGN_VERSION } from "../../src/version.js";

export function makeDesign(overrides: Partial<DesignCxd> = {}): DesignCxd {
  return {
    meta: {
      schema: "codex-design.cxd",
      schemaVersion: CODEX_DESIGN_VERSION,
      project: "demo",
      createdAt: "2026-07-15T00:00:00.000Z",
      updatedAt: "2026-07-15T00:00:00.000Z",
      revision: 0,
      appliedOperations: {},
    },
    surface: "animation-demo",
    contract: {
      primarySubject: "student learning report sheet",
      compositionIntent: "the report remains the only dominant subject",
      referenceRole: "none",
      handoffTarget: "self-contained-html",
    },
    tokens: { manifest: "tokens.json" },
    frames: [{ id: "stage.main", type: "stage", aspectRatio: "16:9" }],
    nodes: [
      {
        id: "hero.title",
        type: "text",
        frame: "stage.main",
        text: "Learning evidence, folded into one report",
        role: "beat-headline",
        bindings: { color: "color.text", fontSize: "type.display" },
        dom: { selector: "[data-cxd-node='hero.title']" },
      },
      {
        id: "report.sheet",
        type: "beat-subject",
        frame: "stage.main",
        role: "persistent-subject",
        dom: { selector: "[data-cxd-node='report.sheet']" },
      },
    ],
    animation: {
      durationMs: 18_000,
      qaHooks: {
        setStep: "window.setDemoStep",
        play: "window.playDemo",
        pause: "window.pauseDemo",
        replay: "window.replayDemo",
      },
      beats: [
        { id: "beat.poster", timeMs: 0, durationMs: 4_500, label: "poster", state: "blank report" },
        { id: "beat.evidence", timeMs: 4_500, durationMs: 4_500, label: "evidence", state: "evidence enters" },
        { id: "beat.fold", timeMs: 9_000, durationMs: 4_500, label: "fold", state: "report folds" },
        { id: "beat.final", timeMs: 13_500, durationMs: 4_500, label: "final", state: "priorities appear" },
      ],
    },
    references: [],
    verification: { status: "not-run", report: "verification/report.json" },
    ...overrides,
  };
}

export function makeOperation(overrides: Partial<Operation> = {}): Operation {
  return {
    id: "op_001",
    op: "setText",
    target: "hero.title",
    value: "Understand every learner before class ends",
    expectedChange: "Only the hero title text changes",
    verification: { regions: ["hero.title"], viewports: ["desktop", "mobile"] },
    baseRevision: 0,
    ...overrides,
  };
}

export function makeTokenManifest(): TokenManifest {
  return {
    schemaVersion: CODEX_DESIGN_VERSION,
    values: {
      "color.background": { value: "#f7f3ea", source: "fallback", sourcePath: "builtin" },
      "color.text": { value: "#20211f", source: "fallback", sourcePath: "builtin" },
      "color.accent": { value: "#2f6f6d", source: "fallback", sourcePath: "builtin" },
      "type.display": { value: "48px", source: "fallback", sourcePath: "builtin" },
      "type.body": { value: "17px", source: "fallback", sourcePath: "builtin" },
      "space.stagePadding": { value: "32px", source: "fallback", sourcePath: "builtin" },
    },
    assets: [],
  };
}

export function makeReport(overrides: Partial<VerificationReport> = {}): VerificationReport {
  return {
    schemaVersion: CODEX_DESIGN_VERSION,
    surface: "animation-demo",
    projectRevision: 0,
    artifactHash: "a".repeat(64),
    status: "pass",
    blocking: [],
    warnings: [],
    evidence: {
      artifact: "canvas.html",
      viewports: ["1440x900", "390x844"],
      statesOrBeats: ["poster", "evidence", "fold", "final", "pause", "replay", "reduced-motion"],
      regions: ["full-stage", "report.sheet", "report.summary"],
      screenshots: [
        "verification/screenshots/desktop-poster.png",
        "verification/screenshots/desktop-evidence.png",
        "verification/screenshots/desktop-fold.png",
        "verification/screenshots/desktop-final.png",
        "verification/screenshots/mobile-final.png",
        "verification/screenshots/material-report-sheet.png",
        "verification/screenshots/dense-report-summary.png",
        "verification/screenshots/reduced-motion.png",
      ],
      console: "clean",
      lint: "clean",
      referenceRole: "none",
    },
    nextAction: "export",
    ...overrides,
  };
}

export function makeWebReport(overrides: Partial<VerificationReport> = {}): VerificationReport {
  return {
    schemaVersion: CODEX_DESIGN_VERSION,
    surface: "web/app",
    projectRevision: 0,
    artifactHash: "a".repeat(64),
    status: "pass",
    blocking: [],
    warnings: [],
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
    nextAction: "export",
    ...overrides,
  };
}

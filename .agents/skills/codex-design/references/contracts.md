# Codex Design Contracts

## Working contract

Record these fields in the task's working notes or existing coordination claim
before rendering. Animation `init` writes the fixed learning-report contract;
`init-web` captures the real target baseline plus isolated direction sources.
The working contract is the preflight acceptance lens, not a second payload to
inject into the immutable publication. Do not create a
second contract file inside the publication. If the requested primary subject or composition conflicts
with the selected surface contract, stop instead of editing published `.cxd`
state directly.

- `surface`: `animation-demo` or `web/app`.
- `artifact`: target `canvas.html` path.
- `reference_role`: `structural`, `asset-only`, `mood-only`, or `none`.
- `primary_subject`: the persistent object that dominates at 20% thumbnail size.
- `composition_intent`: what the first frame and final frame make obvious.
- `visual_system`: palette roles, type roles, 8px spacing rhythm, material language, and motion role.
- `coverage`: `1440x900`, `390x844`, poster, two middle beats, final, pause, replay, reduced motion, material crop, dense-text crop, console, and lint.
- `handoff_target`: self-contained HTML, screenshots, and revision-bound report.

## Positive composition contract

The working contract above describes acceptance across the task. Every newly
authored web/app direction also carries a source-local
`direction-contract.json`, following `references/visual-quality.md`. It is a
positive composition contract: it declares the primary visual subject, macro
frame, first-viewport goal, zone budget, density, material language, asset
strategy, mobile preservation, priority order, and concrete removals.

The file is canonical authored source and participates in the selected source
hash. It is not a second persistent design state and does not override
`design.cxd.json`. Legacy publications without it remain readable, but a new
direction authored through this skill is incomplete without it.

`preview-check` validates the contract and measures the selected canvas at
`1440x900` and `390x844`:

- `quality-contract-invalid`: malformed fields, unstable ids, a shell used as
  the primary subject, or fewer than two visible `data-cxd-zone` macro regions;
- `primary-subject-not-dominant`: the declared subject is absent or loses
  first-viewport emphasis to supporting content;
- `mobile-primary-subject-lost`: the declared subject disappears on mobile; and
- `zone-budget-exceeded`: visible macro regions exceed the declared budget.

These are draft blockers. Repair the macro frame or rebuild the direction before
opening the Workbench; do not hide them with color, shadow, or decorative detail.

## Operation contract

Persistent operations require `baseRevision`. Supported operations are `setText`, `setClass`, `setStyleToken`, and `setTiming`. `setStyleToken` changes one node binding; it does not mutate the shared token table.

Read the current revision and target id from `design.cxd.json`. A minimal title
operation is:

```json
{
  "id": "op_title_001",
  "op": "setText",
  "target": "hero.title",
  "value": "See the learning signal before the lesson ends",
  "expectedChange": "Only the hero title changes",
  "verification": {
    "regions": ["hero.title", "report.sheet"],
    "viewports": ["desktop", "mobile"]
  },
  "baseRevision": 0
}
```

Use the actual current revision instead of assuming `0`, and keep the operation
file outside the immutable `<project-dir>`. Put the changed target and a stable
neighbor in `verification.regions`; `verification.viewports` names the affected
and regression viewports. The regression state is a required post-patch browser
check, not an operation-schema field. For `setStyleToken`, add the supported
binding `path`; for `setTiming`, use `path` equal to `timeMs` or `durationMs`.
The normative details are in `schemas/operation.schema.json`.

## Verdict contract

- `pass`: no blocking runtime, layout, surface, or delivery findings remain.
- `fixable`: every blocker has a bounded local repair.
- `reject`: the surface, dominant subject, runtime contract, or motion spine must be rebuilt.

Every local patch rechecks the changed region, a neighbor, the affected viewport, and one regression state.

Overflow and clipping are visual assertions over the named full-stage and region
screenshots. Record them in the working notes and handoff. Any failure becomes a
`blocking` layout finding; do not invent extra verdict fields.

After the automatic report and manual visual inspection pass, create this
publication-external verdict. Its ordered arrays and reference role must exactly
match `verification/report.json`:

```json
{
  "status": "pass",
  "blocking": [],
  "warnings": [],
  "evidence": {
    "artifact": "canvas.html",
    "viewports": ["1440x900", "390x844"],
    "states_or_beats": ["poster", "evidence", "fold", "final", "pause", "replay", "reduced-motion"],
    "regions": ["full-stage", "report.sheet", "report.summary"],
    "screenshots": [
      "verification/screenshots/desktop-poster.png",
      "verification/screenshots/desktop-evidence.png",
      "verification/screenshots/desktop-fold.png",
      "verification/screenshots/desktop-final.png",
      "verification/screenshots/mobile-final.png",
      "verification/screenshots/material-report-sheet.png",
      "verification/screenshots/dense-report-summary.png",
      "verification/screenshots/reduced-motion.png"
    ],
    "console": "clean",
    "lint": "clean",
    "reference_role": "none"
  },
  "next_action": "export"
}
```

Run source lint with:

```bash
python3 .agents/skills/codex-design/scripts/design_lint.py --surface web/app workbench
python3 .agents/skills/codex-design/scripts/design_lint.py --surface animation-demo <project-dir>/canvas.html
```

Run from the repository root. The first command is the Task 9 web/app Workbench
gate; the second is the V1 animation artifact gate. The lint implementation is
owned by this `codex-design` skill and does not depend on a separate acceptance
skill or a machine-specific path.
The surface is explicit; local CSS motion in a web/app must not route it through
animation-only stage and timeline checks.

Ready for export means the automatic verification report is `pass`, the in-app
Browser and lint inspection has no blocking finding, and the atomic
`design-gate` command has published `verification/design-gate.json` for the
current revision, artifact, report, and evidence hashes. V1 hands off the
self-contained HTML and its bound evidence; it does not create an external
export package.

## web/app Workbench evidence

### Draft-first web/app workflow contract

Read `status` at the start and on every resumed turn. Ask only questions whose
answer would materially change surface, audience, content, reference role, or
target. Initialize one direction, render it, run `preview-check`, open the
Workbench, label the result a draft, and pause for reaction. Apply conversation
feedback and pending comments with revision-checked `workspace-op`. Explain the
comparison dimension before using `add-direction`, and add alternatives only on
demand.

**Run verification** records an exact current intent. Codex then runs the full
verifier, lint, and manual visual gate. A current pass reveals the separate
**Hand off to Codex** action, which creates a request but never changes the
target. Codex conversation must read the request and re-check target drift before
any target implementation.

The web/app report and verdict use the same `1440x900` and `390x844` viewports,
but bind Workbench interactions rather than animation beats. Ordered states are:

```json
["browse", "annotate-preview", "annotate-composer", "adjust", "tweaks-simple", "tweaks-pro", "tweaks-code", "directions", "comment-pin", "rollback", "reduced-motion", "activity-open", "feedback-pending", "feedback-processing", "feedback-needs-input", "verification-waiting", "verification-running", "verification-pass", "verification-fail", "handoff-ready"]
```

Ordered regions are:

```json
["full-canvas", "hero.title", "workbench.controls"]
```

The exact screenshot list is:

```json
[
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
  "verification/screenshots/desktop-handoff-ready.png"
]
```

The web/app verdict keeps the animation verdict's top-level fields and uses these
ordered arrays verbatim. `artifact` remains `canvas.html`; its hash is the
selected direction artifact. The gate is current only when selected direction,
revision, report, screenshots, and artifact still match.

## Web/app operation and generation boundary

Annotate comments, `adjustNode`, direction status/selection, snapshots, and
rollback are structured workspace operations with `baseRevision`. Browser
preview is transient; only Save publishes a new revision. Rollback always
publishes a new revision from an immutable snapshot.

The Workbench **Hand off to Codex** action is allowed only after explicit
verification intent, passing verification, a current gate, resolved feedback,
and target-baseline hash check. It creates
a local generate-request binding the target baseline, `.cxd`, selected direction
source/artifact, accepted diffs, snapshot, report, gate, and evidence. It never
applies a target diff; Codex conversation owns that separate implementation step.
If a later workspace operation is accepted, the new publication resets
generation to idle and omits the old current request. Historical publication
objects remain immutable; the new revision must be verified, gated, and
manually requested again.

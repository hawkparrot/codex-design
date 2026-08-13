---
name: codex-design
description: Use when Codex needs to explore, annotate, visually tweak, verify, or hand off a local web/app or animation design through a revisioned HTML artifact and canvas-first Workbench.
---

# Codex Design

Use Codex conversation as the reasoning and implementation entry. Use the local
Workbench for visual inspection, component recognition, annotation, reversible
tweaks, direction choice, and evidence—not as a second chat surface.

The deterministic command surface is `codex-design init`, `codex-design init-web`,
`codex-design status`, `codex-design render`, `codex-design preview-check`,
`codex-design workbench`, `codex-design workspace-op`, `codex-design add-direction`,
`codex-design patch`, `codex-design verify`, and `codex-design design-gate`.
Inside this repository, invoke those commands through the checked-in npm script
as shown below.

## Before changing files

1. Read the repo `AGENTS.md`, `IMPLEMENTATION_STATUS.md`, and any active claim files.
   Before a handoff that may affect an accepted result, read
   `.agents/constraints/ACTIVE.md`, then read every referenced baseline record
   and the canonical forms in
   `references/accepted-result-constraints.md`. If the active record is missing,
   stale, or cannot be matched to the requested scope, stop with
   `baseline_missing` or `scope_unclear` rather than letting an execution agent
   infer the constraint from conversation history.
2. Classify the request as `web/app`, `animation-demo`, `deck/document`, or `hybrid`.
3. This runtime supports `web/app` and `animation-demo`. Stop with a structured
   `unsupported_surface` result for `deck/document` or `hybrid`; do not disguise
   either as another surface.
4. At the start and every resumed turn, run
   `npm run codex-design -- status <project-dir> --json` when a project exists,
   then classify or refresh the working contract from `references/contracts.md`.
5. Ask only material questions when missing surface, audience, content, reference
   role, or target would create a different product. Do not require the user to
   accept a written brief before seeing the first draft.
6. Treat an unclear supplied screenshot or concept as a structural reference.
7. For `web/app`, read `references/visual-quality.md`. For a vague or fictional
   prompt, choose a credible user decision and make the rendered surface prove
   it instead of inventing explanatory copy.

## Commit the visual direction

Before authoring a new web/app direction, choose one primary subject, one
composition archetype, one material language, an asset strategy, and explicit
deletions. Put that decision in `direction-contract.json` at the direction source
root. The `primaryNodeId` must name the visual subject, not a page or application
shell. Mark only two to five macro regions with `data-cxd-zone`.

Build complete interactive HTML; do not stop at a concept image. When the subject
should be recognizable, use a real local asset or a purpose-generated asset
rather than decorative geometry that merely suggests one. Judge the macro frame
at thumbnail size before adjusting color, shadow, or micro detail. Newly authored
sources without the contract are incomplete; legacy publications remain
readable for compatibility.

## Web/app Workbench flow

Author one direction by default. Preserve the real target's content and
functions, keep resources local, and expose exactly one stable `data-cxd-node`
for every editable element. Author `direction-contract.json` and the matching
`data-cxd-zone` regions before initializing the workspace.

Run:

```bash
npm run codex-design -- init-web <target-dir> \
  --project <slug> \
  --request "<design request>" \
  --direction <id>:<name>:<direction-source-dir>
npm run codex-design -- render <target-dir>/.codex-design/<slug>
npm run codex-design -- preview-check <target-dir>/.codex-design/<slug>
npm run codex-design -- workbench <target-dir>/.codex-design/<slug> --port 0
```

Open the printed loopback URL in the in-app Browser, call the visible result a
draft, and pause for the user's reaction before creative expansion or final
verification. Browse starts canvas-first with both drawers closed. Use the
direction trigger only when comparing systems. Treat
`quality-contract-invalid`, `primary-subject-not-dominant`,
`mobile-primary-subject-lost`, or `zone-budget-exceeded` as a composition
failure, not a request for cosmetic polish.
The toolbar has one **Annotate** entry: use it to recognize and preview a
component before opening the right inspector. Selected components expose
**Comment** and **Adjust**; Adjust contains Simple, Pro, and Code for structured
visual edits. Save creates a revision and immutable snapshot; Discard restores
exact committed pixels; rollback creates a new revision. The direction chooser
shows real local canvas previews, not text-only descriptions or fabricated cover
art.

The Workbench writes only the local `.codex-design` publication. It does not write the target project.

For an existing project Workbench, `workbench <project-dir> --present` returns a healthy existing loopback URL or starts a fresh local server when its descriptor is stale. After a new draft, direction revision, rollback, verification result, handoff result, or `needs-input` outcome, call it. In Codex Desktop, this is incomplete until the agent calls `codex_app__open_in_codex` with the returned browser URL: this presents a closed Workbench again in the calling task. When the in-app Browser reports a tab already on that exact URL, use its provider tab id with the same host action to focus it rather than opening a duplicate. In CLI-only use, print the returned URL and state that the host must open it. Do not present for heartbeats, watch leases, SSE refreshes, or an unchanged pending count.

## Accepted-result conversation handoff

When the user explicitly accepts a result, the main agent records a baseline
receipt with the exact artifact/revision, observable decisions to preserve,
open areas, and evidence. A test pass, screenshot, or agent self-report is not
user acceptance. Write the immutable receipt to
`<project-root>/.agents/constraints/accepted-results/<baseline-id>.md` and update
the scope mapping in `<project-root>/.agents/constraints/ACTIVE.md`; create the
recovery index from `references/accepted-result-constraints.md` when the project
does not have one. Never overwrite an older receipt during supersession.

Later feedback is first translated into an incremental delta; do not forward
the latest sentence as if it were a new direction. Every related handoff must
copy the complete baseline record, then add the allowed delta, protected result,
forbidden actions, exact start point, done criteria, validation evidence, and
the rule to stop on conflict. A baseline id or file path alone is insufficient.
Integration must attach preservation evidence as well as change evidence. The
execution agent returns this acknowledgement before editing:

```yaml
constraint_ack:
  baseline_id: <active baseline id>
  changing: <exact target>
  preserving: <protected result>
  conflict: none
```

If the agent cannot acknowledge precisely, or the delta would break the
baseline, report `constraint_not_acknowledged` or `constraint_conflict` with
`edits_made: none`. Integration requires both change evidence and preservation
evidence. Only explicit user language authorizing a replacement or redo may
start supersession; keep immutable history and unreleased constraints intact.

## React and revise

At the start of every resumed turn, read `status` again. Process conversation
feedback plus pending comments with a revision-checked `workspace-op`; re-read
status after a revision conflict instead of guessing. Adjust Save remains a
direct user operation. While the current design review is active, maintain a
sequence of bounded `watch` calls (100-60,000 ms) and claim/process each new
comment. Only that active loop makes the Workbench label **Send to Codex**
truthful; otherwise it says **Save for next Codex turn** and `pending` stays
durable local work. Never imply that saving feedback wakes an ended task.
A bounded watch remains limited to the current Codex task; durable pending work
waits for a later turn.

Use `adjustNode` only for the selected node. For page, region, structure, or
source-level feedback, author a confined replacement source and run
`revise-direction <project-dir> --direction <id> --source-dir <source-dir> --base-revision <n>`
instead of adding a fake alternative. The revision is atomic and is valid
same-direction evidence for resolving page or region feedback. A no-change
response becomes `needs-input`; only **Keep current and resolve** closes it
without a design change.

Only after explaining the comparison dimension, add one or two alternatives on
demand. Each alternative must change the macro frame enough to read differently
at thumbnail size; palette, radius, or card reskins are not separate directions.
Author a confined local source and its own composition contract, then run:

```bash
npm run codex-design -- add-direction <project-dir> \
  --direction <id>:<name>:<direction-source-dir>
```

Never exceed three directions. Render and preview-check the new publication;
the direction drawer compares real local canvases.

## Create an animation project

Run:

```bash
npm run codex-design -- init <source-dir> --project <slug> --surface animation-demo --request "<request>"
```

The generated project directory is `<source-dir>/.codex-design/<slug>`.

Inspect the imported `tokens.json`, `components.json`, local assets, and generated
`design.cxd.json`, then run `render`. The generated project is an immutable
publication: do not edit files under `<project-dir>` directly. Represent every
post-`init` local user change as an operation.

## Render and inspect animation

Run:

```bash
npm run codex-design -- render <project-dir>
```

Open `canvas.html` in the in-app Browser. Judge the artifact at desktop and mobile size. The working contract's `primary_subject` must stay dominant at thumbnail scale; controls and text cannot compete with it.

## Apply an animation operation

Create an operation JSON using the exact shape in `references/contracts.md`.
Read `meta.revision` and the stable node id from the current `design.cxd.json`
immediately before writing it. Keep the operation file outside `<project-dir>`.

Run:

```bash
npm run codex-design -- patch <project-dir> --operation <operation.json>
```

Confirm the target changed, the declared stable neighboring region did not regress, the node id remained stable, the reversible diff exists, and one regression viewport/state still renders correctly.

## Process Run verification

The same skill owns verification. Run the exact verifier only after an explicit
**Run verification** intent exists for the current revision. A verification
request creates intent evidence only; it does not create a handoff request.

Run:

```bash
npm run codex-design -- verify <project-dir>
python3 .agents/skills/codex-design/scripts/design_lint.py --surface web/app workbench
python3 .agents/skills/codex-design/scripts/design_lint.py --surface animation-demo <project-dir>/canvas.html
```

Run the `web/app` lint command for the Workbench and the `animation-demo`
command for an animation publication. The surface is explicit; ordinary local
CSS motion in a web/app must not route it through animation-only stage and
timeline checks.

For `web/app`, inspect desktop/mobile Activity closed/open, pending/processing/
needs-input feedback, waiting/running/pass/fail verification, handoff-ready,
Annotate preview and composer, selected Comment/Adjust, the legacy-named Tweaks
Simple/Pro/Code evidence states, real direction previews, comment pin, rollback,
and reduced motion. For `animation-demo`, inspect
the generated desktop, mobile, beat,
material, and dense-text screenshots. In both cases check the console, local-only
network, overflow, clipping, unique stable nodes, and exact report status. Use
bounded operations when the direction is sound; rebuild when the surface,
dominant subject, macro frame, or motion spine is wrong.
The bundled lint requires the explicit project surface; do not infer an
animation surface from the presence of ordinary web/app motion.
`polish` and `regenerate` remain repair decisions, not CLI commands.

Process the verification intent and publish the exact current report, lint
result, manual visual verdict, and gate. Do not hand off while verification is `not-run`, `fixable`, or `reject`.
A passing command without visual inspection is not sufficient. Do not route
this acceptance work into a separate product workflow.

Run the skill-owned source lint from the repository root with the explicit
surface contract:

```bash
python3 .agents/skills/codex-design/scripts/design_lint.py --surface web/app workbench
```

For an animation artifact, use `--surface animation-demo` and pass its rendered
`canvas.html`. This lint is an internal dependency of `codex-design`; it does
not require another skill.

## Publish the visual gate

After the automatic report passes, finish the desktop/mobile/state inspection and
lint checks described in `references/contracts.md`. Copy the exact verdict shape
from that reference, keep its evidence byte-for-byte aligned with
`verification/report.json`, and write it to a JSON file outside the immutable
publication. Then run:

```bash
npm run codex-design -- design-gate <project-dir> --verdict <verdict.json>
```

The command atomically publishes the revision-bound gate at
`verification/design-gate.json`. Do not write that file directly. Treat the
artifact as ready for export only when this command succeeds and the current
publication still contains the passing report, all named evidence, and the gate.

## Process Hand off to Codex

Only after the user explicitly chooses **Hand off to Codex** and the current
intent, report, lint, manual gate, feedback, and drift checks pass, create the
local request. Read the generate request, check target drift, and return to the
Codex conversation before proposing or applying any target change. The request
does not write the target project, and target implementation is a separate
user-visible action.

Return the project and selected artifact paths, current revision, operation and
snapshot history, verification report, screenshot paths, console/lint result,
`verification/design-gate.json`, generate request when created, and a fresh
target hash. Update `IMPLEMENTATION_STATUS.md` inside this repository.

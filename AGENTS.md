# Codex Design Agent Instructions

## Source of truth

- `.codex-design/<project>/design.cxd.json` is the only persistent source of design intent.
- Direction `source/` is canonical authored visual source. Generated canvas files and verification reports are derived evidence.
- Codex conversation is the reasoning entry. The Workbench must not duplicate chat or write a target project directly.
- The default web/app loop is draft-first: author one direction, run `preview-check`, show the draft, and pause for reaction.
- Every new web/app direction includes `direction-contract.json` and two to five visible `data-cxd-zone` macro regions.
- **Run verification** records exact intent. **Hand off to Codex** is a separate explicit action after the report and gate pass.

## Accepted-result constraints

Before changing a result the user has already accepted, read the target project's
`.agents/constraints/ACTIVE.md` and its referenced Accepted baseline. Carry the
complete baseline and allowed delta into any handoff, require `constraint_ack`
before editing, and stop on a conflict instead of replacing the accepted result.

## Verification

- Prefer test-first changes and the smallest sufficient implementation.
- Run `npm run typecheck`, `npm test`, and `npm run build` before a milestone is complete.
- For frontend work, verify desktop and mobile layouts, interactions, console, overflow, clipping, reduced motion, and the final design-verification verdict.
- Do not report success while `verification/report.json` is `fixable` or `reject`.

# Accepted-result constraint forms

These forms make a user-accepted result explicit in the Codex conversation
handoff. They constrain agent work; they do not create Workbench state, modify a
`.cxd` source, or replace the target project. Persistent records only reference
the canonical artifact, revision, and evidence.

## Baseline receipt

Create one when the user explicitly accepts a result. Do not infer acceptance
from a passing test, screenshot, or agent self-report.

```yaml
baseline_id: ARB-<date>-<scope>-<sequence>
applies_to:
  project: <project path or id>
  scope: <page, feature, component, or exact file set>
accepted_result:
  artifact: <canonical artifact/source path>
  revision_or_commit: <exact revision, commit, snapshot, or publication>
  evidence: <user-visible result, screenshot, report, or test>
must_preserve:
  - <observable structural or product decision>
open_for_change:
  - <area explicitly left flexible>
forbidden_without_user_supersession:
  - replace the accepted direction
  - regenerate or rebuild the whole accepted scope
  - alter unaffected accepted content
accepted_at: <timestamp>
accepted_by: user
supersedes: <older baseline id or null>
```

Unmentioned regions are preserved by default. “Keep the style” is not enough:
preservation must name observable content, structure, behavior, visual system,
responsibility, or evidence level.

Persist the receipt at
`<project-root>/.agents/constraints/accepted-results/<baseline-id>.md`, then map
its exact project/scope and record path in
`<project-root>/.agents/constraints/ACTIVE.md`. Create the directory, its
`README.md`, and `ACTIVE.md` when absent. Baseline records are immutable: a
later accepted replacement gets a new id and `supersedes` link; update only the
active scope mapping. These files recover conversation constraints and reference
the canonical result—they do not copy design source or Workbench state.

## Incremental delta handoff

Use this complete order for every related `luna_worker` or execution-agent task:

```yaml
goal: <specific requested change>
accepted_baseline:
  baseline_id: <active baseline id>
  applies_to:
    project: <project path or id>
    scope: <page, feature, component, or exact file set>
  accepted_result:
    artifact: <exact accepted artifact/source path>
    revision_or_commit: <exact accepted revision, commit, snapshot, or publication>
    evidence: <accepted user-visible result and evidence reference>
  must_preserve:
    - <every applicable observable accepted decision, copied without weakening>
  open_for_change:
    - <area the user explicitly left flexible>
  forbidden_without_user_supersession:
    - <every applicable forbidden action from the baseline>
  accepted_at: <timestamp from the baseline>
  accepted_by: user
  supersedes: <older baseline id or null>
current_user_request: <faithful user wording>
allowed_delta:
  targets: <exact nodes, regions, files, behaviors, or states>
  expected_effect: <what the user should observe>
  allowed_consequences: <named adjacent effects>
must_preserve:
  - <all applicable baseline constraints>
protected_result:
  - <the observable accepted result that must remain intact>
forbidden:
  - no new direction
  - no whole-scope regeneration
  - no unrelated cleanup or redesign
start_from: <exact accepted artifact, revision, commit, or worktree>
done_when:
  - requested delta is observable
  - applicable baseline constraints still hold
  - change and preservation evidence are attached
validation: <tests, exact diff, screenshots, states, or recovery path>
conflict_rule: stop without editing and report constraint_conflict
```

Copy the full active record into `accepted_baseline`; do not summarize or weaken
its scope, accepted result, preservation rules, open areas, prohibitions, or
decision lineage. The handoff must also include the protected result and delta,
not only a pointer to this file or an id.

## Execution acknowledgement

The agent sends this before any edit:

```yaml
constraint_ack:
  baseline_id: <id>
  changing: <exact target>
  preserving: <protected result>
  conflict: none
```

If it cannot fill this accurately, return `constraint_not_acknowledged` with
`edits_made: none`.

## Conflict and preservation outcomes

```yaml
status: constraint_conflict
baseline_id: <id>
conflicting_request: <exact request>
would_break:
  - <specific accepted decision>
smallest_decision_needed: <one user decision>
edits_made: none
```

The main agent independently checks both change evidence and preservation
evidence. If the candidate changed the requested area but damaged an
unauthorized area, reject it as `preservation_failed`; do not keep patching a
drifted candidate—restart from the accepted baseline.

## Authorized supersession

Only explicit user authorization to replace, abandon, or redo the baseline can
produce this receipt:

```yaml
supersession_authorized:
  current_baseline: <id>
  user_authorization: <exact wording>
  decisions_being_released:
    - <accepted decision now allowed to change>
  evidence_that_will_become_historical:
    - <report, screenshot, test, or artifact>
  new_exploration_scope: <isolated scope>
```

The old baseline remains immutable and recoverable. A new baseline is created
only after the user accepts the replacement, with `supersedes` pointing to the
old id; constraints not explicitly released continue to apply.

## Stop states

Use `baseline_missing`, `scope_unclear`, `constraint_not_acknowledged`,
`constraint_conflict`, `preservation_failed`, or
`supersession_not_authorized` as applicable. None is a completed result and none
permits a “just show a new version” bypass.

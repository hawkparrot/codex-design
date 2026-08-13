# Visual Quality Decision System

This is a composition decision system, not a Tidewatch, map, dashboard, or
Claude-style template. It should produce different-looking designs for different
problems while preserving the same level of visual judgment.

## Turn a brief into a visual decision

When the brief is vague or fictional, choose a credible user, the decision they
need to make, and the operating state or data story that makes that decision
visible. Do not explain the invented product with process narration. Make the
screen itself demonstrate the premise.

Before authoring markup, commit to:

1. one recognizable primary subject;
2. one composition archetype and one material language;
3. two to five macro regions, each marked once with `data-cxd-zone`;
4. an explicit density and asset strategy;
5. a mobile rule that preserves the subject rather than merely stacking every
   desktop block; and
6. concrete elements to remove.

If the design needs a recognizable subject—a place, object, person, device,
product, or illustrated scene—use a real local asset or a purpose-generated
asset. Do not substitute a vague hand-drawn SVG, arbitrary blob, or decorative
geometry. Data and typography may be the subject only when the brief genuinely
calls for them.

Build complete interactive HTML with responsive states and real controls. A
concept image may inform the structure, but it is not the deliverable.

## Required source contract

Every newly authored web/app direction includes `direction-contract.json` at
the root of its canonical `source/` directory:

```json
{
  "schemaVersion": 1,
  "primaryNodeId": "map.field",
  "primarySubject": "The live coastal condition field",
  "compositionArchetype": "Map-first field with one compact decision rail",
  "firstViewportGoal": "Risk location and severity are obvious before details",
  "zoneBudget": 3,
  "density": "balanced",
  "materialLanguage": "Muted hydrographic paper with precise instrument ink",
  "assetStrategy": "data-native",
  "mobilePreservation": "Keep the map above the fold and collapse the rail",
  "priorityOrder": ["map.field", "risk.summary", "time.control"],
  "mustRemove": ["process narration", "generic statistic cards", "decorative blobs"]
}
```

The fields mean:

- `"primaryNodeId"` is the stable `data-cxd-node` on the actual visual subject.
  It cannot be the page body, application shell, or a wrapper whose only virtue
  is covering the viewport.
- `"primarySubject"` names the thing a person should remember at thumbnail size.
- `"compositionArchetype"` states the spatial idea, not a style adjective.
- `"firstViewportGoal"` states what must be understood before scrolling.
- `"zoneBudget"` is an integer from 2 to 5 and caps visible macro regions.
- `"density"` is `sparse`, `balanced`, or `dense`.
- `"materialLanguage"` defines one material language for the whole direction.
- `"assetStrategy"` is `real-local`, `generated-purposeful`, `data-native`,
  `typographic`, or `none`.
- `"mobilePreservation"` says what remains dominant at `390x844`.
- `"priorityOrder"` lists 2 to 5 unique stable node ids, primary first.
- `"mustRemove"` lists 1 to 8 concrete exclusions for this direction.

Use `data-cxd-zone` only on macro regions. Do not place it on every card,
paragraph, or control just to satisfy the counter.

## Alternatives must change the composition

Name one comparison dimension before adding alternatives. A valid set might be
map-first versus curve-first versus event sequence. The macro frame must differ
at thumbnail size; a new palette, typeface, card radius, or shuffled sidebar is
not a distinct direction.

Do not create alternatives merely to reach a count. One strong draft remains the
default, and the user asks for comparison when it would help.

## Preview gate and manual judgment

`preview-check` reads the contract from the hashed selected source and measures
the real rendered first viewport at `1440x900` and `390x844`. It blocks a missing
subject, weak primary dominance, a lost mobile subject, invalid stable ids, and
a visible zone count outside the declared budget.

The runtime cannot reliably judge whether materials are coherent, whether a
photo is semantically correct, or whether the chosen subject is actually worth
showing. Inspect those in the in-app Browser. Repair in this order: macro frame,
focal hierarchy, density, material language, typography, then micro detail.
Changing color or shadows before those decisions is not a quality repair.

Rebuild rather than polish when the subject is not recognizable, the macro
frame has no clear focal point, a strong asset has been demoted into a small
card, material languages conflict, supporting copy explains the brief, or
alternative directions look identical as thumbnails.

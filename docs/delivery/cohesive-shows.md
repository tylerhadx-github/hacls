# Cohesive shows (quality bar)

Living contract for **Generate Show** so auto-choreography reads as planned, not random.

Design rules (palette, one lead layer, deterministic regenerate, cue budgets) live in [`.agents/skills/light-show-design/SKILL.md`](../../.agents/skills/light-show-design/SKILL.md) and [`reference.md`](../../.agents/skills/light-show-design/reference.md).

## Quality bar

A generated show passes when:

1. **One sentence per section** — e.g. "Verse: purple breathe; Chorus: gold ripple + hit."
2. **Same input → same cues** — Variation is a user choice (1/2/3), never `Math.random()` on Regenerate for planned themes.
3. **Alive but budgeted** — local lights change at tier rates; cloud/relay respect transport limits.
4. **`yarn check:choreography`** — headless regression for palette lock, phrase sections, budgets, aliveness.

## Pipeline (composer model)

```
Analyze → Song Plan (contiguous regions + energy arc)
       → Base + Motion (sceneChoreographer / buildLocked)
       → Accent Moments (momentLibrary) + optional Pulse Lock / piano_keys
       → Locked strip motion (Scroll / Wave / PianoKeys on segmented strips)
       → compose (thin + transport spacing once)
       → export / 3D preview
```

| Piece | Code |
|---|---|
| Song Plan + energy arc | `frontend/src/services/songPlan.ts` |
| Base / motion choreography | `frontend/src/services/sceneChoreographer.ts` |
| Planner entry | `frontend/src/services/planShow.ts` → `planShowDetailed` / `composePlannedShow` |
| Moment library (VFX) | `frontend/src/services/momentLibrary.ts` |
| Locked strip motion | `frontend/src/services/lockedStripMotion.ts` (calm=Scroll, groove=Wave, peak=fast Wave; palette segmentColors) |
| Composer glue | `frontend/src/services/showComposer.ts` |
| Director summary | `frontend/src/services/showDirector.ts` |

## Snapshots

Run `yarn check:choreography` after choreography changes. For a manual song snapshot, regenerate a known library show twice with Variation 1 and confirm identical cue counts / section labels, then record dead-air % from the Step 3 sync panel.

## Out of scope

Pixel/xLights blend layers, stem separation on HA, Whisper inside analyze.

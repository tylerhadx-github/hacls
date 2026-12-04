# Light show design reference

Numbers and worked examples for [`SKILL.md`](SKILL.md). Rates are the ones this repo enforces today; check the source before relying on them.

## Rates and budget

| Limit | Value | Source |
|---|---|---|
| Calls per song, palette-locked planned show | ceiling `lockedCueBudget` = 8.5 cues per second of song times 1 / 1.5 / 2 (Sparse / Normal / Dense), 1.5 times that with Pulse Lock's higher ceiling; about 1000 cues for a 2-minute song on Sparse. The UI warns per transport (local calls against this budget, cloud 10 per minute per device, relay one per 6 s plus 2) | `lockedCueBudget` in `sceneChoreographer.ts`, `evaluateCallEstimateWarning` in `showCallEstimate.ts` |
| Calls per song, other themes | warning above 300 (the old rule; the locked rules above do not apply) | `CALL_ESTIMATE_WARNING_THRESHOLD` |
| Minimum hold per light | Non-locked themes: Sparse 1.0 s, Normal 0.5 s, Dense 0.25 s (`EFFECT_DENSITY_MIN_HOLD`). Palette-locked shows: fast local 0.3 s, LIFX 1.5 s, cloud 2 s, plugs 6 s, with a 0.25 s safety net (`LOCKED_THIN_HOLD`) | `effectDensity.ts`, `LOCKED_*` in `sceneChoreographer.ts`, `planShow.ts` |
| Spacing between cues per light | local LAN 0 s, cloud 2.0 s, relay 0.5 s | `TRANSPORT_MIN_CUE_SPACING` in `types/models.ts` |
| Cloud cues per section (locked) | at most 4, and a sliding cap of 10 calls per minute per device | `LOCKED_CLOUD_CUES_PER_SECTION`, `CLOUD_MAX_CALLS_PER_MINUTE_PER_DEVICE` |
| Strip scenes (locked) | a section of 8 s or more, a strip's scene cues 7 s or more apart (a scene is a cloud call) | `SCENE_MIN_SECTION_SECONDS`, `SCENE_MIN_GAP_SECONDS` |
| Premade-first | one command per light per section | `sceneChoreographer.ts` |
| Pulse Lock default | on for a NEWLY generated show: scope `peaks`, the default (not 1.5x) ceiling, band routing off. A saved show with no stored pulse settings is an old show and stays off, so re-planning it gives the cues it always gave. Measured on Carol, peaks scope: off 74.9% dead air and reactivity 35, on 31.7% and 51 | `DEFAULT_PULSE_LOCK_SETTINGS` / `LEGACY_PULSE_LOCK_SETTINGS` in `pulseLock.ts`, `docs/delivery/pulse-lock.md` |
| Pulse Lock band routing (opt-in, default off) | each pulsing light follows its own band's pulse: long strips (1 m or more), trees and bushes the bass; short strips, other fixtures and bulbs the mids; small accent lights (sconce, window) the highs, but a slow-class light such as LIFX never gets the highs. A light's own `pulseBand` wins. Lights on different streams cannot share a grouped call, so it raises the call count; the shared ceiling still applies | `autoPulseBand` in `pulseBandRouting.ts`, `docs/delivery/pulse-lock.md` |
| Pulse Lock scene sections (opt-in, default `keep`) | a strip that runs a Govee scene sits the section out of Pulse Lock, so the notes are ignored on the most visible lights. `pulse` ("Pulse on notes instead"): in a section skipped ONLY because every pulse light runs a scene, the strip's scene cue becomes a plain colour cue in the section colour on its local entity and the pulses run there; that section only. Fewer cloud calls (a scene is a cloud call), more local calls under the same shared ceiling; a section whose pulses the budget drops keeps its scenes. Music modes, LIFX effects and sections where another light already pulses are left alone. A strip that gets no flash keeps its scene. Not recommended for live evening shows: HA's `effect` state became `null` after one local colour call (the strip itself was not watched), the Govee LAN rate limit is unknown, and pulse mode sends about 700 grouped local calls on Carol (busiest second 13 calls) until a user-approved LAN burst test is done | `pulseSceneSections.ts`, `pickLanes` in `pulseLock.ts`, `docs/delivery/pulse-lock.md` |
| Visual concept `piano_keys` (opt-in, default None) | each note lights the strip for its pitch register, low to high across the in-show local fast strips (placement order), so the strips play the melody like a keyboard. Needs 2 or more such strips, else the select is disabled with the reason. When strips outnumber distinct pitch clusters the largest cluster is split by rank so every strip is used. A section whose onsets are under 60% confident in pitch uses the band-tilt fallback; calm sections run at half rate; slow lights (LIFX), cloud lamps and plugs get no per-note cues. Runs before Pulse Lock, which skips the lights it drives and shares the call ceiling. Measured on Carol: intro rho 0.93, key coverage 100% on 3 strips; in the browser on a 2-strip rig, rho 0.61 over the full song. Not judged on real lights | `visualConceptPass.ts`, `visualConceptPianoKeys.ts`, `docs/decisions/ADR-010-visual-concepts.md`, `docs/delivery/visual-concepts.md` |

Rough call math for a 2:14 song with 15 lights: a per-beat design at 120 BPM is about 270 beats times several lights, which is thousands of cues. A palette-locked planned show (134 s on Sparse) may use up to about 1140 cues across all lights, which is a ceiling, not a target; the motion slows down in whole steps to fit it. Calls are fewer than cues when simultaneous lights of one integration are grouped into one call.

## Pacing a section by energy tier

| Tier | Brightness | Strips | Bulbs | Plugs |
|---|---|---|---|---|
| Calm | 40-55% | slow brightness wave (at least 3.5 s per step), one fade toward the second colour | held, or one look per section | alternate, mostly off |
| Groove | 75-85% | a colour step on each bar with a ripple | on-beat chase of the section colour | on in pairs |
| Peak | 100% | white accent on the opening bar, then 4 burst bars (A, B, A, B) and 2 dark rest bars | brief accent pulse then hold | all on |

## Worked example (Advent: purple and gold)

Song 2:14 at 90 BPM, phrases of 8 bars (about 21 s):

1. Intro (calm): strips scroll purple to gold slowly, bulbs hold purple at 45%, plugs off.
2. Verse A (groove): strips wave purple and gold, one gold bulb leads left to right each bar, plugs alternate.
3. Chorus (peak): strips wave with white on the downbeat, all bulbs gold with one accent pulse then hold, all plugs on.
4. Verse A repeats: identical to the first Verse A.
5. Chorus repeats: identical to the first Chorus.
6. Outro (calm): back to the intro look, plugs fade off in order.

That reads as a show: purple under the verse, gold in the chorus. Nothing uses a third color.

## Common mistakes and the fix

| Symptom | Likely cause | Fix |
|---|---|---|
| Every light different | per-light random effects | one pattern family per section, one lead |
| Colors outside the theme | colorloop, Govee scenes, rainbow modes | palette-locked patterns; scenes only from the per-theme allowlist; effects freely only for multicolor themes |
| Flat for the whole song | one detected section | phrase sections, group similar phrases |
| Frantic | per-beat flips | change on bars and section boundaries |
| Regenerate gives a different show each time | `Math.random()` | seeded variation chosen by the user |

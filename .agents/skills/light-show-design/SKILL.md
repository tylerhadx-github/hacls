---
name: light-show-design
description: Design principles and a review checklist for what makes an LED Christmas light show look planned instead of random (palette discipline, song structure, roles per light type, restraint, repetition, call budget). Use when changing or reviewing choreography, themes, palettes, the auto-generator, section detection, or effect density, when a user says a show looks random, busy, or flat, or when picking colors and effects for a song.
---

# Designing a good LED light show

A show looks good when a viewer can tell what the lights are doing and why, and it looks alive: lights blink, travel and rest. It looks random when many things change at once with no pattern, and it looks dead when it holds one look for a minute. Everything below serves two tests: it must be **alive** (measure it: changes per second per light, share of dark time), and it must pass this one: **could you describe the show in a sentence per section?** ("Purple breathes under the verse, gold chases in the chorus, everything flashes on the drop.")

General LED knowledge (pixel power budgets, wiring, xLights/Vixen/FPP workflow, troubleshooting) is in the separate `led-light-shows` skill. It targets pixel controllers; this system drives Govee, LIFX and plugs through Home Assistant, so use that skill for hardware questions and this one for choreography. Its brightness advice (20-40% for dense pixel props) does not carry over: here peaks run at 100% and calm sections at 40-55%.

This system's limits shape the design: one command per light per section is cheap on a cloud light, but a local light can take many: the palette-locked show has about 8.5 cues per second of song (about 1000 for a 2-minute song, a ceiling not a target); LAN strips blink on beats, LIFX lamps change at most every 1.5 s, cloud lights need 2 s between cues and get section-level cues only, plugs are relays (a toggle every 6 s). Design deliberate motion on the local lights and keep the rest quiet. See [`reference.md`](reference.md) for numbers and examples.

## The rules

1. **One palette per song.** Pick 2 colors and one accent (white is free). Every light uses only those. A third and fourth color are allowed only for a deliberately multicolor theme. Effects that bring their own colors (LIFX colorloop, Govee twinkle/candlelight/energetic scenes, rainbow modes) break the palette: do not use them with a one-palette theme.
2. **Follow the song's structure.** Quiet sections are slow and dim, loud sections are bright and fast. The contrast between sections is what the viewer reads as "a show". A song with one flat section needs structure imposed (phrases of 8 bars).
3. **Repeat on purpose.** A chorus looks the same every time it comes back; that repetition is what makes it feel written. Same section name, same look.
4. **One layer leads.** At any moment one pattern moves (a chase, a burst, a ripple), and the other lights follow it with the same colour or hold underneath. If three layers each do their own thing on every beat the eye finds nothing to follow. Motion comes from timing, travel and brightness, never from extra colours.
5. **Every light has a job for the whole song.** Roofline strips carry the main color pair. Bulbs answer with the accent. Plugs (trees, bushes) mark energy: on for loud sections, off or alternating for quiet ones. Do not reassign roles per section.
6. **Move with direction; one resting colour per section.** Chases go one way across the house (left to right, ground up) and ripple: strip i changes i beats after strip 0. A palette-locked show gives each section (and each group with the same label) ONE resting colour that every light starts on and the cloud lights hold; neighbouring sections get different colours. The second palette colour appears only as a deliberate pattern (a strip step on the bar, an A/B burst, one slow fade in a calm section) and white only as the opening accent of a loud section. Random order reads as noise.
7. **Save peaks for peaks.** Full brightness, white accents and fast bursts are for the loudest sections and the first beat of a bar. Build into a peak over the last bar (brightness only, in the colour already showing), drop after it (one dark bar). If everything is a peak nothing is.
8. **Allow dark.** Bursts need rests: in a loud section about a quarter to a third of the bars are dark (a 2-bar rest after every 4 burst bars), so the bursts read as bursts. Dim sections make the bright parts land. Dark is an on/off cue, because the exporter drops cues under 15% brightness.
9. **Beat sync on the bar, blink on the beat only where it can be done.** Strips step on the bar. A local LAN light may blink on the beat (lit for a beat, then dim), as a chase of the SAME colour. LIFX lamps and cloud lights never blink: 1.5 s and 2 s apart at the closest. Every cue of the same colour on a light must differ by at least 15 brightness points, or the exporter drops it.
10. **Be deterministic.** The same input gives the same show. Variation is a choice the user makes (Variation 1/2/3), not `Math.random()` on every Regenerate.
11. **Layer for depth.** Foreground (plugs, trees, bushes), midground (roofline strips, windows) and background (bulbs, accent lights) each get their own job, so the house reads as a scene instead of a row of lights.
12. **Hit musical transients, not every frame.** Put sharp changes on snares, bass drops and vocal accents (the onset data), and keep everything between them steady or slow.
13. **Check from the street.** Judge a generated show on the 3D preview or in person from where the audience stands: brightness balance between lights, sightlines, and timing against the audio.

## Choosing parts by light type

| Light | Do | Avoid |
|---|---|---|
| Strips (segments) | Calm: slow breathing waves, one fade to the second colour. Medium: step between the two colours every bar with a ripple. Loud: bursts on the downbeat (colour A, B), a chase one way then the other, 2-bar dark rests | Built-in scenes with their own colors; a colour outside the palette |
| Bulbs (color) | LAN bulbs: on-beat chase of the section colour (lit a beat, then dim). LIFX: the same chase no faster than every 1.5 s. Cloud bulbs: the section colour, a white accent on a loud downbeat, a build-up ramp | Per-beat flips on LIFX or cloud; colorloop |
| Plugs / sockets | Toggle in pairs every 4 or more bars (at least 6 s apart); on for loud sections | Toggling every beat (relay wear, call cost) |
| White strips | Follow energy tier at low brightness | Competing with the colored strips |
| Cloud (`cloud_iot`) lights | Section-level changes only, at least 2 s apart | Anything inside a beat |

## Review checklist

Copy and answer each line when reviewing a theme, generator change, or a generated timeline:

```
- [ ] Every cue color is in the palette (or white). List any that are not.
- [ ] The show has 3+ sections with visibly different energy; a repeated section looks identical.
- [ ] Each light type keeps one role for the whole song.
- [ ] At most one layer changes at a time outside peaks.
- [ ] Peaks are rare (a minority of the song) and preceded by a build.
- [ ] Nothing changes faster than the transport allows (see reference.md) and the cue count is under the per-song budget (about 8.5 per second of song).
- [ ] It is alive: local lights change at least 0.8/s in loud sections, 0.4-0.7/s in medium, 0.1-0.3/s in calm, with dark rests in the loud ones (`yarn check:choreography` prints the table).
- [ ] Regenerating with the same input gives the same effects.
- [ ] The one-sentence-per-section test passes.
```

A cue color outside the palette, per-beat flipping of every light, or a nondeterministic regenerate is a defect to fix, not a style choice.

## Diagnosing "it looks random"

Work down the list and fix the first that applies:

1. Is the song one section? Section detection failed; impose phrase sections before touching colors.
2. Is a legacy per-beat generator running instead of the planned one? `routeForTheme` in `planShow.ts` sends every palette theme and Scene Choreography to the planned path; only Beat Blink and Dynamic (and a theme with no colours) use the per-beat generator, and All Off / Holiday Scenes use no planned generator. Hardware Music Visualizer was removed (device mic; browser audio only). A palette theme with 4 or more colours (Rainbow) or with device effects allowed is planned but not palette-locked.
3. Do native effects or scenes introduce colors outside the palette? In a palette-locked show a strip runs a scene only if it has a `sceneEntityId` and the scene is ticked in that theme's scene allowlist (none ticked by default, kept in the browser). Untick any scene whose colours leave the palette.
4. Are lights getting different effects at the same time? Give them one lead and a shared pattern family.
5. Is it too fast or too many calls? The cue budget slows the motion down in whole steps; Sparse is the default budget, Normal and Dense raise it 1.5x and 2x. For a show that is too still, measure changes per second per light before adding anything.

## Where this lives in the code

`frontend/src/services/sceneChoreographer.ts` (planned generator), `songStructure.ts` / `songPlan.ts` (sections, Song Plan, energy arc), `planShow.ts` + `showComposer.ts` (theme routing, Base/Motion/Accent compose), `momentLibrary.ts` (Accent Moments), `pulseLock.ts` (Pulse Lock pass), `timelineStore.autoGenerateEffects` (Step 3 entry point), `effectDensity.ts` and `TRANSPORT_MIN_CUE_SPACING` in `types/models.ts` (rates), `types/models.ts` `COLOR_THEMES` (palettes). Quality bar: `docs/delivery/cohesive-shows.md` and `yarn check:choreography`.

# Work record

Identifier: lyrics-color-words-v1
Status: IMPLEMENTING
Apps: frontend (Designer Step 3)

## Problem

Want lyric-driven color accents without shipping Whisper/MFA in HACS. Side-chat agreed: import word timings first.

## User value

Import enhanced LRC or timing JSON → regenerate Scene Choreography → color words (red/green/…) flash local-LAN RGB lights.

## Acceptance criteria

- [x] Documented JSON shape `{ version, words: [{ t, d?, w }] }`
- [x] Import JSON + enhanced/plain LRC in Step 3 panel
- [x] Short color-word allowlist → Color cues tagged `colorWord: true`
- [x] Post-pass after Note Chase on Scene Choreography generate
- [x] Persist `lyricWords` on saved shows
- [ ] `yarn build` + `yarn check:lyrics` pass

## Out of scope

Whisper/MFA in HACS, Python analyzer, API-owned word timings (later parent-chat work).

## Final status

IMPLEMENTING

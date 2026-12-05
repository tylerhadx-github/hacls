# Work record

Identifier: lyrics-color-words-v1
Status: READY FOR APPROVAL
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
- [x] `yarn build` + `yarn check:lyrics` pass

## Test evidence

Command: `yarn check:lyrics`
Result: ok

Command: `yarn build` (frontend)
Result: pass

## Out of scope

Whisper/MFA in HACS, Python analyzer, API-owned word timings (next parent-chat work).

## Final status

READY FOR APPROVAL (Designer). Not in a HACS release until packaged.


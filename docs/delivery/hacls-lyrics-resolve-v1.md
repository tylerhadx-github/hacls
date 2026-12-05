# Work record

Identifier: hacls-lyrics-resolve-v1  
Status: IMPLEMENTED (ship with 0.6.7)  
Apps: `custom_components/hacls`, frontend Lyrics Color Words  
Version target: **0.6.7**

## Problem

Color-word shows need word timings; import-only is a dead end for most operators. Analyze stays beats/onsets.

## User value

On the show screen: **Fetch lyrics** → same `{ version, words: [{ t, d?, w }] }` the panel already imports → regenerate Scene Choreography.

## Contract

| Source | Behavior |
| --- | --- |
| `lookup` | LRCLIB (keyless). Sync request; return words or clear miss. |
| `whisper` | Opt-in. Start background job; poll until done. Requires optional `faster-whisper` on the HA host (not a hard HACS requirement). |
| `auto` | Try lookup; on miss return `needsWhisper: true` (do not auto-start Whisper). |

### APIs (admin)

- `POST /api/hacls/lyrics/fetch` JSON `{ source, title, artist?, durationSeconds? }` → lookup/auto result **or** `{ jobId }` when `source=whisper` with multipart `file`
- Whisper: `POST /api/hacls/lyrics/whisper` multipart `file` (+ optional title) → `{ jobId, status }`
- `GET /api/hacls/lyrics/jobs/{job_id}` → `{ status, words?, message?, source }`

Canonical words payload: `{ version: 1, words: [{ t, d?, w }], source, warnings[] }`.

## Non-goals

- Blocking analyze on lyrics
- Shipping `faster-whisper` in default `requirements` (Pi)
- MFA / karaoke alignment packages
- cougar deploy without approval

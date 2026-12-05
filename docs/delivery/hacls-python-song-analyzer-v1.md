# Work record

Identifier: hacls-python-song-analyzer-v1
Status: READY FOR APPROVAL
Apps: Home Assistant (hacls) / frontend (session analyze)

## Problem

HACS cannot run the .NET analyzer. Browser analyze was a bridge; the API should own song understanding.

## User value

Upload a song in the HACLS panel → authenticated `POST /api/hacls/analyze` returns the same `AudioAnalysisResult` shape the Designer already uses.

## Acceptance criteria

- [x] Authenticated multipart POST `/api/hacls/analyze`, field `file`
- [x] Limits 10 MB / 300 s; mp3/wav/m4a/flac via host ffmpeg → wav
- [x] Returns camelCase duration, bpm, timeline, onsets, sections
- [x] SESSION_MODE Designer uses this endpoint
- [x] numpy in manifest requirements; work in executor
- [x] No Whisper; no port 5003 change
- [x] Chunked upload abort past 10 MB; asyncio.wait_for 300 s around the executor job
- [x] Designer HACLS_BUILD=1 succeeds; local WAV smoke via `analyze_audio_bytes`

## Implementation notes

- `custom_components/hacls/audio_analyze.py` — decode + spectral-flux / timeline / sections
- `custom_components/hacls/http.py` — `HaclsAnalyzeView`
- `manifest.json` — `numpy>=1.26.0,<3`, version `0.5.0`
- Session client: `haSessionApi.analyzeSessionAudio` + `audioService` SESSION_MODE branch

## Verification

- Code review: REQUEST CHANGES on first pass (size-after-buffer, timeout, numpy pin, .aac drift) — addressed; no BLOCKING items remained.
- QA: PASS locally (py_compile, WAV smoke duration=4 / timeline=80 / onsets with band+pitch keys, HACLS_BUILD=1). Live HA multipart and ffmpeg non-WAV decode not exercised on the review machine.

## Known limitations

- Host must have `ffmpeg` on PATH for non-WAV uploads.
- Executor job is not cancelled when `asyncio.wait_for` fires (HTTP returns 408; thread may finish in the background).
- Live HA panel upload and cougar deploy not done (needs user approval).

## Final status

READY FOR APPROVAL (GitHub release of 0.5.0; no cougar/HA restart without explicit approval)

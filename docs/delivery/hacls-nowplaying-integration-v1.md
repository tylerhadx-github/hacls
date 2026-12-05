# Work record

Identifier: hacls-nowplaying-integration-v1
Status: READY FOR APPROVAL
Apps: Home Assistant (hacls custom_component) / frontend (Live House client)

## Problem

HACS install still needed the separate Docker playlist-player on port 5003 to know what song is playing.

## User value

MQTT play messages update now-playing inside HA. Live House shows the song without Docker/CORS.

## Acceptance criteria

- [x] MQTT on the config-entry play topic updates in-memory state via HA's MQTT client (no second broker / password).
- [x] Optional `config/hacls/song-mappings.json`; never overwrite an existing file; ship example only.
- [x] `sensor.hacls_now_playing` updates on play/end only — no ticking `current_position` attribute.
- [x] Authenticated `GET /api/hacls/nowplaying` returns Docker-compatible camelCase JSON; requires auth.
- [x] HACS session Live House polls that view when SESSION_MODE (no VITE_PLAYER_URL required).
- [x] After light-startup offset + duration, `isPlaying` is false (end timer).
- [x] Topic options change and unload unsubscribe cleanly (platforms unload before tearing down MQTT).
- [x] No cougar / Docker player changes in this slice.

## Implementation plan

Architect ITERATE accepted. Review IMPORTANT items fixed (unload order, payload cap, auth flag, mappings docs, unknown payload = not playing).

## Task ownership

| Task | Agent | Status |
|---|---|---|
| Architecture | architect | Done |
| Implementation | session | Done |
| Code review | code-reviewer | Done (no BLOCKING) |
| Security review | security-reviewer | Done (no BLOCKING; payload cap addressed) |
| QA | local build / py_compile | Partial — live MQTT probe on HA not run (needs deploy/restart approval) |

## Files changed

- `custom_components/hacls/nowplaying.py` (new)
- `custom_components/hacls/__init__.py`, `http.py`, `sensor.py`, `const.py`
- `custom_components/hacls/song-mappings.example.json`
- `strings.json`, `translations/en.json`
- `frontend/src/services/nowPlayingService.ts`, `haSessionApi.ts`, `House3dKiosk.vue`
- `README.md`, this work record

## Test evidence

Command: `python -m py_compile` on nowplaying/__init__/sensor/http
Result: pass

Command: `.\scripts\build-designer.ps1`
Result: pass (`dist/hacls.zip`)

Untested: live MQTT publish → sensor/API on cougar (needs HACS update + HA reload; no deploy without approval)

## Review findings

| Severity | File | Finding | Resolution |
|---|---|---|---|
| IMPORTANT | `__init__.py` unload order | Tear down MQTT before platforms | Fixed: platforms first |
| IMPORTANT | MQTT payload size | Unbounded | Cap 256 chars |
| IMPORTANT | Unknown payload | Diverged from Docker | Unmapped = not playing |
| IMPORTANT | README mappings | Missing install path | Documented |
| SUGGESTION | `requires_auth` | Explicit | Set True on view |

## Deployment

Applies: HACS release only (not cougar Docker)
Target: none until user updates HACLS and reloads HA
Approved by user: pending for any HA restart on cougar

## Documentation updates

README limitations + roadmap updated.

## Outstanding risks

Mappings require integration reload after file edits. Live MQTT/end-timer not probed on a running HA in this session.

## Final status

READY FOR APPROVAL (package). Not Deployed to cougar.

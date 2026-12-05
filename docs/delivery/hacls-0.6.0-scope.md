# Work record

Identifier: hacls-0.6.0-scope  
Status: READY FOR APPROVAL  
Verdict: **APPROVE** (single 0.6.0 release; thin v1 of all six)  
Apps: `custom_components/hacls`, `frontend/` (designer + public SPA)  
Branch: merged to `main` (includes 0.5.1 session Bearer fix + security/review fixes)  
Not in scope for deploy: cougar, live HA edits, Docker playlist-player removal

## Problem

HACS install still depends on browser IndexedDB for shows, Docker `playlist-player` for the street page/audio, hand-edited HA automations for the sunset→22:00 loop, a single house mesh, and a minimal config flow. Users want one packaged release that closes those gaps.

## Architect verdict

**APPROVE** a single 0.6.0 with a thin v1 of each item. Do not spread across 0.6/0.7/0.8. Cut polish and secondary paths listed under OUT OF SCOPE rather than dropping a numbered item.

Rationale: contracts already partially exist (now-playing camelCase, `SavedShow`, installation `showWindow`, config-flow access modes, `?view=preview3d`). 0.6.0 wires storage, a public SPA, settings, pack selection, schedule publish, and first-run — without rewriting the Designer core or HA scripts.yaml.

---

## Frozen contracts (implement against these)

### 1. Storage under `config/hacls/`

| Path | Owner | Notes |
| --- | --- | --- |
| `config/hacls/song-mappings.json` | existing | MQTT payload → filename/title/duration. Never auto-overwrite if present; library save may upsert rows for the saved show. |
| `config/hacls/settings.json` | **new** | Writable installation settings (see model below). Created on first write with defaults from bundled `installation.example.json`. |
| `config/hacls/schedule.json` | **new** | Playlist order + enable flag. |
| `config/hacls/library/index.json` | **new** | Lightweight catalog: `{ "version": 1, "shows": [ { "id", "name", "updatedAt", "audioFileName", "duration", "payload?" } ] }`. |
| `config/hacls/library/shows/<id>.json` | **new** | Full `SavedShow` JSON (`showNormalize` shape). No raw audio bytes inside. |
| `config/hacls/library/audio/<bare-filename>` | **new** | Binary audio only. Bare filename (no `/`, `\`, `..`). Extensions: `.mp3`, `.wav`, `.m4a`, `.flac`. |
| `custom_components/hacls/www/designer/` | existing | Admin panel SPA |
| `custom_components/hacls/www/public/` | **new** | Public visitor SPA (static) |
| `custom_components/hacls/www/packs/<packId>/pack.json` | **new** | Bundled house packs |

Max guidance (soft, enforce with clear errors): single show JSON ≤ 25 MB (match IndexedDB import); single audio ≤ 10 MB (match analyze); library total warn at 500 MB (log + UI warning, do not hard-delete).

### 2. Settings model (`settings.json` + config entry options)

Config entry **data/options** remain the source for: `access_mode`, `domain`, `player_url`, `mqtt_play_topic` (existing keys in `const.py`).

`settings.json` holds day-to-day fields (version 1):

```json
{
  "version": 1,
  "setupComplete": false,
  "housePackId": "split_level_2car",
  "audioServing": "off",
  "showWindow": {
    "start": { "mode": "sunset", "offsetMinutes": 0 },
    "end": "22:00:00",
    "guardLeadMinutes": 15
  },
  "timeZone": "ha",
  "gapSeconds": 5,
  "lightStartupOffsetSeconds": 2.0,
  "scriptPrefix": "light_show_",
  "playlistLoopAlias": "Christmas Playlist Loop"
}
```

`audioServing` enum (frozen):

| Value | Meaning |
| --- | --- |
| `off` | No public audio URLs; visitor page is title/progress only (default). |
| `lan_only` | Audio HTTP allowed only from private/loopback client IPs (RFC1918, localhost, `.local`). |
| `public_ok` | Audio allowed for any client. **Forbidden** when `access_mode == cloudflare_tunnel` (options/API must reject or coerce to `off` / `lan_only`). Use only for own-domain / LAN setups where the operator accepts hosting terms. |

MQTT topic edits: writing settings or options updates the live subscription (existing `_async_options_updated` path). Settings UI and Configure options stay in sync: options flow writes entry options; Settings tab PATCH may update both entry options (topic/access/url) and `settings.json`.

### 3. HTTP APIs

**Authenticated (admin session / `requires_auth=True`) — designer**

| Method | Path | Purpose |
| --- | --- | --- |
| GET | `/api/hacls/health` | existing |
| GET | `/api/hacls/entities` | existing |
| GET | `/api/hacls/scripts` | existing |
| GET | `/api/hacls/scripts/{object_id}` | existing |
| GET | `/api/hacls/config` | **change**: return merged live settings (`settings.json` + entry options), not only bundled example |
| PUT | `/api/hacls/config` | **new**: validate + write `settings.json` and relevant entry options |
| GET | `/api/hacls/nowplaying` | existing (camelCase) |
| POST | `/api/hacls/analyze` | existing; **add single-flight lock** (429 if busy) |
| GET | `/api/hacls/library` | list from `index.json` |
| GET | `/api/hacls/library/shows/{id}` | full `SavedShow` |
| PUT | `/api/hacls/library/shows/{id}` | upsert show JSON + index row; optional mappings upsert |
| DELETE | `/api/hacls/library/shows/{id}` | delete show; orphan audio left unless `?deleteAudio=1` |
| PUT | `/api/hacls/library/audio/{filename}` | multipart or raw body upload of audio |
| GET | `/api/hacls/library/audio/{filename}` | authenticated audio read (designer preview) |
| GET/PUT | `/api/hacls/mappings` | read/write `song-mappings.json` (validated array) |
| GET/PUT | `/api/hacls/schedule` | read/write `schedule.json` |
| POST | `/api/hacls/schedule/start` | start loop now (if inside window or `force=true` admin-only) |
| POST | `/api/hacls/schedule/stop` | stop loop; clear next timer |
| GET | `/api/hacls/packs` | list bundled pack summaries |

**Public (no HA login) — visitor page only**

| Method | Path | Purpose |
| --- | --- | --- |
| GET | `/api/hacls/public/nowplaying` | Same camelCase state as authenticated nowplaying **including** `currentPosition`. Read-only. No mappings write. |
| GET | `/api/hacls/public/audio/{filename}` | Stream/range audio **only if** `audioServing` policy allows this client. Bare filename; files only under `library/audio/`. |
| GET | `/hacls_static/public/` | Static visitor SPA |

Public endpoints must **not** expose: analyze, library write, schedule control, scripts, entities, settings write, SSE admin, or any command runner.

Thin v1: **polling** (2 s) for public + Live House. No public SSE required in 0.6.0.

### 4. MQTT topics

| Topic | Direction | Payload |
| --- | --- | --- |
| Configured `mqtt_play_topic` (default `christmas/lights/play`) | HA MQTT → HACLS now-playing (existing) | UTF-8 string ≤ 256 chars, song payload key |
| Same topic | HACLS schedule → broker (new publisher via `mqtt.async_publish`) | Same string payloads from mappings / show `mqttTopic` / show id slug |

No new topics in 0.6.0. No second broker connection. No MQTT password in HACLS.

### 5. Panel tabs (admin iframe)

| Tab id | Label | Role |
| --- | --- | --- |
| `designer` | Designer | existing |
| `live` | Live House | existing |
| `library` | Library | HA-backed show/audio list; save/load replaces IndexedDB as source of truth in SESSION_MODE |
| `schedule` | Schedule | enable window, playlist order, start/stop, status |
| `settings` | Settings | MQTT topic, access mode / public URL, audioServing, house pack, paths (read-only display of `config/hacls/...`), setupComplete |

URL: `?tab=library|schedule|settings|live|designer` (extend existing `hacls_panel_tab` localStorage).

IndexedDB: keep as **optional offline cache** in SESSION_MODE; Save/Load prefer HA library APIs. Standalone Docker designer may keep IndexedDB-only.

### 6. Entity IDs

| Entity | State | Attributes (stable; no ticking clocks) |
| --- | --- | --- |
| `sensor.hacls_public_page_url` | existing URL or `Not set` | `access_mode`, `domain` |
| `sensor.hacls_now_playing` | song title | existing event-driven attrs only |
| `sensor.hacls_schedule` | **new** `idle` \| `waiting` \| `playing` \| `stopped` | `enabled`, `window_active`, `current_show_id`, `next_show_id`, `playlist_index`, `ends_at` (ISO, optional) |
| `switch.hacls_schedule` | **new** on/off | toggles `schedule.json` `enabled` and starts/stops the loop helper |

Public page URL sensor: when public SPA ships, default LAN URL suggestion becomes HA’s own origin + `/hacls_static/public/` (document; do not invent hostnames). Operator still sets tunnel/own-domain URL in Configure.

### 7. Audio serving model

1. Default `audioServing=off`.
2. Visitor UI: opt-in tap to enable audio element (port playlist-player UX). Never autoplay without gesture.
3. Audio URL: `/api/hacls/public/audio/{filename}` resolved from now-playing `songFilename`.
4. Range requests supported (thin: aiohttp `FileResponse` / equivalent with accept-ranges).
5. If `access_mode=cloudflare_tunnel` and operator selects `public_ok` → reject with validation error; UI explains free-plan terms.
6. `lan_only`: deny non-private peer with 403; page+JSON still work on the tunnel hostname.
7. Copyright remains operator responsibility (README already states this).

### 8. Schedule model

`schedule.json`:

```json
{
  "version": 1,
  "enabled": false,
  "playlist": ["show_example"],
  "forceOutsideWindow": false
}
```

Window + gap + offset come from `settings.json`. Behavior:

1. When `switch.hacls_schedule` is on and now ∈ show window (sunset/clock → end, using `sun.sun` + HA timezone like `showWindow.ts`), publish next playlist item’s MQTT payload.
2. After `lightStartupOffset + duration + gapSeconds`, advance index (wrap).
3. Outside window: stop advancing; sensor → `waiting` or `idle`.
4. Does **not** write `scripts.yaml` or HA automations in 0.6.0. Light scripts remain whatever the operator exported; schedule only owns **when** play payloads fire.
5. Unknown/missing mapping: skip item, log warning, continue (do not stall the night).

### 9. House pack format

Bundled `www/packs/<id>/pack.json`:

```json
{
  "id": "split_level_2car",
  "name": "Split-level, 2-car garage",
  "version": 1,
  "meshProfile": "split_level",
  "garageSideDefault": "right",
  "dimensions": {},
  "anchors": [],
  "cameraPresets": []
}
```

- `meshProfile` selects a procedural builder already in `houseModel3d.ts` (thin v1: `split_level` existing + at least **two** new profiles, e.g. `ranch` and `two_story_box` — simplified geometry, same anchor/placement APIs).
- Anchors reuse `House3dAnchor` fields from `houseAnchors3d.ts`.
- No user-uploaded GLTF in 0.6.0. No separate “device packs” SKU — house style packs only.

### 10. First-run / wizard + Lovelace

**Config flow (extend, keep VERSION=1 unless storage migration required):**

1. existing: confirm → MQTT topic → access mode → domain/player URL  
2. **new:** house pack pick  
3. **new:** schedule defaults (enable? end time? )  
4. **new:** audioServing (default off; tunnel forces off/lan_only)  
5. mark `setupComplete` false until panel wizard finishes library tip **or** set true if operator skips

**In-panel first-run (Settings or modal):** short checklist — import/save a show, confirm mappings, open public URL, enable schedule — sets `setupComplete: true`.

**Lovelace 3D card (non-blocking):** ship docs + optional thin custom card JS that iframes `/hacls_static/designer/index.html?view=preview3d` (already exists). If card packaging slips, README iframe snippet still satisfies “fits without blocking.”

---

## Dependency order / parallel workstreams

```
[0] Freeze consumed (this doc)
        │
        ├─────────────── parallel ───────────────┐
        ▼                                        ▼
[A] Backend foundation                    [B] House packs (frontend)
    settings.json load/save                   pack.json ×3 + meshProfile
    GET/PUT /api/hacls/config                   wire Settings pack picker
    single-flight analyze lock                  (can mock pack list)
        │
        ├─────────────── parallel ───────────────┐
        ▼                                        ▼
[C] Library APIs + mappings CRUD          [D] Public SPA shell
    index/shows/audio paths                   www/public build pipeline
    session client in haSessionApi            poll public/nowplaying
        │                                        │
        ▼                                        ▼
[E] Library + Settings + Schedule tabs    [F] Public audio policy + stream
    (frontend)                                lan_only / public_ok gates
        │                                        opt-in audio UX from player
        ▼
[G] Schedule engine (backend)
    window check, mqtt.publish, sensors/switch
        │
        ▼
[H] Wizard steps (config_flow + panel checklist)
        │
        ▼
[I] Lovelace card or iframe docs (non-blocking)
        │
        ▼
[J] Independent code review + QA + docs/README roadmap
```

### Parallel edit boundaries (do not collide)

| Shared file / contract | Single owner during implement |
| --- | --- |
| `custom_components/hacls/http.py` | backend-developer |
| `custom_components/hacls/const.py` | backend-developer |
| `custom_components/hacls/__init__.py` | backend-developer |
| `custom_components/hacls/config_flow.py` | backend-developer (wizard last) |
| `frontend/src/App.vue` (tabs) | frontend-developer |
| `frontend/src/services/haSessionApi.ts` | frontend-developer after backend routes land (or stub) |
| `frontend/src/services/showNormalize.ts` | **additive only** — no breaking SavedShow renames |
| `nowplaying.py` state shape | additive only (`build_state` camelCase preserved) |
| `houseModel3d.ts` / `houseAnchors3d.ts` | frontend-developer (packs) |

Docker `playlist-player/` is **read-only reference** for UX/sync math; do not require edits for 0.6.0.

---

## OUT OF SCOPE / defer (keep the six; cut depth)

| Cut | Why |
| --- | --- |
| DNS / cert / reverse-proxy auto-config wizard | Already deferred; docs only |
| Public SSE (`/events`) | Poll is enough |
| Deleting or rewriting Docker playlist-player | Legacy path remains; HACS path preferred |
| Writing/updating `scripts.yaml` or HA loop automations from schedule | Schedule publishes MQTT only |
| User-uploaded GLTF houses / marketplace device packs | Pack = procedural meshProfile + anchors |
| Multi-instance HACLS entries | Still unique_id = domain |
| Analyze job queue / progress WebSocket | Single-flight 429 only |
| Migrating every IndexedDB show automatically | Provide explicit “Upload to HA library” action |
| Changing default MQTT topic string | Keep `christmas/lights/play` |
| cougar deploy / live HA file edits | Needs separate user approval |
| Paid Cloudflare / R2 audio CDN | Local/own-domain only |

---

## Acceptance criteria (per item)

### 1) Song library in HA
- [ ] SESSION_MODE Save Show writes `library/shows/<id>.json` + `index.json` (and optional audio PUT).
- [ ] Library tab lists HA library; open restores lights/effects/analysis without IndexedDB.
- [ ] Audio stored as bare file under `library/audio/`; path traversal rejected.
- [ ] Mappings file can be read/updated via API; example file still never clobbered on install.
- [ ] IndexedDB remains usable offline / standalone; not required for HACS panel save.

### 2) Public visitor page + audio in package
- [ ] Static public SPA served from `/hacls_static/public/` without admin login.
- [ ] `GET /api/hacls/public/nowplaying` matches designer camelCase fields including `currentPosition`.
- [ ] Default: no audio. Opt-in control visible when policy allows.
- [ ] `cloudflare_tunnel` + `public_ok` rejected; `lan_only` blocks non-private peers on audio routes.
- [ ] Finished song does not keep playing in the UI (same end-guard spirit as Docker player).
- [ ] No public write/admin endpoints. Port 5003 not required for new HACS installs.

### 3) Settings home
- [ ] Panel **Settings** tab edits topic, access/public URL fields, audioServing, housePackId, show window, gap, offsets.
- [ ] HA **Configure** options flow still edits topic/access/URL (parity, not removed).
- [ ] `GET/PUT /api/hacls/config` round-trips validated settings; secrets never stored.
- [ ] Topic change resubscribes MQTT without restart.

### 4) House packs
- [ ] At least **3** bundled packs (including current split-level).
- [ ] Selecting a pack in Settings changes Live House / Designer 3D meshProfile + default anchors without breaking saved light `position3d` overrides.
- [ ] `GET /api/hacls/packs` lists id/name; missing pack falls back to `split_level_2car`.

### 5) First-run / install wizard (+ Lovelace)
- [ ] Config flow collects pack + audioServing + schedule defaults after existing MQTT/access steps.
- [ ] First panel open with `setupComplete=false` shows a dismissible checklist.
- [ ] Lovelace: custom card **or** documented iframe using `?view=preview3d` — card may ship as best-effort without blocking release.

### 6) Show schedule / playlist loop in-package
- [ ] `schedule.json` playlist of library show ids; `switch.hacls_schedule` enables loop.
- [ ] Within window, HACLS publishes play payloads on the configured topic with gap handling.
- [ ] `sensor.hacls_schedule` reflects idle/waiting/playing/stopped without a ticking clock attribute.
- [ ] Outside window, loop does not publish. Manual Stop works.
- [ ] No dependency on Docker player for the loop.

---

## Risks

| Risk | Mitigation |
| --- | --- |
| **Public audio + Cloudflare free-plan terms** | Default off; tunnel forbids `public_ok`; prefer `lan_only` or own domain; document terms in Settings. |
| **HA `config/` disk growth** (shows + MP3s) | 10 MB audio / 25 MB show caps; UI warning at ~500 MB library; no analysis blobs duplicated beyond SavedShow. |
| **ffmpeg missing on host** | Analyze already errors clearly; wizard checklist notes ffmpeg; WAV-only path still works. |
| **Concurrent analyze** on Pi-class CPU | Single-flight lock → HTTP 429; timeout 300 s retained; do not run analyze on public routes. |
| **Schedule vs existing HA automations double-firing** | Docs: disable old playlist-loop automation when enabling `switch.hacls_schedule`; default schedule `enabled: false`. |
| **Public nowplaying info leak** | Accept song title/timing as intentional for street page; no entities/scripts dump. |
| **Static path registration once per HA run** | Register `/hacls_static/public` beside designer; unload cannot unregister (same constraint as today). |
| **Show window / sun.sun unavailable** | Fall back to clock start if configured; if sunset mode and sun unusable → schedule `waiting` + log, do not publish. |

---

## Task ownership (handoff)

| Stream | Agent | Starts after |
| --- | --- | --- |
| A/C/G backend APIs, storage, schedule, public HTTP | backend-developer | this freeze |
| B/E/D/F frontend tabs, packs, public SPA, audio UX | frontend-developer | packs parallel immediately; library UI after route stubs |
| H wizard | backend-developer (flow) + frontend-developer (checklist) | after settings API |
| I Lovelace | frontend-developer | anytime; non-blocking |
| Review | code-reviewer (+ security-reviewer on public routes) | after implement |
| Verify | qa-verifier | after review |
| Docs | documentation-specialist | after verify |

## Human approval required later

- Any cougar deploy / HA restart on the live show host  
- Enabling `audioServing=public_ok` on a real public hostname  
- Disabling the existing HA playlist automation on cougar when cutting over schedule  

## Final status

Implemented on `main`, tagged **v0.6.0**. Security APPROVE; QA PASS (local builds; live HA unverified). **READY FOR APPROVAL** to install/update HACS and restart HA — not deployed to cougar from this session.

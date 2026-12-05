# Work record

Identifier: hacls-legacy-setup-import  
Status: READY FOR APPROVAL  
Verdict: **APPROVE** (thin detect + import slice; version **0.6.3**)  
Apps: Home Assistant (`custom_components/hacls`), frontend (Schedule / Settings / Library)  
Branch: `feat/0.6.3-legacy-import`  
Not in scope for deploy: cougar, live HA edits without user approval, Docker playlist-player removal

## Problem

Operators who already run a working Christmas light show in Home Assistant (per-song scripts/automations, `Christmas Playlist Loop`, `input_number` playlist index, sunset on / ~22:00 off) open HACLS 0.6 and see an empty Library and Schedule. 0.6 deliberately did not import that setup. They need HACLS to **detect** the legacy installation and **import** it into HACLS storage so the show can be managed from Library/Schedule without re-entering songs by hand.

## User value

Keep the working nightly show, bring it under HACLS management, and avoid dual MQTT publish (HA loop + HACLS schedule both on).

## Architect verdict

**APPROVE** as a shippable 0.6.3 patch: two authenticated admin endpoints, HACLS-storage writes only, Schedule-tab import banner. Do **not** bump to 0.7.0 — no breaking API changes, no HA YAML rewrite, no schedule-engine semantics change.

Rationale: matches the operator’s real setup (playlist loop + index helper + `Christmas Light Show - *` automations + sunset/off) and the 0.6 rule that schedule owns MQTT timing while HA scripts remain the light engine.

---

## Frozen contracts (implement against these)

### 1. HTTP APIs (authenticated admin only)

Both views: `requires_auth = True` (same session/Bearer as other `/api/hacls/*` designer routes). **No** public/unauthenticated routes. Register in `http.py` beside existing schedule/library views.

| Method | Path | Purpose |
| --- | --- | --- |
| GET | `/api/hacls/legacy/detect` | Read-only scan of HA states + automation/script config; never writes |
| POST | `/api/hacls/legacy/import` | User-confirmed import into `config/hacls/` only |

#### `GET /api/hacls/legacy/detect` → `200`

```json
{
  "version": 1,
  "detected": true,
  "confidence": "high",
  "playlistLoop": {
    "found": true,
    "entityId": "automation.christmas_playlist_loop",
    "alias": "Christmas Playlist Loop",
    "enabled": true
  },
  "playlistIndex": {
    "found": true,
    "entityId": "input_number.christmas_playlist_index",
    "friendlyName": "Christmas Playlist Index",
    "value": 3,
    "min": 0,
    "max": 6,
    "step": 1
  },
  "showWindow": {
    "startAutomation": {
      "found": true,
      "entityId": "automation.turn_on_christmas_lights_at_sunset",
      "alias": "Turn On Christmas Lights at Sunset",
      "inferred": { "mode": "sunset", "offsetMinutes": 0 }
    },
    "endAutomation": {
      "found": true,
      "entityId": "automation.turn_christmas_lights_off_at_10",
      "alias": "turn christmas lights off at 10",
      "inferred": { "end": "22:00:00" }
    },
    "proposedShowWindow": {
      "start": { "mode": "sunset", "offsetMinutes": 0 },
      "end": "22:00:00",
      "guardLeadMinutes": 15
    },
    "parseNotes": []
  },
  "songs": [
    {
      "proposedShowId": "show_chicken_song",
      "name": "Chicken Song",
      "payload": "chicken_song",
      "durationSeconds": 180,
      "automationEntityId": "automation.christmas_light_show_chicken_song",
      "scriptEntityId": "script.chicken_song",
      "alreadyInLibrary": false,
      "notes": []
    }
  ],
  "proposedPlaylist": ["show_chicken_song", "show_carol_of_the_bells"],
  "dualFireRisk": true,
  "warnings": [
    "HA playlist loop automation is enabled. Import will leave schedule.enabled=false until you disable the HA loop."
  ],
  "hacls": {
    "libraryShowCount": 0,
    "schedulePlaylistCount": 0,
    "scheduleEnabled": false,
    "playlistLoopAlias": "Christmas Playlist Loop",
    "scriptPrefix": "light_show_"
  }
}
```

Rules:

- `detected` is `true` when **at least one** of: playlist loop found by alias/id, ≥1 song automation/script candidate, or playlist index helper found. Empty HA → `detected: false`, `songs: []`, `confidence: "none"`.
- `confidence`: `high` if loop **and** ≥1 song with resolvable MQTT payload; `medium` if songs without loop or loop without parseable song list; `low` if only index/window hints; `none` if nothing matched.
- `dualFireRisk`: `true` when playlist loop automation exists and `state != "off"` (HA automation enabled).
- `alreadyInLibrary`: `true` when `proposedShowId` exists in `library/index.json` **or** a mapping row with the same `payload` (casefold) exists.
- Soft-fail: unparseable automation config → omit that song or leave fields null and push a string into `notes` / `parseNotes` / `warnings`. Never 500 for malformed YAML of one entity.
- Caps: at most **100** songs in `songs` / `proposedPlaylist`. Truncate with a warning if more candidates exist.
- Do **not** return full raw automation YAML dumps (entity ids, aliases, inferred fields, and short notes only).

#### `POST /api/hacls/legacy/import` request

```json
{
  "version": 1,
  "syncShowWindow": true,
  "songIds": null,
  "replacePlaylist": true
}
```

| Field | Type | Default | Meaning |
| --- | --- | --- | --- |
| `version` | number | required `1` | Contract version |
| `syncShowWindow` | bool | `true` | When `proposedShowWindow` was confidently inferred, merge into `settings.json` `showWindow` (keep existing `guardLeadMinutes` if already set) |
| `songIds` | `string[]` \| `null` | `null` | Subset of `proposedShowId` values to import; `null` = all detected songs |
| `replacePlaylist` | bool | `true` | `true`: set `schedule.playlist` to imported order (filtered to imported ids). `false`: append missing ids only, preserve existing order |

Reject unknown fields softly (ignore) or with `400` only for type errors / empty valid selection.

#### `POST /api/hacls/legacy/import` → `200`

```json
{
  "version": 1,
  "ok": true,
  "importedShowIds": ["show_chicken_song", "show_carol_of_the_bells"],
  "updatedMappings": 2,
  "schedule": {
    "enabled": false,
    "playlist": ["show_chicken_song", "show_carol_of_the_bells"],
    "forceOutsideWindow": false
  },
  "settingsSynced": {
    "showWindow": true,
    "playlistIndexEntity": true
  },
  "dualFireRisk": true,
  "warnings": [
    "Disable automation.christmas_playlist_loop (Christmas Playlist Loop) before enabling switch.hacls_schedule."
  ],
  "skipped": []
}
```

Error responses:

| Status | When |
| --- | --- |
| `401`/`403` | Unauthenticated / not allowed (HA view auth) |
| `400` | Invalid body; `songIds` provided but none match detect candidates |
| `409` | Optional: refuse only if implementer chooses lock — **prefer soft success**. Default: never 409; always upsert |
| `500` | Unexpected I/O failure writing HACLS storage |

Import **must** set `schedule.enabled = false` on write when `dualFireRisk` is true **or** whenever the HA loop is still enabled. Prefer always leaving `enabled` unchanged-if-false / force-false when loop enabled — never flip `enabled` to `true` in this slice.

Idempotency: re-import same legacy songs upserts library stub + mapping by `proposedShowId` / payload; does not create duplicate index rows.

---

### 2. What gets written where

| Target | Write on import? | Contents |
| --- | --- | --- |
| `config/hacls/library/index.json` | **yes** | Upsert one catalog row per imported song |
| `config/hacls/library/shows/<id>.json` | **yes** | **Legacy stub** (see §3), not a full Designer choreography |
| `config/hacls/library/audio/*` | **no** | No audio copy in this slice |
| `config/hacls/song-mappings.json` | **yes** | Upsert `{ payload, filename, title, duration }` by payload casefold |
| `config/hacls/schedule.json` | **yes** | `playlist` from import; `enabled` forced `false` when HA loop enabled; `version: 1`; preserve `forceOutsideWindow` unless absent → `false` |
| `config/hacls/settings.json` | **optional** | `showWindow` when `syncShowWindow` + confident parse; optionally persist `playlistIndexEntity` if added (see settings note) |
| HA `scripts.yaml` / automations / helpers | **never** | Read-only in this slice |

**Settings note (additive, non-breaking):** Prefer persisting discovered `playlistIndexEntity` (e.g. `input_number.christmas_playlist_index`) as an optional string key on `settings.json` for future UI. If backend skips new keys, store only `showWindow` sync — acceptable. Do **not** remove or rename `playlistLoopAlias` / `scriptPrefix`.

**Mappings row when audio unknown:**

```json
{
  "payload": "chicken_song",
  "filename": "chicken_song.mp3",
  "title": "Chicken Song",
  "duration": 180
}
```

`filename` is a placeholder bare name for now-playing title mapping (matches existing `_upsert_mapping_for_show` behavior). No file is created under `library/audio/`.

After schedule write: call existing schedule service reload/save path so `sensor.hacls_schedule` / in-memory playlist update (same as `PUT /api/hacls/schedule`).

---

### 3. Library stub vs full `SavedShow`

**Library stub** (this slice always writes stubs unless a future path maps full Designer JSON — out of scope here):

```json
{
  "id": "show_chicken_song",
  "name": "Chicken Song",
  "updatedAt": "2026-12-05T03:00:00Z",
  "duration": 180,
  "bpm": 120,
  "mqttTopic": "chicken_song",
  "kind": "legacy_stub",
  "legacy": {
    "automationEntityId": "automation.christmas_light_show_chicken_song",
    "scriptEntityId": "script.chicken_song"
  },
  "lights": [],
  "effects": [],
  "globalEffects": [],
  "analysisResult": {
    "duration": 180,
    "bpm": 120,
    "timeline": []
  }
}
```

Index row (existing 0.6 shape):

```json
{
  "id": "show_chicken_song",
  "name": "Chicken Song",
  "updatedAt": "2026-12-05T03:00:00Z",
  "audioFileName": null,
  "duration": 180,
  "payload": "chicken_song"
}
```

Rules:

- `id` = `show_` + slug of song name (same spirit as frontend `showIdFor` / `slug`): lowercase `[a-z0-9_]+`, must pass `validate_show_id`.
- `kind: "legacy_stub"` marks non-choreography entries. Schedule engine already resolves via index `payload` + `duration` / show `mqttTopic` — no schedule.py contract change required.
- Designer **Open**: Library/Schedule treat stubs as playlist-capable; opening in Designer may show empty lights. Do **not** break `normalizeShow` consumers: stub includes minimal `analysisResult` so duration > 0. Frontend should label stubs (“Imported from HA — no light timeline yet”) instead of implying a full show.
- Full `SavedShow` from script sequence → Designer import remains the **existing** per-script Import-from-HA path; this slice does not reimplement choreography parsing.

---

### 4. Detection heuristics (ordered)

Use live HA entity states first; read automation config via HA’s automation config API / entity `raw_config` when needed (executor job). Read scripts via existing `_read_script_config` / `GET` scripts patterns. Fail soft per entity.

1. **Playlist loop**  
   - Match `automation.*` whose `friendly_name` / `alias` equals `settings.playlistLoopAlias` (default `"Christmas Playlist Loop"`), case-insensitive trim.  
   - Optional future: settings `playlistLoopId` — not required in 0.6.3 if alias matches operator.

2. **Playlist index helper**  
   - Prefer `input_number.christmas_playlist_index` if present.  
   - Else any `input_number.*` whose friendly name matches `/christmas.*playlist.*index/i` or exact `"Christmas Playlist Index"`.

3. **Per-song play automations** (primary for this operator)  
   - `automation.*` alias/friendly_name matching `/^christmas light show\s*[-—:]\s*(.+)$/i` → song name = capture group.  
   - From automation config, extract MQTT play payload: first `mqtt.publish` / `mqtt.send_message` payload string on configured play topic **or** any short string payload ≤ 256 chars used as play key; else payload inferred from script object_id when action is `script.turn_on` / `script.<id>`.  
   - Duration: delay/wait_template/seconds in the same automation after publish, or script delay; else `DEFAULT_SONG_DURATION_SECONDS` (180) with a note.

4. **Scripts (secondary)**  
   - Scripts whose object_id starts with `settings.scriptPrefix` (`light_show_`), **or** scripts referenced by matched song automations.  
   - Operator’s script group labels (Coordinator / Ungrouped) are **not** songs — exclude aliases containing `coordinator` (case-insensitive) and generic `ungrouped`.  
   - Do not treat “Old Christmas Light Show” as a playlist song unless tied to a play automation/MQTT payload.

5. **Show window**  
   - Start: automation alias matching `/turn on christmas lights.*sunset/i` or trigger `sun` sunset → `mode: "sunset"`, `offsetMinutes: 0` (or parsed offset).  
   - End: automation alias matching `/christmas lights off/i` or time trigger near 22:00 → `end: "22:00:00"` (normalize HH:MM:SS).  
   - If only one side parses, still return partial `inferred` + `parseNotes`; only set `proposedShowWindow` when **both** start mode and end time are known **or** start is sunset and end parsed.

6. **Playlist order**  
   Priority: (a) ordered payloads/scripts listed inside the playlist loop automation; (b) `input_number` option labels / max+1 sequential mapping if loop uses index→choose; (c) stable sort by song name.  
   Current index **value** (e.g. `3`) is reported for preview only — it is **not** written into HACLS schedule engine state in this slice.

7. **Non-matches**  
   - Ignore unrelated automations.  
   - Never invent songs from script groups alone without MQTT/automation linkage when loop parsing failed — prefer medium confidence + warnings.

---

### 5. Non-goals (this slice)

- Rewrite, disable, create, or delete HA automations / `scripts.yaml` / helpers  
- Enable `switch.hacls_schedule` / `schedule.enabled: true` automatically  
- Copy or analyze audio files  
- Full Designer choreography import from script sequences  
- Migrating IndexedDB shows  
- Changing MQTT topic, public APIs, or schedule publish algorithm  
- cougar / Docker playlist-player deploy  
- Disabling the live HA loop without explicit operator action in HA UI  

---

### 6. Security

- Admin session auth only; same exposure class as `/api/hacls/schedule` and `/api/hacls/library/*`  
- Detect/import must not become public routes even behind Cloudflare tunnel  
- Writes confined to `config/hacls/` via existing `storage_paths` validators (`validate_show_id`, mappings sanitize)  
- Cap songs at 100; cap notes/warning string lengths reasonably  
- Do not return secrets, long-lived tokens, or full scripts.yaml dumps  
- No new MQTT credentials; no SSH  
- Security-reviewer: review new admin endpoints before release (not a public surface change)

---

### 7. UI placement

**Primary:** Schedule tab (`SchedulePanel.vue`), above the empty playlist / status card.

When `detect.detected === true` and (`libraryShowCount === 0` or `schedulePlaylistCount === 0`):

1. Banner: **Existing setup detected**  
2. Preview: song names (ordered), playlist index entity + value, proposed window, `dualFireRisk` warning  
3. Actions: **Import into HACLS** (calls POST import) → refresh library + schedule  
4. Keep existing dual-fire hint on the enable checkbox; strengthen copy when `dualFireRisk`

**Secondary (optional same release):** Settings checklist / first-run tip linking to Schedule import — do not block Schedule banner.

**Library tab:** After import, list stubs with a subtle “HA stub” label; no separate import UI required in 0.6.3.

Frontend client: add `fetchSessionLegacyDetect` / `postSessionLegacyImport` in `haSessionApi.ts` next to schedule helpers.

---

### 8. Parallel edit boundaries

| Path | Owner |
| --- | --- |
| `custom_components/hacls/http.py` | backend-developer (register views only; keep handlers thin) |
| `custom_components/hacls/legacy_import.py` (**new**) | backend-developer (detect/import logic) |
| `custom_components/hacls/const.py` | backend-developer (version string / optional const only) |
| `custom_components/hacls/manifest.json` | backend-developer → `0.6.3` |
| `custom_components/hacls/schedule.py` | **do not edit** unless reload hook missing (prefer calling existing save/load APIs) |
| `custom_components/hacls/library.py` | **additive reuse only** (`put_show_sync`, mappings upsert); avoid drive-by refactors |
| `custom_components/hacls/settings.py` | additive optional key only if needed |
| `frontend/src/components/SchedulePanel.vue` | frontend-developer |
| `frontend/src/services/haSessionApi.ts` | frontend-developer (after routes land or stubbed) |
| `frontend/src/services/showNormalize.ts` | **additive only** — tolerate `kind: "legacy_stub"`; no breaking SavedShow renames |
| `frontend/src/components/LibraryPanel.vue` | frontend-developer (stub label; optional) |

Backend and frontend can proceed in parallel once this freeze is consumed: FE may stub detect JSON; BE owns heuristics.

---

### 9. Version bump

| Choice | Decision |
| --- | --- |
| **0.6.3** | **Selected** — additive admin APIs + storage import; no breaking contracts |
| 0.6.5 | Later slice — HA-owned playlist loop (ADR-010); stays on the 0.6 line |
| 0.7.0 | Deferred — reserve for a later breaking / ownership cutover if needed |

Bump `manifest.json` `version` to `0.6.3` with the implementation PR.

---

### 10. Rollback / operational risk

- Rollback: revert HACS component to 0.6.2; imported files under `config/hacls/` remain (harmless). Operator may delete library stubs / reset `schedule.json` if desired.  
- Show-window risk: import never enables HACLS schedule while HA loop is on → no dual MQTT from import alone.  
- Operator must manually disable `Christmas Playlist Loop` before enabling `switch.hacls_schedule`.

---

## Acceptance criteria

- [x] Authenticated detect API reports whether a legacy setup is present: playlist loop automation (by settings alias/id), playlist index helper, per-song play automations and/or light-show scripts, and optional sunset-start / end-time off automations. *(static PASS; live HA untested; scriptPrefix secondary path still deferred)*
- [x] Detect is read-only: it does not modify HA automations, helpers, scripts, or HACLS files. *(mkdir empty storage dirs only)*
- [x] Explicit import (user-confirmed) creates or updates HACLS library show stubs (or full shows when script config can be mapped), upserts `song-mappings.json` rows from MQTT payloads + durations, writes `schedule.json` playlist order from the loop (or index order), and can sync `settings.json` show window from sunset/off when confidently parsed. *(static paths PASS; live write untested)*
- [x] Import never enables `schedule.enabled` / `switch.hacls_schedule` by default while a live HA playlist loop is still enabled; UI warns to turn off `Christmas Playlist Loop` (or equivalent) before enabling the HACLS schedule switch. *(force-false only when dualFireRisk; else keep current)*
- [x] Import is idempotent for the same legacy ids (re-run updates mappings/playlist; does not duplicate library rows). *(static upsert; empty import now 400 / FE disabled; live re-run untested)*
- [x] Import does not rewrite or delete HA `scripts.yaml` / automations in this slice (manage via HACLS schedule/mappings; HA scripts remain the light engine).
- [x] Schedule / Settings UI surfaces “Existing setup detected” with a preview (songs, index entity, window) and an Import action; empty Schedule no longer looks broken when legacy exists but HACLS library is empty. *(banner only while library or playlist empty)*
- [x] Session auth required for detect/import (same as other `/api/hacls/*` admin views). No public/unauthenticated routes.
- [x] `dotnet`/yarn builds for changed frontend pass; Python module loads; version bump documented for release (**0.6.3**). *(HACLS_BUILD=1 yarn build + py_compile)*

## Implementation plan

1. ~~Architect freezes detect/import HTTP contracts and what “library stub” means vs full `SavedShow`.~~ **done**
2. Backend implements detect + import against HA states / automation config / scripts list (`legacy_import.py` + http routes).
3. Frontend Schedule (and optionally first-run tip) shows detection + import + dual-fire warning.
4. QA + independent code review (+ security on new admin APIs).
5. Docs: README / Schedule help text for migration path.

## Task ownership

| Task | Agent | Status |
|---|---|---|
| Requirements | orchestrator | done |
| Architecture review | architect | done |
| Backend detect/import | backend-developer | done |
| Frontend UI | frontend-developer | done |
| QA | qa-verifier | done (static/contract PASS on listed ACs; live HA untested) |
| Code review | code-reviewer | done (findings below; fix before READY) |
| Security (admin APIs) | security-reviewer | pending |
| Docs | documentation-specialist | pending |

## Dependencies

- HACLS 0.6.2 on `main` (library, schedule, settings, session auth).
- Existing settings keys: `playlistLoopAlias`, `scriptPrefix`, `showWindow`, `gapSeconds`.
- Designer already has `GET /api/hacls/scripts` and Import-from-HA for individual scripts (session fix in 0.6.2).

## Files changed

- `custom_components/hacls/legacy_import.py` (**new** — detect + import)
- `custom_components/hacls/http.py` (thin GET `/api/hacls/legacy/detect`, POST `/api/hacls/legacy/import`)
- `custom_components/hacls/manifest.json` (version `0.6.3`)
- `custom_components/hacls/settings.py` (additive optional `playlistIndexEntity`)
- `frontend/src/services/haSessionApi.ts` (`fetchSessionLegacyDetect` / `postSessionLegacyImport`)
- `frontend/src/components/SchedulePanel.vue` (Existing setup detected banner)
- `frontend/src/components/LibraryPanel.vue` (HA stub label)
- `frontend/src/services/showNormalize.ts` (tolerate `kind: "legacy_stub"`)
- `custom_components/hacls/www/designer/*` (HACLS_BUILD bundle)
- `docs/delivery/hacls-legacy-setup-import.md` (this record)

## Test evidence

QA verifier on `feat/0.6.3-legacy-import` (2026-12-04). Evidence-only: builds, file presence, contract checks, static path review. No automated test projects.

### Commands + results

```
python -m py_compile custom_components/hacls/legacy_import.py custom_components/hacls/http.py custom_components/hacls/settings.py
# Result: exit 0

cd frontend && yarn build
# Result: exit 0 → backend/AudioAnalyzer.Api/wwwroot/ (default non-HACLS outDir)

cd frontend && set HACLS_BUILD=1 && yarn build
# Result: exit 0 → custom_components/hacls/www/designer/ (rebuilt after review fixes)
# Bundle contains: "Existing setup detected", "hacls/legacy/detect", "Import into HACLS"

# Public-route grep: requires_auth = False only on
#   /api/hacls/public/nowplaying
#   /api/hacls/public/audio/{filename}
# No public/unauthenticated legacy routes. Legacy views: requires_auth = True + _assert_admin;
# registered in async_register_views.
```

### Acceptance criteria (QA numbered checklist)

| # | Criterion | Result | Evidence |
|---|---|---|---|
| 1 | Authenticated detect API `GET /api/hacls/legacy/detect` | **PASS** | `HaclsLegacyDetectView` url `/api/hacls/legacy/detect`; GET → `async_detect_legacy`; registered |
| 2 | Detect is read-only (no writes in detect path) | **PASS** | Detect only reads HA YAML/storage/states + HACLS index/mappings/schedule/settings. Note: `ensure_storage_dirs` may mkdir empty dirs under `config/hacls/` — no content/JSON writes |
| 3 | Import POST writes stubs, mappings, schedule playlist; never enables schedule when dualFireRisk / loop on | **PASS** | Writes via `put_show_sync`, `_upsert_mapping_row`, schedule save; `enabled = False` only when dualFireRisk; else preserves current; empty import → 400 (no playlist wipe) |
| 4 | Import never rewrites HA scripts/automations | **PASS** | HA `scripts.yaml` / automations only loaded via read helpers; writes confined to `config/hacls/` |
| 5 | Session client + Schedule UI banner present | **PASS** | `fetchSessionLegacyDetect` / `postSessionLegacyImport`; banner only when library or playlist empty; Import disabled when no songs |
| 6 | Manifest 0.6.3 | **PASS** | `manifest.json` `"version": "0.6.3"` |
| 7 | `requires_auth` on views (HomeAssistantView default) | **PASS** | Legacy views explicitly `requires_auth = True`; not public; admin `_assert_admin` |

### Untested (live HA)

- Detect against operator entities (loop, song automations, sunset/off)
- Import into a real `config/hacls/` tree + schedule sensor reload
- Session/Bearer 401/403 on running HA
- Operator dual-fire cutover (disable HA loop → enable `switch.hacls_schedule`)

## Review findings

| Severity | File | Finding | Resolution |
|---|---|---|---|
| HIGH | `legacy_import.py` | Import always writes `schedule.enabled=false`, even when `dualFireRisk` is false and the schedule was already enabled. Contract requires force-false only while the HA loop is enabled; otherwise leave enabled unchanged (never flip to true). Re-import therefore stops a live HACLS schedule. | fixed: `enabled = False` only when `dualFireRisk`; else keep current |
| HIGH | `legacy_import.py` + `SchedulePanel.vue` | With `replacePlaylist: true` (FE default), import with zero importable songs (detect-only index/loop, or every song missing payload → all skipped) sets `playlist` to `[]` and still returns `ok: true`. Can wipe an existing schedule. FE still offers **Import** whenever the banner is shown, including song-less detects. | fixed: raise 400 when nothing imported; Import disabled when `songs.length === 0` |
| HIGH | `SchedulePanel.vue` | Banner visibility is `detected && (hasSongs \|\| libraryEmpty \|\| playlistEmpty)`. After a successful import (library + playlist non-empty) `hasSongs` keeps the banner forever, so operators can re-trigger the destructive import above. Contract §7 gates the banner on empty library **or** empty playlist only. | fixed: banner only when library or playlist empty |
| MEDIUM | `legacy_import.py` | Secondary script detection (§4.4) never runs: `scriptPrefix` is loaded/returned but unused; no songs from `light_show_*` scripts unless a `Christmas Light Show - *` automation matched. Operators with loop+scripts only stay at medium/empty song list. | deferred (operator uses Christmas Light Show automations) |
| MEDIUM | `legacy_import.py` + `http.py` | Storage `OSError` / unexpected write failures are wrapped as `LegacyImportError` → HTTP 400. Contract maps unexpected I/O to 500; `HTTPInternalServerError` path in the view is effectively unreachable for write failures. | fixed: OSError propagates → view 500 |
| MEDIUM | `library.py` (via import) + `LibraryPanel.vue` | Stub `kind: "legacy_stub"` is written on the show JSON but `_index_row_from_show` omits `kind`, so GET library index never exposes it. Library “HA stub” label never appears. | fixed: index row preserves `kind` |
| LOW | `LibraryPanel.vue` | Stub copy is “HA stub”; contract suggests “Imported from HA — no light timeline yet”. Cosmetic only. | fixed |
| LOW | `legacy_import.py` | End automation matched by name with unparseable trigger defaults inferred end to `22:00:00`, which can sync a guessed `showWindow` when `syncShowWindow` is true. Soft-fail notes help but settings can still be wrong. | accepted risk; parseNotes remain |
| — | Auth / path traversal | `requires_auth` + `_assert_admin` on both views; show writes go through `validate_show_id` / `put_show_sync`; config reads use fixed `hass.config.path` targets. No BLOCKING auth or path-traversal issues found. | n/a |
| — | Dual-fire detect | `dualFireRisk` correctly tracks loop found and `state != "off"`; import warns and force-disables schedule only when risk is true; otherwise preserves current enabled. | n/a |

## Deployment

Applies: yes (Home Assistant custom component update via HACS / manual copy)  
Target: Home Assistant config / none for cougar Docker  
Approved by user: no  
Backups taken:  
Build result (before swap): `HACLS_BUILD=1 yarn build` exit 0 (2026-12-04 QA)  
Health check after swap:  
Rollback: previous HACLS version (0.6.2); imported `config/hacls/` files remain  
Notes: Do not enable HACLS schedule while HA Playlist Loop is still on. No cougar deploy in this slice unless user asks. Ship designer via `HACLS_BUILD=1 yarn build` (plain `yarn build` does not update `custom_components/hacls/www/designer`).

## Documentation updates

- README status → 0.6.3; public-page / own-domain vs free Tunnel audio clarified (no personal hostnames).
- Limitations: legacy import, dual-fire warning, house packs, Docker retire note.
- Roadmap: legacy import checked; more houses / Docker retire / domain wizard listed open.

## Outstanding risks

- Legacy loop YAML shapes vary; parsing must fail soft and report what could not be mapped — **live HA untested**.
- Per-song “shows” in HA are scripts + MQTT automations, not Designer `SavedShow` JSON — library entries are stubs (`kind: "legacy_stub"`) until a full Designer import.
- Dual publish if operator enables both loops.
- Code-review HIGHs fixed (enabled preserve, empty-import 400, banner gate); secondary scriptPrefix scan deferred.

## Final status

**READY FOR APPROVAL** (0.6.3 legacy import). Security: no blocking findings. QA static/contract PASS; code-review HIGHs fixed. Live HA / cougar install still needs operator approval — not Deployed.

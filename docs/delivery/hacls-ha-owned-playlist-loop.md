# Work record

Identifier: hacls-ha-owned-playlist-loop  
Status: **ARCHITECTURE REVIEWED** (2026-12-04) — verdict **APPROVE**  
Apps: Home Assistant (`custom_components/hacls`), frontend Schedule/Settings  
Depends on: ADR-010 (`docs/decisions/ADR-010-ha-owned-playlist-loop.md`)  
Version target: **0.6.5**  
Not in scope for deploy: cougar without approval; disabling / overwriting operator’s live loop without explicit confirm

## Problem

HACLS Schedule’s interim MQTT loop is not what operators want long-term. They need a **visible HA automation** (like Christmas Playlist Loop) that advanced users can edit, generated/managed from HACLS.

## User value

One mental model: the nightly playlist lives in Home Assistant; HACLS authors and updates it safely; the live show keeps working through HA.

## Acceptance criteria (frozen)

- [ ] HACLS can create or update a playlist-loop automation via supported HA config APIs (visible in Settings → Automations).
- [ ] Playlist order / per-song durations / gapSeconds from Schedule + settings are written into that automation; show window remains owned by existing start/off automations in v1 (loop does not replace sunset/off).
- [ ] Index helper linkage: adopt `settings.playlistIndexEntity` (prefer `input_number.christmas_playlist_index`); create helper only on greenfield when missing.
- [ ] Backup + pre-image SHA before every overwrite; hand-edit drift requires explicit force confirm.
- [ ] `loopMode: ha_automation` never runs the Python MQTT publisher; dual publish forbidden.
- [ ] Existing loop adopted by alias/id with preview + confirm — never modified without user action.
- [ ] Admin-auth only; no public write routes.

---

## Frozen contracts (architecture)

### Verdict

**APPROVE** — ship as **0.6.5**. Contracts below are binding for backend/frontend. Re-open only if HA config/helper APIs cannot write the operator’s live automation (no `attributes.id`) and product must choose a different adopt path.

### 1) How HACLS writes automations

| Rule | Contract |
| --- | --- |
| **Preferred path** | Home Assistant **Automation Config API** — same store the Automations UI uses: `GET` / `POST` / `DELETE` `/api/config/automation/config/{config_id}`. |
| **In-process** | Integration code calls that store via HA’s config-edit helpers / authenticated local admin call into the same view — **not** raw filesystem edits of `automations.yaml` or `.storage/*`. |
| **Forbidden** | Direct file I/O to `automations.yaml`, packages, or `.storage` automation blobs; SSH; Designer write-guard as the production Schedule path (guard remains Designer-only). |
| **Visibility** | Written automations must appear under Settings → Automations and remain editable there. |
| **Unwritable targets** | If the matched loop has **no** valid `attributes.id` (YAML/package without id), **refuse write** with a clear error: operator must add an automation id in HA (or recreate as UI automation) before HACLS can manage it. Do not silently create a second loop. |
| **Helpers** | Create missing index helper only via supported `input_number/create` (WebSocket collection API / equivalent in-process storage collection). Prefer adopt existing entity. Never invent YAML helper blocks. |

### 2) Automation YAML / shape (loop vocabulary)

Compatible with the operator’s Christmas Playlist Loop vocabulary: **MQTT publish + delay + `input_number` index + choose/if**.

**Generated canonical shape (v1):**

- `alias`: `settings.playlistLoopAlias` (default `"Christmas Playlist Loop"`)
- `description`: includes `Managed by HACLS Schedule.` (hand-edit warning)
- `mode`: `restart`
- `triggers`: empty list **or** a single no-op-safe kick (see note). Night start/stop stay on separate sunset/off automations. Continuation is **inside** the automation via `repeat` / `while`, not recursive `automation.trigger` of self.
- `actions` / `action` (modern `actions` preferred; accept legacy `action` on read):
  1. Optional window guard conditions (time before `showWindow.end` when clock-known; do not require sun entity inside the loop body).
  2. `repeat` → `while` (automation still enabled / index in range / not past end when enforceable).
  3. Inner `choose` / `if` on `states(playlistIndexEntity)` → per index:
     - `mqtt.publish` (or `mqtt.send_message`) to `settings` / entry MQTT play topic
     - `payload`: library mapping payload for that playlist slot (string ≤ 256)
     - `delay` for song duration (+ `lightStartupOffset` if already used by MQTT schedule semantics)
  4. Advance index: `input_number.set_value` next index, wrap to `0` after last
  5. `delay` for `gapSeconds`

**Allowed action vocabulary (validator allowlist):**  
`mqtt.publish`, `mqtt.send_message`, `delay`, `input_number.set_value`, `input_number.increment`, `choose`, `if`, `condition` / `conditions`, `repeat`, `variables`, `wait_template` (read-compatible only; generator should prefer `delay`).  

**Forbidden in generated loop:** `light.*`, `lifx.*`, arbitrary `script.*` fan-out, `shell_command`, `rest_command`, nested playlist managers. Per-song light work stays in existing song automations/scripts.

**Kick / enable semantics:** Turning the automation **on** (via `switch.hacls_schedule` in HA mode, or HA UI) must start or resume the loop for the night. Implementation may use `automation.turn_on` + `automation.trigger` once after apply/enable, or a documented trigger; must not double-publish vs song automations.

**Durations:** From library show / legacy stub `duration` (seconds). Missing → existing `DEFAULT_SONG_DURATION_SECONDS` with a note on apply preview.

### 3) Create vs adopt-existing

| Situation | Behavior |
| --- | --- |
| Loop found by `playlistLoop.id` **or** alias (`playlistLoopAlias`, default Christmas Playlist Loop) **and** valid config id | **Adopt** that `config_id`. Persist resolved id into settings (`playlistLoop.id`). |
| Loop found by alias but **no** config id | **Block** manage/apply; instruct operator to assign an id in HA. |
| No loop found | **Create** with stable config id `hacls_playlist_loop`, alias from settings. |
| Alias collision (multiple matches) | **Block**; require settings `playlistLoop.id`. |
| Index helper | Prefer `playlistIndexEntity` / `input_number.christmas_playlist_index`. Greenfield create: name `"Christmas Playlist Index"`, min `0`, max `max(0, len(playlist)-1)`, step `1`. On playlist length change, update helper **max** only after confirm (same apply). |
| First manage action | Always **preview** (generated config + target entity/id + “adopt vs create”) → explicit confirm. Never write on detect/import alone (0.6.3 import stays read-mostly toward HA). |

### 4) Backup / overwrite / hand-edit policy

| Rule | Contract |
| --- | --- |
| **Pre-image** | Before every `POST` config write: read live config; compute SHA-256 of canonical JSON. |
| **Backup file** | Write under `config/hacls/backups/playlist-loop/{utc_ts}_{config_id}.json` containing `{ configId, alias, sha256, savedAt, config, schedulePlaylist, gapSeconds }`. Retain last **10** per config id. |
| **Expect header / body** | Apply requires `expectSha256` matching live pre-image, or `"absent"` for create. Mismatch → **409** (no write). |
| **HACLS fingerprint** | After successful write, store `haLoop.lastWrittenSha256` (+ `configId`, `writtenAt`) in `schedule.json` or settings side-car. |
| **Hand-edit drift** | If live SHA ≠ `lastWrittenSha256` → refuse apply unless `forceHandEditOverwrite: true` **and** UI checkbox acknowledging loss of HA UI edits. No automatic 3-way merge in v1. |
| **Running loop** | Refuse apply while adopted automation `current > 0` / running (same spirit as Designer `loop-running`), unless operator disables it first. Refuse apply inside show window without window-ack (reuse Schedule/Designer window ack semantics). |
| **Restore** | Admin `POST` restore from a listed backup; same expectSha / running guards. |

### 5) Relationship to `switch.hacls_schedule`

Add `schedule.json` field:

```json
"loopMode": "mqtt_publisher" | "ha_automation"
```

Default: `"mqtt_publisher"` (0.6.x behavior preserved until operator opts in).

| `loopMode` | MQTT publisher (`schedule.py` loop) | `switch.hacls_schedule` |
| --- | --- | --- |
| `mqtt_publisher` | Runs when enabled (current 0.6) | Toggles `schedule.enabled` + publisher start/stop. Dual-fire checks vs HA loop remain. |
| `ha_automation` | **Must not publish.** Publisher idle regardless of leftover flags. | Toggles **HA automation** `turn_on` / `turn_off` for the managed/adopted loop entity. `schedule.enabled` mirrors automation enabled state. |

**Mode switch into `ha_automation`:** requires apply (or already-managed loop) + confirm; forces publisher stopped; if HA loop was off, leave off until switch/UI enables it — do **not** auto-enable the live night without confirm.

**Mode switch back to `mqtt_publisher`:** require confirm; remind operator to disable HA loop first; refuse enabling publisher while HA loop entity is on (existing dual-fire rule).

### 6) HTTP / API + UI surface

All routes: **admin session** (`requires_auth` + admin assert). Never public / Cloudflare visitor.

| Method | Path | Role |
| --- | --- | --- |
| `GET` | `/api/hacls/schedule` | Existing payload **plus** `loopMode`, `haLoop: { configId, entityId, alias, enabled, lastWrittenSha256, drift, writable }` |
| `PUT` | `/api/hacls/schedule` | Playlist / `forceOutsideWindow` / `loopMode` (mode change may 409 if preconditions unmet). Enabling publisher while HA loop on still blocked. |
| `GET` | `/api/hacls/schedule/ha-loop/preview` | Resolve adopt/create target; return generated config JSON, vocabulary notes, durations used, drift, backup-needed flag. No writes. |
| `POST` | `/api/hacls/schedule/ha-loop/apply` | Body: `{ confirm: true, expectSha256, forceHandEditOverwrite?: boolean }`. Backup → write automation → update helper max → set `loopMode`/`lastWrittenSha` → reload automation. |
| `GET` | `/api/hacls/schedule/ha-loop/backups` | List backups (metadata; no huge dumps by default). |
| `POST` | `/api/hacls/schedule/ha-loop/restore` | `{ backupId, expectSha256, confirm: true }`. |
| Existing | `/api/hacls/schedule/start\|stop` | In `ha_automation` mode: map to automation on/off (not MQTT start). |

**UI (Schedule tab):**

- Mode selector: “HACLS MQTT publisher (interim)” vs “Home Assistant automation (recommended)”.
- When HA mode: playlist editor → **Preview & apply to HA** (not silent save-to-automation on every drag).
- Show adopted entity/alias, drift badge, dual-fire impossible banner in HA mode.
- Enable checkbox copy: enables/disables the visible HA automation.
- Keep legacy import banner behavior (still does not rewrite HA).

**Settings:** surface `playlistLoop` id/alias + `playlistIndexEntity` (already partially present); link “manage in Schedule”.

### 7) Version

| Choice | Decision |
| --- | --- |
| **0.6.5** | **Selected** — stay on the 0.6 line; HA loop + detect polish ship as 0.6.5. Default remains `mqtt_publisher`; `ha_automation` is opt-in. |
| 0.7.0 | Deferred — reserve for a later breaking / ownership cutover if needed. |

Bump `custom_components/hacls/manifest.json` `version` to `0.6.5` with the implementation PR. Branch `feat/0.6.5-…`; release version is **0.6.5**.

### 8) Explicit non-goals (v1)

- Rewriting or deleting per-song “Christmas Light Show - *” automations / scripts
- Rewriting sunset-on / lights-off automations
- Removing `schedule.py` MQTT publisher code (stays for `mqtt_publisher` mode + rollback)
- Automatic three-way merge of hand-edited automations
- File-based `automations.yaml` / `.storage` patching
- Blueprint-based loops
- Cross-midnight / overnight show windows (refuse loop apply; same as Designer `loopWriteRefusal`)
- Making Designer `haWriteGuard` the Schedule production writer
- Public or non-admin write routes
- cougar / live deploy without explicit approval
- Changing MQTT topic schema or public now-playing APIs

### 9) Security notes

- Admin-only; same exposure class as `PUT /api/hacls/schedule` and legacy import.
- No new tokens; MQTT credentials remain in HA MQTT integration.
- Cap apply body ≤ **100 KB**; playlist length cap consistent with library/legacy (≤ 100 songs).
- Validate MQTT topic and payloads against settings / mappings allowlists; reject templated or non-string payloads in generator.
- Backups only under `config/hacls/backups/`; never expose backup file paths on public APIs.
- Apply/restore must not log full automation bodies at info level (debug only, truncated).
- Dual-publish remains a hard invariant.
- Security-reviewer on new write endpoints before release.

---

## Implementation plan

1. ~~Architect freezes write contracts~~ **done (this document)**
2. Backend: `loopMode`, preview/apply/backup/restore, config-API writer, switch mapping, publisher gate
3. Frontend: Schedule mode UI, preview/apply confirm, drift / dual-fire copy
4. QA / security / docs / architecture-map bump to 0.6.5

## Task ownership

| Task | Agent | Status |
| --- | --- | --- |
| ADR-010 | orchestrator | done |
| Architecture | architect | **done — APPROVE** |
| Backend | backend-developer | **done** |
| Frontend | frontend-developer | pending |
| Security review | security-reviewer | pending (before release) |

## Outstanding risks (accepted)

| Risk | Mitigation |
| --- | --- |
| UI vs YAML automation storage | Config API only; refuse targets without config id |
| Hand-edit clobber | drift detect + `forceHandEditOverwrite` |
| Operator live loop damage | preview + confirm + backup; never write on import alone |
| Helper create API variance | Prefer adopt; create via `input_number/create` only when missing |
| Large related song automations | Out of scope; loop body stays index/mqtt/delay only |

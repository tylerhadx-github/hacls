# HACLS architecture map

Last updated: 2026-12-05 (0.6.5 HA-owned playlist loop)

## Applications

| Surface | Role | Auth |
| --- | --- | --- |
| `custom_components/hacls` | Home Assistant integration: panel, APIs, now-playing, analyze, library, schedule, public page | Admin session for designer APIs; public read-only for visitor JSON/page |
| `frontend/` (HACLS_BUILD=1) | Designer + Live House + Settings/Library/Schedule tabs, packaged into `www/designer` | HA admin sidebar |
| `frontend/` public build | Street-facing now-playing SPA into `www/public` | None (read-only) |
| `playlist-player/` | Legacy Docker player (port 5003). Not required after 0.6.0 for new installs | Legacy |

## Shipped through 0.5.0

- Sidebar panel tabs: `designer`, `live`
- MQTT play topic → in-memory now-playing → `sensor.hacls_now_playing` + authenticated `GET /api/hacls/nowplaying`
- Authenticated `POST /api/hacls/analyze` (ffmpeg + numpy)
- Config flow: MQTT topic + access mode + domain/player URL → `sensor.hacls_public_page_url`
- Shows/analyses in browser IndexedDB only
- One procedural house (`split_level` mesh profile)

## 0.6.0 decision (ADR-style)

**Single release ships thin v1 of all six roadmap items.** Prefer small contracts and defer polish, not defer whole features. See `docs/delivery/hacls-0.6.0-scope.md`.

### Non-negotiables

- Local LAN first; no cloud in the show path.
- Cloudflare free-plan tunnel: page + JSON OK; song audio not served via free public hostname.
- No SshController-like write surfaces on the public internet.
- Secrets stay out of the repo; MQTT credentials stay in HA's MQTT integration.
- Do not deploy to cougar / edit live HA without explicit user approval.

### 0.6.0 contract pointers

Full freeze (APIs, `config/hacls/` layout, MQTT, tabs, entities, audio policy, schedule, house packs, workstreams): [`docs/delivery/hacls-0.6.0-scope.md`](delivery/hacls-0.6.0-scope.md).

| Concern | Contract summary |
| --- | --- |
| Library | `config/hacls/library/{index.json,shows/,audio/}`; authenticated CRUD; `SavedShow` unchanged |
| Public page | Opt-in `/hacls_static/public/?token=…` + `GET /api/hacls/public/{token}/nowplaying`; audio gated by token and `audioServing` |
| Settings | Panel Settings tab + HA Configure; `settings.json` + entry options |
| House packs | Bundled `www/packs/<id>/pack.json` + `meshProfile` (≥3 packs) |
| Wizard | Extended config flow + in-panel checklist; Lovelace iframe/`preview3d` non-blocking |
| Schedule | `schedule.json` + `switch.hacls_schedule` / `sensor.hacls_schedule`; default `loopMode: mqtt_publisher` |
| Legacy import (0.6.3) | Admin `GET/POST /api/hacls/legacy/{detect,import}` → library stubs + mappings + schedule playlist; never rewrites HA YAML; see [`docs/delivery/hacls-legacy-setup-import.md`](delivery/hacls-legacy-setup-import.md) |
| Playlist loop | In-integration MQTT scheduler. Preview can show generated YAML; HACLS does not write `automations.yaml`. Dual-fire still warned if an HA loop is on. |

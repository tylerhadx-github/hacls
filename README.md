<p align="center">
  <img src="https://raw.githubusercontent.com/tylerhadx-github/hacls/main/docs/assets/banner.svg" alt="HACLS: an easy light show generator for Home Assistant" width="100%">
</p>

<p align="center">
  <a href="https://github.com/hacs/integration"><img alt="HACS custom repository" src="https://img.shields.io/badge/HACS-Custom-orange.svg"></a>
  <a href="https://github.com/tylerhadx-github/hacls/releases"><img alt="Release" src="https://img.shields.io/github/v/release/tylerhadx-github/hacls?include_prereleases"></a>
  <a href="https://github.com/tylerhadx-github/hacls/actions/workflows/validate.yml"><img alt="Validate" src="https://github.com/tylerhadx-github/hacls/actions/workflows/validate.yml/badge.svg"></a>
  <img alt="Home Assistant 2024.7+" src="https://img.shields.io/badge/Home%20Assistant-2024.7%2B-41BDF5.svg">
  <a href="LICENSE"><img alt="License: MIT" src="https://img.shields.io/badge/License-MIT-green.svg"></a>
  <a href="https://tylerhadx-github.github.io/hacls/"><img alt="Live demo" src="https://img.shields.io/badge/demo-3D%20house-667eea.svg"></a>
</p>

<p align="center">
  <a href="https://my.home-assistant.io/redirect/hacs_repository/?owner=tylerhadx-github&repository=hacls&category=integration">
    <img alt="Open your Home Assistant instance and open this repository in HACS" src="https://my.home-assistant.io/badges/hacs_repository.svg">
  </a>
</p>

<p align="center">
  <a href="https://tylerhadx-github.github.io/hacls/"><strong>▶ Live 3D demo</strong></a> — music-synced house preview (no Home Assistant required)
</p>

HACLS turns a song and a few lights into a timed, music-synced light show. Place your lights on a 3D model of your house, let the Director pick colors and effects for the music, preview it, and export it to Home Assistant. Because it runs **inside** Home Assistant, you can use any light or switch entity HA already knows — not only a short vendor list. It still prefers your local network over any vendor cloud when a local path exists, so a show keeps running when the internet does not.

> **Status: 0.6.4, early.** Sidebar tabs cover Designer, Live House, Library, Schedule, and Settings. Song analysis, now-playing, HA library storage, in-package public page, house packs, and the MQTT playlist loop live in the integration. Read [Current limitations](#current-limitations) before you install.

<p align="center">
  <img src="https://raw.githubusercontent.com/tylerhadx-github/hacls/main/docs/assets/designer-3d-house.png" alt="The HACLS Designer showing the 3D house at night" width="360">
</p>

## Contents

- [Features](#features)
- [Install](#install)
- [Using it](#using-it)
- [Current limitations](#current-limitations)
- [Local LAN first (not a brand allowlist)](#local-lan-first-not-a-brand-allowlist)
- [Security](#security)
- [Roadmap](#roadmap)
- [Repository layout](#repository-layout)
- [Development](#development)
- [Music and copyright](#music-and-copyright)
- [License](#license)

## Features

| | |
| --- | --- |
| **Sidebar panel** | A HACLS entry in the Home Assistant sidebar (administrators only) with **Designer**, **Live House**, **Library**, **Schedule**, and **Settings** tabs. Live House mirrors your lights on the 3D house over your HA login — no LAN iframe. |
| **3D house** | A Three.js house at night with fixtures you click to place and assign: sconces, lamp post, bushes, trees, gutter strips. Try the [live demo](https://tylerhadx-github.github.io/hacls/) (static Pages preview with a short royalty-free clip — no Home Assistant required). |
| **Song analysis** | Upload a song in the panel; authenticated `POST /api/hacls/analyze` runs spectral-flux analysis on the HA host (ffmpeg + numpy). |
| **Make my show** | The Director chooses colors, a lead effect and how busy the lights are for the song and your lights. It runs in your browser. |
| **Timeline editor** | Beat-aligned effects you can edit, with a 2D and 3D preview. |
| **Home Assistant export** | Writes shows as Home Assistant scripts and plays them over MQTT. |
| **Any HA light or switch** | **Import from HA** pulls in the entities already in your instance (Zigbee, Z-Wave, Matter, Wi‑Fi, MQTT, cloud bridges, helpers, …). If Home Assistant can control it, you can place it on the house and put it in a show. |
| **Local control first** | When several paths exist, HACLS prefers LAN/local integrations (for example LIFX LAN, Govee LAN via a bridge, localtuya) over cloud APIs. Cloud-backed entities still work through Home Assistant; dense per-cue cloud traffic is rate-limited / kept off the hot path where we can. |
| **Any install type** | A Python integration, so it works on Home Assistant OS, Supervised, Container and Core. |

## Install

### Requirements

- Home Assistant 2024.7 or newer, any install type.
- [HACS](https://hacs.xyz), or the built-in Marketplace in Home Assistant 2026.11 and newer.
- **MQTT.** Shows run over MQTT, so HACLS checks for it during setup and asks for the play topic (default `christmas/lights/play`). If you do not have a broker yet:
  1. Install and start the **Mosquitto broker** add-on from **Settings → Add-ons** (or set up a broker you already run).
  2. Configure the **MQTT** integration if prompted.
  3. Continue the HACLS setup. The Docker player uses the same broker through `MQTT_HOST`, `MQTT_PORT` and its credentials.

### With HACS or the Marketplace

1. Click the button at the top of this page, or in HACS open the menu, choose **Custom repositories**, and add `https://github.com/tylerhadx-github/hacls` as category **Integration**. In the Marketplace, use **Add from link**.
2. Download **HACLS** and restart Home Assistant.
3. Go to **Settings > Devices & services > Add integration** and pick **HACLS**.
4. Open **HACLS** in the sidebar.

HACLS is not in the default HACS catalog yet, so it is added as a custom repository.

### Manual install

1. Download `hacls.zip` from the [latest release](https://github.com/tylerhadx-github/hacls/releases), or build it yourself (see [Development](#development)).
2. Unzip it into `<config>/custom_components/hacls/`.
3. Restart Home Assistant and add the **HACLS** integration as above.

### Try it in a scratch Home Assistant first

```bash
docker compose -f dev/docker-compose.yml up -d
```

Open <http://localhost:8123>, create a test user, and add the integration. Remove it with `docker compose -f dev/docker-compose.yml down`. This needs the built package, see [Development](#development).

## Using it

1. Open **HACLS** in the sidebar.
2. In **Configure Lights**, **Import from HA** to bring in lights and switches from your instance, and place them on the house. That is not limited to one brand — anything HA exposes as a light or switch can be imported. The Designer uses the login you are already signed in with, so there is nothing to paste. (Running the Designer outside Home Assistant with Docker still asks for a long-lived access token.)
3. Load a saved show or a Home Assistant script, edit the timeline, and export.

### Lovelace 3D preview (iframe)

No custom card is required. Add a Webpage card that points at the chromeless preview:

```yaml
type: iframe
url: /hacls_static/designer/index.html?view=preview3d
aspect_ratio: 100%
```

See [docs/lovelace/preview3d-iframe.md](docs/lovelace/preview3d-iframe.md) for notes.

## Public page (the URL visitors open)

From 0.6.0 the visitor page ships **inside the integration** at `/hacls_static/public/` (now-playing JSON at `/api/hacls/public/nowplaying`). The older `playlist-player` Docker app on port 5003 remains as a legacy path until you confirm the in-package page and retire it.

Record the visitor URL in the integration (keep personal hostnames out of git):

1. Go to **Settings → Devices & services → HACLS → Configure**.
2. Choose how visitors reach the page:
   - **LAN only** — your own network.
   - **Your own domain** — DDNS / reverse proxy / port forward to your home. Enter the domain; HACLS stores the page URL for `sensor.hacls_public_page_url`. Prefer this when you want visitor **audio** (set Settings → `audioServing` to `public_ok` only if you accept hosting that audio).
   - **Cloudflare Tunnel** — fine for the page and now-playing JSON. On a **free** Cloudflare plan, song audio through a tunnel hostname is not allowed by Cloudflare's terms, so HACLS forces `audioServing` off in tunnel mode.
3. The URL appears as **`sensor.hacls_public_page_url`**.

DNS / cert / generated proxy checklists are still a future wizard; until then you configure the forward or proxy yourself. Cutover steps (prove LAN public page → own domain + audioServing → stop Docker `playlist-player`): [docs/public-page-cutover.md](docs/public-page-cutover.md).

## Current limitations

Be aware of these before you rely on it:

- **Song analysis runs inside the integration** (`POST /api/hacls/analyze`, authenticated). Upload an MP3, WAV, M4A, or FLAC in the Designer; the host needs `ffmpeg` on PATH and installs `numpy` from the integration requirements. No separate analyzer container is required for the HACS panel. The .NET analyzer remains available for standalone Docker / parity checks.
- **The Designer's HA connection** inside the HACLS panel uses your existing Home Assistant login through same-origin authenticated views, so no token is stored. Running the Designer standalone (Docker, or a dev server) still asks for a pasted long-lived token.
- **Now-playing and schedule** live in the integration (MQTT via Home Assistant's broker client). Map payloads in `config/hacls/song-mappings.json`. **Do not** enable `switch.hacls_schedule` while an old Home Assistant playlist-loop automation is still on — both would publish play payloads.
- **Legacy HA import (0.6.3):** Schedule can detect an existing Christmas playlist (loop, index helper, per-song automations) and import library stubs + playlist order. It does not rewrite `scripts.yaml` or disable your HA automations; imported shows are stubs until you open/edit them in the Designer.
- **House packs:** default is the original split-level (2-car); also Midwest ranch (2-car), 1-car ranch, two-story, Cape Cod, and Craftsman (pick in Settings).
- **Docker `playlist-player`:** optional legacy visitor stack; retire it only after the in-package public page works for your install.
- Tested only against Home Assistant 2026.12 in a scratch container. No automated tests cover the integration yet.

## Local LAN first (not a brand allowlist)

HACLS is a Home Assistant integration, so **support starts with whatever entities HA already has**. Zigbee bulbs, Matter plugs, ESPHome, MQTT lights, vendor clouds HA already talks to — Import from HA can bring them onto the house.

**Local LAN first** means priority, not exclusivity: when a device has a solid local path (examples we optimize for include LIFX LAN, Govee LAN through a bridge, and localtuya), prefer that so the show does not die with the internet. Cloud-only entities are still usable through Home Assistant; we try to keep heavy per-cue traffic off fragile cloud APIs. The published rate limits the project checks against are in [`.agents/skills/external-service-limits/limits.md`](.agents/skills/external-service-limits/limits.md).

A later option is driving some fixtures with direct `hass` service calls from the integration (on/off for simple or “unknown” devices) in addition to script export — that path is planned, not the default show engine yet.

## Security

- The sidebar panel is admin-only. The Designer files are static files served by Home Assistant on its normal port, like any custom panel, and contain no secrets.
- Never put a Home Assistant token, an MQTT password or a tunnel token in an issue, a screenshot or this repository.
- Do not expose the Docker apps (`playlist-player`, the .NET Designer API) to the internet without reading [SECURITY.md](SECURITY.md).

## Roadmap

- [x] Designer as a Home Assistant sidebar panel, installable with HACS
- [x] Public page URL recorded in the integration entry (access mode + domain, plus a sensor)
- [x] Browser-side beat analysis bridge (superseded for HACS by in-integration analyze)
- [x] Now-playing inside the integration (MQTT play topic → sensor + `/api/hacls/nowplaying`)
- [x] Python song analysis inside the integration (`POST /api/hacls/analyze`)
- [x] Public visitor page + audio streaming inside the integration (`/hacls_static/public/`, audioServing policy)
- [x] Show schedule / playlist loop managed from HACLS (`switch.hacls_schedule`; disable any old HA loop automation when enabling)
- [x] Detect/import existing HA playlist setup into Library + Schedule (0.6.3 stubs; HA automations left intact)
- [x] More house styles (default split-level 2-car; also Midwest ranch, 1-car ranch, two-story, Cape Cod, Craftsman)
- [x] Live House tab: Three.js house that mirrors live smart-device state (session auth)
- [x] Show install wizard (config flow + panel checklist); Lovelace iframe docs for `?view=preview3d`
- [ ] Retire Docker `playlist-player` after in-package public page is confirmed on a live install ([cutover checklist](docs/public-page-cutover.md))
- [ ] Custom-domain DNS/cert checklist wizard (config today is mode + URL only)

## Repository layout

| Path | What |
| --- | --- |
| `custom_components/hacls/` | The Home Assistant integration |
| `frontend/` | The Designer (Vue 3). `HACLS_BUILD=1 yarn build` builds it into the integration |
| `backend/` | The .NET song analyzer and Designer API (Docker) |
| `playlist-player/` | The .NET playlist player and public page (Docker) |
| `demo/` | GitHub Pages static 3D demo ([live site](https://tylerhadx-github.github.io/hacls/); see `demo/README.md`) |
| `scripts/` | Build and packaging scripts |
| `dev/` | A scratch Home Assistant for testing |

## Development

You need Node 20 or newer, Yarn 3, and Python 3.

```bash
# Build the Designer into the integration and write dist/hacls.zip
scripts/build-designer.sh                              # Linux and macOS
powershell -File scripts\build-designer.ps1            # Windows

# Build the GitHub Pages 3D demo (demo/dist/)
node scripts/build-pages.mjs

# Test in a scratch Home Assistant
docker compose -f dev/docker-compose.yml up -d
```

`dev/ha-config` holds the scratch instance and is git-ignored. The Designer's own checks run with `yarn check:*` in `frontend/` (see `package.json`).

## Music and copyright

Audio files are not part of this repository, and `*.mp3`, `*.wav`, `*.m4a` and `*.flac` are git-ignored. You are responsible for the right to play any music through your lights, and for anything you stream to visitors.

## License

[MIT](LICENSE) © 2026 Tyler Haddix

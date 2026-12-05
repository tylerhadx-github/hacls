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

HACLS turns a song and a few lights into a timed, music-synced light show. Place your lights on a 3D model of your house, let the Director pick colors and effects for the music, preview it, and export it to Home Assistant. It prefers your local network over any vendor cloud, so a show keeps running when the internet does not.

> **Status: 0.5.1, early.** The Home Assistant sidebar panel has **Designer** and **Live House** tabs. Song analysis and now-playing state live in the integration; the public visitor page and audio streaming still use the Docker player for now. Read [Current limitations](#current-limitations) before you install.

<p align="center">
  <img src="https://raw.githubusercontent.com/tylerhadx-github/hacls/main/docs/assets/designer-3d-house.png" alt="The HACLS Designer showing the 3D house at night" width="360">
</p>

## Contents

- [Features](#features)
- [Install](#install)
- [Using it](#using-it)
- [Current limitations](#current-limitations)
- [Local LAN first](#local-lan-first)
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
| **Local control first** | LIFX LAN, Govee LAN through a bridge, localtuya and Home Assistant entities are preferred. Cloud lights are rate-limited and kept off the per-cue path. |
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
2. In **Configure Lights**, **Import from HA** to bring in your lights, and place them on the house. The Designer talks to Home Assistant with the login you are already signed in with, so there is nothing to paste. (Running the Designer outside Home Assistant with Docker still asks for a long-lived access token.)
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

The now-playing page your visitors see is a separate app from the Designer. Today it runs as the `playlist-player` Docker container in this repo; it moves into the integration later (see [Roadmap](#roadmap)). Put it behind your reverse proxy or port forward on port 5003, and its URL is the one you record here.

Record that URL in the integration, not in a note nobody finds:

1. Go to **Settings → Devices & services → HACLS → Configure**.
2. Choose how visitors reach the page:
   - **LAN only** — your own network. You can also record the player address (for example `http://192.168.0.20:5003`).
   - **Your own domain** — you run a reverse proxy (for example Caddy) in front of the player. Enter the domain; HACLS saves the page URL as `https://<domain>`.
   - **Cloudflare Tunnel** — same, but the hostname is a tunnel hostname.
3. The URL appears as **`sensor.hacls_public_page_url`** ("Public page URL"), so it is visible on dashboards and in the integration page.

Two things to know:

- **Audio through a tunnel:** on a free Cloudflare plan, serving song audio through a tunnel public hostname is not allowed by Cloudflare's terms. Audio on the public page is opt-in and off by default; the now-playing info is not affected.
- The DNS check, certificate handling and generated proxy config are planned as a setup wizard. Until then, point your proxy or router at port 5003 yourself.

## Current limitations

Be aware of these before you rely on it:

- **Song analysis runs inside the integration** (`POST /api/hacls/analyze`, authenticated). Upload an MP3, WAV, M4A, or FLAC in the Designer; the host needs `ffmpeg` on PATH and installs `numpy` from the integration requirements. No separate analyzer container is required for the HACS panel. The .NET analyzer remains available for standalone Docker / parity checks.
- **The Designer's HA connection** inside the HACLS panel uses your existing Home Assistant login through same-origin authenticated views, so no token is stored. Running the Designer standalone (Docker, or a dev server) still asks for a pasted long-lived token.
- **Now-playing state is in the integration.** HACLS listens on the configured MQTT play topic (through Home Assistant's MQTT client) and exposes `sensor.hacls_now_playing` plus authenticated `GET /api/hacls/nowplaying`. Live House uses that in the HACS panel. Map MQTT payloads to titles/durations by copying `song-mappings.example.json` to `config/hacls/song-mappings.json` (reload the integration after edits). Unknown payloads do not start a playing session until mapped. The **public visitor page and audio streaming** still run as the `playlist-player` Docker app until that lands in the package too.
- **One house style.** The 3D house is a split-level with a 2-car garage. More styles are planned.
- Tested only against Home Assistant 2026.12 in a scratch container. No automated tests cover the integration yet.

## Local LAN first

A show should not depend on a vendor cloud. HACLS prefers local control (LIFX LAN, Govee LAN through a bridge, localtuya, MQTT on your network, Home Assistant entities) and uses a cloud API only where no local path exists, off the per-cue show path. The published rate limits the project checks against are in [`.agents/skills/external-service-limits/limits.md`](.agents/skills/external-service-limits/limits.md).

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
- [x] More house styles (bundled packs: split-level, ranch, two-story)
- [x] Live House tab: Three.js house that mirrors live smart-device state (session auth)
- [x] Show install wizard (config flow + panel checklist); Lovelace iframe docs for `?view=preview3d`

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

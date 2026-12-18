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

**HACLS** (Home Assistant Christmas / choreographed light shows) turns a song and the lights you already have in Home Assistant into a timed, music-synced show. Place fixtures on a 3D house, analyze the song, let the Director build a timeline, preview it, save it to the Library, and run nights from Schedule. It runs **inside** Home Assistant, so any light or switch entity HA knows can be part of the show — not a short brand allowlist. Local/LAN control is preferred when a local path exists.

> **Status: 0.6.13, early.** Useful for building and running shows today; expect rough edges. Read [Before you rely on it](#before-you-rely-on-it).

<p align="center">
  <img src="https://raw.githubusercontent.com/tylerhadx-github/hacls/main/docs/assets/designer-3d-house.png" alt="The HACLS Designer showing the 3D house at night" width="360">
</p>

## Contents

- [What you get](#what-you-get)
- [Install](#install)
- [First show (typical path)](#first-show-typical-path)
- [Visitor page](#visitor-page)
- [Already have a hand-built HA playlist?](#already-have-a-hand-built-ha-playlist)
- [Before you rely on it](#before-you-rely-on-it)
- [Local LAN first](#local-lan-first)
- [Security](#security)
- [Roadmap](#roadmap)
- [Repository layout](#repository-layout)
- [Development](#development)
- [Music and copyright](#music-and-copyright)
- [License](#license)

## What you get

| | |
| --- | --- |
| **Sidebar panel** | **Designer**, **Live House**, **Library**, **Schedule**, and **Settings** (administrators). |
| **3D house** | Place and assign fixtures (sconces, trees, gutters, …). Several house packs in Settings. Try the [live demo](https://tylerhadx-github.github.io/hacls/) without Home Assistant. |
| **Song analysis** | Upload audio in the Designer; HA runs beat/onset analysis (`ffmpeg` + `numpy` on the host). |
| **Make my show** | The Director builds colors and effects from the analysis and your lights (runs in the browser). |
| **Notes & lyrics accents** | Onsets drive note-chase cues; fetch timed lyrics (LRCLIB lookup, optional Whisper) or import LRC/JSON → color-word flashes on Scene Choreography. |
| **Library** | Shows and audio stored under `config/hacls/` on the HA host (not only the browser). |
| **Schedule** | Nightly playlist + show window. HACLS runs the loop itself over MQTT. Schedule can show generated HA loop YAML for you to paste; it does not write `automations.yaml`. |
| **Visitor page** | Opt-in public SPA. Enable it in Settings and share the tokenized URL. Optional song audio when you allow it. |
| **Any HA light/switch** | **Import from HA** — Zigbee, Matter, MQTT, Wi‑Fi, cloud bridges HA already has, helpers, … |

## Install

### Requirements

- Home Assistant **2024.7+** (any install type: OS, Supervised, Container, Core).
- [HACS](https://hacs.xyz), or Home Assistant Marketplace (2026.11+).
- **MQTT** (shows announce “now playing” over a play topic). Typical path:
  1. Install/start the **Mosquitto broker** add-on (or use a broker you already run).
  2. Set up the **MQTT** integration if prompted.
  3. Add **HACLS** and set the play topic (default `christmas/lights/play` — change it if you want).

### With HACS or the Marketplace

1. Use the badge at the top, or in HACS → **Custom repositories** add `https://github.com/tylerhadx-github/hacls` as **Integration**. In Marketplace, **Add from link**.
2. Download **HACLS** and **restart** Home Assistant.
3. **Settings → Devices & services → Add integration → HACLS**.
4. Open **HACLS** in the sidebar.

HACLS is not in the default HACS catalog yet (custom repository).

### Manual install

1. Download `hacls.zip` from the [latest release](https://github.com/tylerhadx-github/hacls/releases).
2. Extract into `<config>/custom_components/hacls/`.
3. Restart Home Assistant and add the integration.

### Scratch Home Assistant (developers)

```bash
docker compose -f dev/docker-compose.yml up -d
```

Open <http://localhost:8123>, create a user, add HACLS. Tear down with `docker compose -f dev/docker-compose.yml down`. Needs a built package — see [Development](#development).

## First show (typical path)

1. **Settings** — pick a house pack; set access mode if you want a visitor URL later.
2. **Designer → Configure Lights** — **Import from HA**, place fixtures on the house. Uses your existing HA login in the panel (no token paste).
3. **Upload & analyze** a song (MP3/WAV/M4A/FLAC). The host needs `ffmpeg` on `PATH`.
4. **Make my show** / Scene Choreography — generate the timeline; tweak in the editor; optional lyrics import for color-word flashes; regenerate after importing.
5. **Save to Library** — show + analysis live on the HA host.
6. **Schedule** — build a playlist from Library shows, set the show window, keep the loop **off** until you are ready. Prefer one owner for the night: either HACLS’s MQTT publisher **or** an HA playlist-loop automation — not both.
7. **Export / play** — export scripts as needed; play payloads go out on your MQTT play topic so now-playing (and the visitor page) update.

### Ollama suggestions and early playback (0.6.13)

Update HACLS to **0.6.13** in HACS and restart Home Assistant to load the integration and Designer.

HACLS song analysis accepts up to **15 minutes (900 seconds) and 10 MiB**. The standalone .NET analyzer retains its five-minute limit.

For optional suggestions, select an **Ollama AI Task** for data generation in Home Assistant **Settings > System > AI**. In the Designer **Preview** step, describe a look and choose **Suggest settings**. HACLS sends your prompt and a small song/settings summary, without audio, lyrics, or light entity IDs. It uses HA AI Task services without an MCP connection. The configured Ollama host/model may be remote.

Review the suggested **theme, density, and variation**, choose **Apply settings**, then regenerate and preview with the usual controls. Applying a suggestion preserves light inclusion and existing cues; it does not install YAML or start lights. Missing or unsupported preferred tasks show an unavailable message.

To show friends before scheduled hours, choose **Play now** on a **Schedule** playlist row. It runs that one song and its lights immediately, leaving the nightly schedule unchanged. Audio, scripts, and the song MQTT automation must already be installed. **Start** remains the normal nightly-loop control.

### Lovelace 3D preview (optional)

Webpage card, chromeless preview:

```yaml
type: iframe
url: /hacls_static/designer/index.html?view=preview3d
aspect_ratio: 100%
```

Details: [docs/lovelace/preview3d-iframe.md](docs/lovelace/preview3d-iframe.md).

## Visitor page

Visitors open the **in-package** page:

- Turn the visitor page **on** in panel **Settings**. It is off until you do.
- Page: `/hacls_static/public/?token=…` from the Visitor URL in Settings
- Now playing: `GET /api/hacls/public/{token}/nowplaying`
- Audio (optional): `GET /api/hacls/public/{token}/audio/{filename}` when Settings allow it

**Configure** under **Settings → Devices & services → HACLS → Configure** (and the panel **Settings** tab):

| Access mode | Page / JSON | Visitor audio |
| --- | --- | --- |
| **LAN only** | On your network | `lan_only` or `public_ok` as you prefer |
| **Own domain** | DDNS + reverse proxy or port forward to Home Assistant | Allowed — set **Audio serving** to **Public OK** only if you accept hosting song files on your hostname |
| **Cloudflare Tunnel** (free plan) | Fine for page + JSON | Forced **off** (plan/terms + unreliable client IP) |

The recorded URL is **`sensor.hacls_public_page_url`**. You still set up DNS/proxy/port forward yourself. Operator cutover notes (including retiring an old Docker visitor app): [docs/public-page-cutover.md](docs/public-page-cutover.md).

Audio files for streaming must exist in the HACLS library audio store (`config/hacls/library/audio/`), named to match your song mappings.

## Already have a hand-built HA playlist?

If you already run per-song automations, a playlist-loop automation, and an index helper:

- **Schedule → detect / import** can pull playlist order into HACLS as library stubs **without** rewriting your YAML or turning your loop off.
- Keep your existing HA loop running while you explore; leave **`switch.hacls_schedule` off** so two systems do not publish play payloads at once.
- Schedule can show generated playlist-loop YAML. HACLS does not write that YAML into Home Assistant; paste it yourself if you want an HA-owned loop.

## Before you rely on it

- Early software: expect bugs; verify a full night on a non-critical install first.
- Analysis needs **ffmpeg** on the HA host; **numpy** comes from the integration requirements.
- Dense shows can stress cloud-only light APIs — prefer local/LAN entities when you can ([limits notes](.agents/skills/external-service-limits/limits.md)).
- Do **not** run HACLS schedule publish and a separate HA playlist loop enabled at the same time.
- Integration automated tests are still thin; verify on a non-critical night first.

## Local LAN first

**Support = whatever entities Home Assistant already has.** Local LAN first is priority, not exclusivity: prefer solid local paths (examples we optimize for include LIFX LAN, Govee LAN via a bridge, localtuya) so a show survives internet loss. Cloud-backed entities still work through HA; heavy per-cue cloud traffic is kept off the hot path where possible.

## Security

- Sidebar panel is **admin-only**. Designer static files contain no secrets.
- Never put HA tokens, MQTT passwords, or tunnel tokens in issues, screenshots, or this repository.
- Exposing visitor audio means you are hosting music files on your hostname — only enable **Public OK** if that is acceptable for your install. See [SECURITY.md](SECURITY.md).

## Roadmap

- [x] HACS sidebar panel (Designer, Live House, Library, Schedule, Settings)
- [x] In-integration analyze, library, schedule, public page + audio policy
- [x] Import existing HA playlist metadata into Library/Schedule
- [x] Optional HA-owned playlist loop (visible automation, preview/apply)
- [x] Hybrid lyrics fetch (LRCLIB lookup + optional `faster-whisper` job) → same timing JSON / color words
- [ ] Custom-domain DNS/cert wizard (today: mode + URL only)
- [ ] Direct `hass` service cues for simple devices (exploration; script/MQTT remains the show path)

## Repository layout

| Path | What |
| --- | --- |
| `custom_components/hacls/` | Home Assistant integration (what HACS installs) |
| `frontend/` | Designer + public SPA sources |
| `demo/` | GitHub Pages 3D demo |
| `scripts/` | Build / packaging |
| `dev/` | Scratch Home Assistant compose |
| `backend/`, `playlist-player/` | Legacy .NET analyzer / visitor Docker (not required for a new HACS install) |

## Development

Node 20+, Yarn 3, Python 3:

```bash
# Build Designer + public SPA into the integration and write dist/hacls.zip
scripts/build-designer.sh                              # Linux / macOS
powershell -File scripts\build-designer.ps1            # Windows

# GitHub Pages demo
node scripts/build-pages.mjs

# Scratch HA
docker compose -f dev/docker-compose.yml up -d
```

`dev/ha-config` is git-ignored. Frontend checks: `yarn check:*` in `frontend/`.

## Music and copyright

Audio is not in this repository (`*.mp3` / `*.wav` / `*.m4a` / `*.flac` are ignored). You are responsible for rights to play and to stream music to visitors.

## License

[MIT](LICENSE) © 2026 Tyler Haddix

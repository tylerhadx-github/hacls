# HACLS GitHub Pages demo

Static Three.js house preview with a short **royalty-free** synthetic song and lights driven from the audio clock. No Home Assistant, no MQTT, no personal entity IDs.

## Public URL

After the first Pages deploy:

**https://tylerhadx-github.github.io/hacls/**

## Build locally

```powershell
# from repo root
python scripts/generate-demo-audio.py
cd frontend
$env:DEMO_PAGES = '1'
yarn build
# output: demo/dist/
```

Or: `yarn build:pages` from `frontend/` (generates audio then builds).

Preview: serve `demo/dist` at a path that matches the Vite base (`/hacls/`), or open via `npx --yes serve demo/dist -l 4173` and visit `http://localhost:4173/hacls/`.

## Contents

| Path | Role |
| --- | --- |
| `fixtures/house-lights.json` | Scrubbed demo layout (fake `light.demo_*` ids) |
| `audio/demo-clip.wav` | Generated at build time (gitignored `*.wav`) |
| `dist/` | Pages publish output (gitignored) |

## Swapping in a real show later

Replace the clock-driven `buildDemoLightStates(t)` path in `DemoShowKiosk.vue` with a prebaked `show-timeline.json` (frames of `Light3dStates` keyed by time), exported from the Designer. Keep audio royalty-free or omit sound.

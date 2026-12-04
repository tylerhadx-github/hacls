# reference-analyzer

Local-only statistics of a reference light-show clip (how often it changes, how long it holds, how dark and colourful it is, and how well its flashes line up with the music). Used to tune the planner in `frontend/src/services/sceneChoreographer.ts`. It reads one video file, writes aggregate numbers only, and makes no network calls after `npm install`.

Never commit the clip, audio, frames, or derived sequences. `reference/` and `tools/bin/` are git-ignored at the repo root; `node_modules/` and `out/` are ignored by this folder's `.gitignore`.

## Licence note

- Analyze only clips you obtained yourself, for private study.
- Never commit video, audio or sequences (including xLights files) to this repository.
- xLights sequences from vendors are for private numeric study within their licence only. Do not share them or copy them into the repo. This tool reads a video file and its audio track, not xLights sequences.

## Run

Needs Node 18 or newer. ffmpeg and ffprobe come from the `ffmpeg-static` and `ffprobe-static` npm packages (the install downloads their binaries once).

```powershell
cd tools\reference-analyzer
npm install
node analyze.mjs ..\..\reference\dance-jams-compilation.mp4 --doc ..\..\docs\delivery\reference-analysis.md
```

The run takes about 10 s for a 4.5 minute clip.

## Another clip (for example Carol of the Bells)

Keep the output of each clip apart so the first one is not overwritten:

```powershell
node analyze.mjs ..\..\reference\carol-of-the-bells.mp4 --out out\carol
```

This writes `out\carol\summary.json` and `out\carol\report.md`. Add `--doc <path.md>` to also copy the report somewhere (the default run writes `out\summary.json` and `out\report.md` only).

Options: `--out <dir>` (default `out`), `--doc <file>`, `--shuffles <n>` (default 200), `--seed <n>` (default 1), `--cap <n>` (events per second cap, default 4). Runs are deterministic for a given clip and seed.

## What it does

| File | Role |
|---|---|
| `analyze.mjs` | Orchestrates the pipeline, holds the parameters (`P`), writes `summary.json` |
| `report.mjs` | Renders the markdown tables and derives the rules of thumb from the numbers |
| `lib/media.mjs` | ffprobe, ffmpeg audio decode (mono 22.05 kHz float) and raw RGB frame stream (20 fps, 320 px wide); nothing is written to disk |
| `lib/audio.mjs` | FFT, spectral-flux onsets (hop 512, FFT 1024, adaptive median threshold), autocorrelation tempo, beat grids, inter-onset intervals |
| `lib/video.mjs` | 6 x 4 grid: luma, lit fraction, dominant hue bucket (8 hues, white, dark) per cell and frame |
| `lib/events.mjs` | Change events, hold times, scene boundaries, per-second cap |
| `lib/align.mjs` | Alignment within ±50 and ±100 ms, lag scan, shuffled-reference baseline |
| `lib/stats.mjs` | Percentiles, robust thresholds, seeded random numbers |

The rules of thumb in the report are generated from the measured numbers, so they change with the clip. Read the caveats section of the report before using any number: one clip is one show, and onset alignment must be judged against the shuffled baseline, not the raw share.

## Scoring against onsets (same units as a generated show)

`score-onsets.mjs` prints the designer's sync-score numbers (onset hit rate and precision against a shuffled baseline, lift, burstiness, dark gaps; definitions in `frontend/src/services/showSyncScore.ts`) for a stream of light-change times, so the clip and a generated show are compared in the same units. It reads JSON files only (no network, no new dependency); `lib/syncscore.mjs` is its core and `yarn check:syncscore` in `frontend/` checks it gives the same numbers as the TypeScript module.

```powershell
# the clip's own onsets and change times (written under out/, git-ignored; never commit or share this file)
node analyze.mjs ..\..\reference\dance-jams-compilation.mp4 --out out\score --export-times out\score\times.json
node score-onsets.mjs out\score\times.json --stream whole --lag-ms -50 --no-beats
# a Carol-style analyzer response (POST /api/audio/analyze) with changes measured for the same audio
node score-onsets.mjs ..\..\carol-analysis.json --changes carol-changes.json --tolerance-ms 60
```

Options: `--changes <json>` (array of seconds, `{changes:[...]}` of seconds or `{time, kind}`, or an export file), `--stream whole|regions`, `--tolerance-ms` (default 60), `--latency-ms` (widen the window for slow lights), `--lag-ms` (video later than audio; the clip's best lag was -50), `--no-beats` (a flag; it takes no value), `--shuffles` (100), `--seed` (1), `--rests <json>`, `--json <file>`. Numeric options are validated: a bad value, an unknown option or a missing value prints the usage and exits with code 2. `analyze.mjs --export-times <file>` writes the clip's duration, onsets (strength normalised to 0-100), beats, rest blocks and change times; it needs a path (without one the tool prints its usage and exits 2). The onsets and the changes must describe the same audio. The exported times file is a derived sequence of a clip you studied privately: the licence note above applies to it.
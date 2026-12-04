/**
 * Offline pitch accuracy audit (ADR-010 Slice 0): compares `Onset.pitchHz` from an analyzer JSON against independent
 * reference pitch tracks computed directly from the decoded mono audio:
 *   1. Time-domain YIN (de Cheveigne & Kawahara 2002, CMNDF < 0.20 + parabolic lag fit) — fully independent of FFT.
 *   2. High-resolution 16384-pt zero-padded FFT spectral peak (parabolic fit) & YIN-vs-FFT consensus subset.
 *
 * Local only; zero network. Decodes audio using `ffmpeg-static` from `tools/reference-analyzer`.
 *
 * Usage (from frontend/):
 *   node scripts/check-installation.mjs scripts/pitchaudit.run.ts
 *   $env:PITCH_ANALYSIS = 'C:\Windows\Temp\pulselock-s4\s3-carol.json'
 *   $env:PITCH_MP3 = '..\songs\Carol_of_the_Bells.mp3'
 *   $env:PITCH_INTRO_START = '5'; $env:PITCH_INTRO_END = '28'
 *   $env:PITCH_DUMP_INTRO = '1'
 *   node scripts/check-installation.mjs scripts/pitchaudit.run.ts
 */
import fs from 'node:fs'
import path from 'node:path'
import { spawn } from 'node:child_process'

interface RawOnset {
  time: number
  strength: number
  pitchHz: number
  pitchConfidence?: number
  bassStrength?: number
  midStrength?: number
  highStrength?: number
}

interface RawAnalysis {
  duration: number
  bpm: number
  onsets: RawOnset[]
}

interface RefPoint {
  yinHz: number       // > 0 only when YIN CMNDF dip < threshold (truly periodic)
  yinConf: number     // 1 - cmndf(tau)
  fftPeakHz: number   // 16384-pt FFT strongest tonal peak in [80, 2000] Hz
  fftProminence: number
  consensusHz: number // > 0 when YIN and high-res FFT peak agree within +-1 semitone
  hybridHz: number    // YIN when periodic, else high-res FFT peak when tonal (prominence >= 8)
}

const NOTE_NAMES = ['C', 'C#', 'D', 'D#', 'E', 'F', 'F#', 'G', 'G#', 'A', 'A#', 'B']

function hzToMidi(hz: number): number {
  return 69 + 12 * Math.log2(hz / 440)
}

function midiToPitchClass(midi: number): number {
  return ((Math.round(midi) % 12) + 12) % 12
}

function hzToNoteName(hz: number): string {
  if (!(hz > 0)) return '--'
  const m = Math.round(hzToMidi(hz))
  const pc = ((m % 12) + 12) % 12
  const oct = Math.floor(m / 12) - 1
  return `${NOTE_NAMES[pc]}${oct}`
}

function resolveFfmpeg(repoRoot: string): string {
  if (process.env.PITCH_FFMPEG && fs.existsSync(process.env.PITCH_FFMPEG)) {
    return process.env.PITCH_FFMPEG
  }
  const candidates = [
    path.join(repoRoot, 'tools', 'reference-analyzer', 'node_modules', 'ffmpeg-static', 'ffmpeg.exe'),
    path.join(repoRoot, 'tools', 'reference-analyzer', 'node_modules', 'ffmpeg-static', 'ffmpeg'),
  ]
  for (const c of candidates) {
    if (fs.existsSync(c)) return c
  }
  return 'ffmpeg'
}

function decodeMonoFloat32(ffmpegPath: string, mp3Path: string, sampleRate: number): Promise<Float32Array> {
  return new Promise((resolve, reject) => {
    const p = spawn(
      ffmpegPath,
      ['-hide_banner', '-loglevel', 'error', '-i', mp3Path, '-vn', '-ac', '1', '-ar', String(sampleRate), '-f', 'f32le', 'pipe:1'],
      { stdio: ['ignore', 'pipe', 'pipe'] },
    )
    const chunks: Buffer[] = []
    let err = ''
    p.stdout.on('data', (d: Buffer) => chunks.push(d))
    p.stderr.on('data', (d: Buffer) => { err = (err + d.toString()).slice(-2000) })
    p.on('error', reject)
    p.on('close', (code) => {
      if (code !== 0) {
        reject(new Error(`ffmpeg exited ${code}: ${err}`))
        return
      }
      const buf = Buffer.concat(chunks)
      const byteLen = buf.length - (buf.length % 4)
      const ab = buf.buffer.slice(buf.byteOffset, buf.byteOffset + byteLen)
      resolve(new Float32Array(ab))
    })
  })
}

/** Radix-2 in-place complex FFT (forward). */
function createFFT(n: number): (re: Float64Array, im: Float64Array) => void {
  const rev = new Uint32Array(n)
  const cosT = new Float64Array(n / 2)
  const sinT = new Float64Array(n / 2)
  const bits = Math.log2(n)
  for (let i = 0; i < n; i++) {
    let r = 0
    for (let b = 0; b < bits; b++) r |= ((i >> b) & 1) << (bits - 1 - b)
    rev[i] = r
  }
  for (let i = 0; i < n / 2; i++) {
    cosT[i] = Math.cos((2 * Math.PI * i) / n)
    sinT[i] = Math.sin((2 * Math.PI * i) / n)
  }
  return (re, im) => {
    for (let i = 0; i < n; i++) {
      const j = rev[i]
      if (j > i) {
        let t = re[i]; re[i] = re[j]; re[j] = t
        t = im[i]; im[i] = im[j]; im[j] = t
      }
    }
    for (let size = 2; size <= n; size <<= 1) {
      const half = size >> 1
      const step = n / size
      for (let i = 0; i < n; i += size) {
        for (let j = i, k = 0; j < i + half; j++, k += step) {
          const l = j + half
          const tre = re[l] * cosT[k] + im[l] * sinT[k]
          const tim = -re[l] * sinT[k] + im[l] * cosT[k]
          re[l] = re[j] - tre
          im[l] = im[j] - tim
          re[j] += tre
          im[j] += tim
        }
      }
    }
  }
}

/**
 * Pure time-domain YIN pitch estimator (de Cheveigne & Kawahara 2002).
 * Only returns a pitch when CMNDF dips below `threshold` (avoiding subharmonic fallback on aperiodic/bell frames).
 */
function yinPitch(
  samples: Float32Array,
  startIdx: number,
  windowLen: number,
  sampleRate: number,
  minHz = 80,
  maxHz = 2000,
  threshold = 0.20,
): { hz: number; conf: number } {
  const maxLag = Math.min(Math.floor(sampleRate / minHz), Math.floor(windowLen / 2))
  const minLag = Math.max(2, Math.floor(sampleRate / maxHz))
  if (startIdx < 0 || startIdx + windowLen > samples.length || maxLag <= minLag) {
    return { hz: 0, conf: 0 }
  }

  const W = windowLen - maxLag
  const cmndf = new Float64Array(maxLag + 1)
  cmndf[0] = 1
  let runningSum = 0
  for (let tau = 1; tau <= maxLag; tau++) {
    let sum = 0
    for (let j = 0; j < W; j++) {
      const d = samples[startIdx + j] - samples[startIdx + j + tau]
      sum += d * d
    }
    runningSum += sum
    cmndf[tau] = runningSum > 0 ? (sum * tau) / runningSum : 1
  }

  let bestTau = -1
  for (let tau = minLag; tau <= maxLag; tau++) {
    if (cmndf[tau] < threshold) {
      while (tau + 1 <= maxLag && cmndf[tau + 1] < cmndf[tau]) tau++
      bestTau = tau
      break
    }
  }
  if (bestTau < 0) return { hz: 0, conf: 0 }

  let betterTau = bestTau
  if (bestTau > minLag && bestTau < maxLag) {
    const a = cmndf[bestTau - 1]
    const b = cmndf[bestTau]
    const c = cmndf[bestTau + 1]
    const denom = a - 2 * b + c
    if (Math.abs(denom) > 1e-12) {
      const shift = (0.5 * (a - c)) / denom
      if (Math.abs(shift) <= 0.5) betterTau = bestTau + shift
    }
  }

  return { hz: sampleRate / betterTau, conf: Math.max(0, Math.min(1, 1 - cmndf[bestTau])) }
}

/**
 * High-resolution 16384-pt zero-padded FFT (2.69 Hz/bin) over a 4096-sample Hann window: finds the strongest spectral
 * peak in [minHz, maxHz] with parabolic interpolation (no harmonic comb, independent of the backend's HPS/summation).
 */
function createHighResPeakEstimator(sampleRate: number) {
  const winLen = 4096
  const fftSize = 16384
  const fft = createFFT(fftSize)
  const win = new Float64Array(winLen)
  for (let i = 0; i < winLen; i++) win[i] = 0.5 * (1 - Math.cos((2 * Math.PI * i) / winLen))
  const re = new Float64Array(fftSize)
  const im = new Float64Array(fftSize)
  const mags = new Float64Array(fftSize / 2)
  const binHz = sampleRate / fftSize

  return (samples: Float32Array, startIdx: number, minHz = 80, maxHz = 2000): { hz: number; prominence: number } => {
    if (startIdx < 0 || startIdx + winLen > samples.length) return { hz: 0, prominence: 0 }
    re.fill(0)
    im.fill(0)
    for (let i = 0; i < winLen; i++) re[i] = samples[startIdx + i] * win[i]
    fft(re, im)

    const loBin = Math.max(2, Math.floor(minHz / binHz))
    const hiBin = Math.min(fftSize / 2 - 2, Math.ceil(maxHz / binHz))
    for (let k = loBin - 1; k <= hiBin + 1; k++) mags[k] = Math.hypot(re[k], im[k])

    let bestBin = loBin
    for (let k = loBin + 1; k <= hiBin; k++) {
      if (mags[k] > mags[bestBin]) bestBin = k
    }

    const slice = Array.from(mags.subarray(loBin, hiBin + 1)).sort((a, b) => a - b)
    const med = slice[Math.floor(slice.length / 2)] || 1e-12
    const prominence = mags[bestBin] / med

    const a = mags[bestBin - 1]
    const b = mags[bestBin]
    const c = mags[bestBin + 1]
    const denom = a - 2 * b + c
    const shift = denom < -1e-12 ? Math.max(-0.5, Math.min(0.5, (0.5 * (a - c)) / denom)) : 0
    return { hz: (bestBin + shift) * binHz, prominence }
  }
}

function percentile(sorted: number[], p: number): number {
  if (sorted.length === 0) return NaN
  const idx = (sorted.length - 1) * p
  const lo = Math.floor(idx)
  const hi = Math.ceil(idx)
  if (lo === hi) return sorted[lo]
  return sorted[lo] + (sorted[hi] - sorted[lo]) * (idx - lo)
}

function rankArray(values: number[]): number[] {
  const indexed = values.map((v, i) => ({ v, i })).sort((a, b) => a.v - b.v)
  const ranks = new Array<number>(values.length)
  let i = 0
  while (i < indexed.length) {
    let j = i
    while (j + 1 < indexed.length && indexed[j + 1].v === indexed[i].v) j++
    const avgRank = (i + j) / 2 + 1
    for (let k = i; k <= j; k++) ranks[indexed[k].i] = avgRank
    i = j + 1
  }
  return ranks
}

function spearman(xs: number[], ys: number[]): number {
  const n = xs.length
  if (n < 3) return NaN
  const rx = rankArray(xs)
  const ry = rankArray(ys)
  let mx = 0, my = 0
  for (let i = 0; i < n; i++) { mx += rx[i]; my += ry[i] }
  mx /= n; my /= n
  let num = 0, dx2 = 0, dy2 = 0
  for (let i = 0; i < n; i++) {
    const dx = rx[i] - mx
    const dy = ry[i] - my
    num += dx * dy
    dx2 += dx * dx
    dy2 += dy * dy
  }
  return dx2 > 0 && dy2 > 0 ? num / Math.sqrt(dx2 * dy2) : NaN
}

function semitoneError(estHz: number, refHz: number): number {
  return Math.abs(12 * Math.log2(estHz / refHz))
}

function octaveFoldedSemitoneError(estHz: number, refHz: number): number {
  const diff = Math.abs(12 * Math.log2(estHz / refHz)) % 12
  return Math.min(diff, 12 - diff)
}

interface Summary {
  label: string
  totalOnsets: number
  nonZeroEst: number
  compared: number
  medianErrSt: number
  p90ErrSt: number
  within1StCount: number
  within1StPct: number
  exactPcCount: number
  exactPcPct: number
  octaveFoldedWithin1StPct: number
  pureOctaveErrPct: number
  estDistinctPcs: number
  refDistinctPcs: number
  estPcList: string[]
  refPcList: string[]
  spearmanHz: number
  spearmanMidi: number
  estMedianHz: number
  estIqrHz: number
  estOctaveJumpPct: number
}

function evaluate(
  label: string,
  pairs: Array<{ onset: RawOnset; ref: RefPoint }>,
  pickRef: (r: RefPoint) => number,
): Summary {
  const totalOnsets = pairs.length
  const estNonZero = pairs.filter((p) => p.onset.pitchHz > 0)
  const both = pairs.filter((p) => p.onset.pitchHz > 0 && pickRef(p.ref) > 0)
  const errs = both.map((p) => semitoneError(p.onset.pitchHz, pickRef(p.ref))).sort((a, b) => a - b)
  const within1 = both.filter((p) => semitoneError(p.onset.pitchHz, pickRef(p.ref)) <= 1.0).length
  const exactPc = both.filter(
    (p) => midiToPitchClass(hzToMidi(p.onset.pitchHz)) === midiToPitchClass(hzToMidi(pickRef(p.ref))),
  ).length
  const foldWithin1 = both.filter((p) => octaveFoldedSemitoneError(p.onset.pitchHz, pickRef(p.ref)) <= 1.0).length
  const octErrs = both.filter((p) => {
    const e = semitoneError(p.onset.pitchHz, pickRef(p.ref))
    return Math.abs(e - 12) <= 1.0 || Math.abs(e - 24) <= 1.0
  }).length

  // Pitch class diversity across the compared pairs (so est vs ref are apples-to-apples)
  const estPcs = new Set(both.map((p) => midiToPitchClass(hzToMidi(p.onset.pitchHz))))
  const refPcs = new Set(both.map((p) => midiToPitchClass(hzToMidi(pickRef(p.ref)))))

  const estHzSorted = estNonZero.map((p) => p.onset.pitchHz).sort((a, b) => a - b)
  let jumps = 0, consec = 0
  for (let i = 1; i < pairs.length; i++) {
    const prev = pairs[i - 1].onset.pitchHz
    const cur = pairs[i].onset.pitchHz
    if (prev > 0 && cur > 0) {
      consec++
      if (Math.abs(12 * Math.log2(cur / prev)) >= 11) jumps++
    }
  }

  return {
    label,
    totalOnsets,
    nonZeroEst: estNonZero.length,
    compared: both.length,
    medianErrSt: percentile(errs, 0.5),
    p90ErrSt: percentile(errs, 0.9),
    within1StCount: within1,
    within1StPct: both.length ? (within1 / both.length) * 100 : NaN,
    exactPcCount: exactPc,
    exactPcPct: both.length ? (exactPc / both.length) * 100 : NaN,
    octaveFoldedWithin1StPct: both.length ? (foldWithin1 / both.length) * 100 : NaN,
    pureOctaveErrPct: both.length ? (octErrs / both.length) * 100 : NaN,
    estDistinctPcs: estPcs.size,
    refDistinctPcs: refPcs.size,
    estPcList: [...estPcs].sort((a, b) => a - b).map((pc) => NOTE_NAMES[pc]),
    refPcList: [...refPcs].sort((a, b) => a - b).map((pc) => NOTE_NAMES[pc]),
    spearmanHz: spearman(both.map((p) => p.onset.pitchHz), both.map((p) => pickRef(p.ref))),
    spearmanMidi: spearman(
      both.map((p) => Math.round(hzToMidi(p.onset.pitchHz))),
      both.map((p) => Math.round(hzToMidi(pickRef(p.ref)))),
    ),
    estMedianHz: percentile(estHzSorted, 0.5),
    estIqrHz: percentile(estHzSorted, 0.75) - percentile(estHzSorted, 0.25),
    estOctaveJumpPct: consec > 0 ? (jumps / consec) * 100 : NaN,
  }
}

function fmt(n: number, d = 1): string {
  return Number.isFinite(n) ? n.toFixed(d) : 'n/a'
}

function printSummary(s: Summary) {
  console.log(`\n=== ${s.label} (compared ${s.compared}/${s.totalOnsets} onsets; non-zero est ${s.nonZeroEst}/${s.totalOnsets}) ===`)
  console.log(`  semitone error:          median ${fmt(s.medianErrSt, 2)} st, p90 ${fmt(s.p90ErrSt, 2)} st`)
  console.log(`  within +-1 semitone:     ${s.within1StCount}/${s.compared} (${fmt(s.within1StPct)}%)`)
  console.log(`  exact pitch class match: ${s.exactPcCount}/${s.compared} (${fmt(s.exactPcPct)}%); octave-folded +-1 st: ${fmt(s.octaveFoldedWithin1StPct)}%; pure octave err: ${fmt(s.pureOctaveErrPct)}%`)
  console.log(`  distinct pitch classes:  est ${s.estDistinctPcs} [${s.estPcList.join(', ')}] vs ref ${s.refDistinctPcs} [${s.refPcList.join(', ')}]`)
  console.log(`  Spearman correlation:    rho(Hz) = ${fmt(s.spearmanHz, 3)}, rho(MIDI) = ${fmt(s.spearmanMidi, 3)}`)
  console.log(`  est Hz median / IQR:     ${fmt(s.estMedianHz, 1)} Hz / ${fmt(s.estIqrHz, 1)} Hz; consecutive octave jumps: ${fmt(s.estOctaveJumpPct)}%`)
}

async function main() {
  const cwd = process.cwd()
  const repoRoot = fs.existsSync(path.join(cwd, 'songs')) ? cwd : path.resolve(cwd, '..')
  const analysisPath = process.env.PITCH_ANALYSIS ?? 'C:\\Windows\\Temp\\pulselock-s4\\s3-carol.json'
  const mp3Path = process.env.PITCH_MP3 ?? path.join(repoRoot, 'songs', 'Carol_of_the_Bells.mp3')
  const introStart = Number(process.env.PITCH_INTRO_START ?? 5)
  const introEnd = Number(process.env.PITCH_INTRO_END ?? 28)
  const dumpIntro = process.env.PITCH_DUMP_INTRO === '1'
  const sampleRate = 44100

  if (!fs.existsSync(analysisPath)) throw new Error(`Analysis JSON not found: ${analysisPath}`)
  if (!fs.existsSync(mp3Path)) throw new Error(`Audio MP3 not found: ${mp3Path}`)

  const analysis: RawAnalysis = JSON.parse(fs.readFileSync(analysisPath, 'utf8'))
  const ffmpegPath = resolveFfmpeg(repoRoot)
  console.log(`analysis: ${analysisPath} (${analysis.onsets.length} onsets, ${analysis.bpm} BPM, ${analysis.duration.toFixed(2)} s)`)
  console.log(`audio:    ${mp3Path} (decoding mono @ ${sampleRate} Hz via ${path.basename(ffmpegPath)})`)

  const samples = await decodeMonoFloat32(ffmpegPath, mp3Path, sampleRate)
  const fftPeak = createHighResPeakEstimator(sampleRate)
  const yinWinLen = 2048
  const attackSkip = Math.round(0.015 * sampleRate)

  const pairs = analysis.onsets.map((onset) => {
    const startIdx = Math.max(0, Math.min(samples.length - 4096, Math.round(onset.time * sampleRate) + attackSkip))
    const yin = yinPitch(samples, startIdx, yinWinLen, sampleRate, 80, 2000, 0.20)
    const peak = fftPeak(samples, startIdx, 80, 2000)
    const consensusHz = yin.hz > 0 && peak.hz > 0 && semitoneError(yin.hz, peak.hz) <= 1.0 ? yin.hz : 0
    const hybridHz = yin.hz > 0 ? yin.hz : peak.prominence >= 8 ? peak.hz : 0
    return {
      onset,
      ref: {
        yinHz: yin.hz,
        yinConf: yin.conf,
        fftPeakHz: peak.hz,
        fftProminence: peak.prominence,
        consensusHz,
        hybridHz,
      } satisfies RefPoint,
    }
  })

  const isCarol =
    process.env.PITCH_CAROL_OSTINATO === '1' ||
    path.basename(mp3Path).toLowerCase().includes('carol')

  const introPairs = pairs.filter((p) => p.onset.time >= introStart && p.onset.time <= introEnd)
  const pianoPairs = pairs.filter((p) => p.onset.time >= 10.5 && p.onset.time <= 20.2)

  printSummary(evaluate(`Intro [${introStart}..${introEnd}s] vs pure YIN (CMNDF<0.20)`, introPairs, (r) => r.yinHz))
  printSummary(evaluate(`Intro [${introStart}..${introEnd}s] vs Hybrid (YIN else 16k FFT peak)`, introPairs, (r) => r.hybridHz))
  printSummary(evaluate(`Intro [${introStart}..${introEnd}s] vs YIN+FFT16k consensus`, introPairs, (r) => r.consensusHz))
  if (isCarol) {
    printSummary(evaluate(`Solo piano ostinato [10.5..20.2s] vs pure YIN`, pianoPairs, (r) => r.yinHz))
  }
  printSummary(evaluate(`Whole song vs pure YIN (CMNDF<0.20)`, pairs, (r) => r.yinHz))
  printSummary(evaluate(`Whole song vs Hybrid (YIN else 16k FFT peak)`, pairs, (r) => r.hybridHz))
  printSummary(evaluate(`Whole song vs YIN+FFT16k consensus`, pairs, (r) => r.consensusHz))

  // Pitch-class histogram on intro (and solo piano ostinato for Carol)
  const hist = (list: typeof pairs, getHz: (p: (typeof pairs)[number]) => number) => {
    const counts = new Map<string, number>()
    for (const p of list) {
      const hz = getHz(p)
      if (!(hz > 0)) continue
      const n = hzToNoteName(hz)
      counts.set(n, (counts.get(n) ?? 0) + 1)
    }
    return [...counts.entries()].sort((a, b) => b[1] - a[1]).slice(0, 8).map(([k, v]) => `${k}:${v}`).join(', ')
  }
  const allEstPcsIntro = new Set(introPairs.filter((p) => p.onset.pitchHz > 0).map((p) => midiToPitchClass(hzToMidi(p.onset.pitchHz))))
  console.log(`\nIntro [${introStart}..${introEnd}s] all-onset distinct est pitch classes: ${allEstPcsIntro.size} [${[...allEstPcsIntro].sort((a, b) => a - b).map((c) => NOTE_NAMES[c]).join(', ')}]`)
  console.log(`Intro [${introStart}..${introEnd}s] top est notes: ${hist(introPairs, (p) => p.onset.pitchHz)}`)

  if (isCarol) {
    const allEstPcsPiano = new Set(pianoPairs.filter((p) => p.onset.pitchHz > 0).map((p) => midiToPitchClass(hzToMidi(p.onset.pitchHz))))
    console.log(`Piano [10.5..20.2s] all-onset distinct est pitch classes: ${allEstPcsPiano.size} [${[...allEstPcsPiano].sort((a, b) => a - b).map((c) => NOTE_NAMES[c]).join(', ')}]`)
    console.log(`Piano [10.5..20.2s] top est notes: ${hist(pianoPairs, (p) => p.onset.pitchHz)}`)

    // Bar-folded 4-note ostinato check on solo piano bars [10.6..20.2s] (8 bars of 1.20 s: Bb4 - A4 - Bb4 - G4)
    const barStart0 = 10.612
    const barDur = 1.20
    const slots = [0.0, 0.40, 0.58, 0.80]
    let barsChecked = 0
    let contourMatches = 0
    let noteExactMatches = 0
    let slotTotal = 0
    const expectedNotes = ['A#4', 'A4', 'A#4', 'G4']
    for (let bar = 0; bar < 8; bar++) {
      const t0 = barStart0 + bar * barDur
      const picked = slots.map((off) => {
        const target = t0 + off
        const cands = pairs.filter((p) => Math.abs(p.onset.time - target) <= 0.08 && p.onset.pitchHz > 0)
        cands.sort((a, b) => b.onset.strength - a.onset.strength)
        return cands[0]?.onset.pitchHz ?? 0
      })
      if (picked.every((hz) => hz > 0)) {
        barsChecked++
        const [n0, n1, n2, n3] = picked
        if (n0 > n1 && n2 > n1 && n1 > n3) contourMatches++
        for (let s = 0; s < 4; s++) {
          slotTotal++
          if (hzToNoteName(picked[s]) === expectedNotes[s]) noteExactMatches++
        }
      }
    }
    console.log(`Piano ostinato [10.6..20.2s] bar-folded 4-note contour (Bb4>A4<Bb4>G4): ${contourMatches}/${barsChecked} bars; exact note match: ${noteExactMatches}/${slotTotal} (${fmt(slotTotal ? (noteExactMatches / slotTotal) * 100 : NaN)}%)`)
  }

  // Register breakdown across whole song vs pure YIN and vs Hybrid
  const registers: Array<[string, number, number]> = [
    ['Low (<250 Hz, E2-B3)', 80, 250],
    ['Mid-low (250-500 Hz, C4-B4)', 250, 500],
    ['Mid-high (500-1000 Hz, C5-B5)', 500, 1000],
    ['High (>=1000 Hz, >=C6)', 1000, 2500],
  ]
  console.log('\nWhole-song accuracy by reference register (vs Hybrid ref; and vs pure YIN):')
  for (const [name, lo, hi] of registers) {
    const subH = pairs.filter((p) => p.ref.hybridHz >= lo && p.ref.hybridHz < hi && p.onset.pitchHz > 0)
    const w1H = subH.filter((p) => semitoneError(p.onset.pitchHz, p.ref.hybridHz) <= 1.0).length
    const pcH = subH.filter((p) => midiToPitchClass(hzToMidi(p.onset.pitchHz)) === midiToPitchClass(hzToMidi(p.ref.hybridHz))).length
    const subY = pairs.filter((p) => p.ref.yinHz >= lo && p.ref.yinHz < hi && p.onset.pitchHz > 0)
    const w1Y = subY.filter((p) => semitoneError(p.onset.pitchHz, p.ref.yinHz) <= 1.0).length
    console.log(
      `  ${name.padEnd(32)} Hybrid n=${String(subH.length).padStart(3)} +-1st=${fmt(subH.length ? (w1H / subH.length) * 100 : NaN, 1).padStart(5)}% PC=${fmt(subH.length ? (pcH / subH.length) * 100 : NaN, 1).padStart(5)}%  |  YIN n=${String(subY.length).padStart(2)} +-1st=${fmt(subY.length ? (w1Y / subY.length) * 100 : NaN, 1).padStart(5)}%`,
    )
  }

  // Optional PitchConfidence breakdown
  const hasConf = pairs.some((p) => typeof p.onset.pitchConfidence === 'number')
  if (hasConf) {
    console.log('\nAccuracy filtered by Onset.pitchConfidence (vs pure YIN / vs Hybrid):')
    for (const thr of [0.0, 0.35, 0.50, 0.65]) {
      const subY = pairs.filter((p) => (p.onset.pitchConfidence ?? 0) >= thr && p.onset.pitchHz > 0 && p.ref.yinHz > 0)
      const w1Y = subY.filter((p) => semitoneError(p.onset.pitchHz, p.ref.yinHz) <= 1.0).length
      const subH = pairs.filter((p) => (p.onset.pitchConfidence ?? 0) >= thr && p.onset.pitchHz > 0 && p.ref.hybridHz > 0)
      const w1H = subH.filter((p) => semitoneError(p.onset.pitchHz, p.ref.hybridHz) <= 1.0).length
      console.log(
        `  conf >= ${thr.toFixed(2)}: YIN n=${String(subY.length).padStart(3)} +-1st=${fmt(subY.length ? (w1Y / subY.length) * 100 : NaN, 1).padStart(5)}%  |  Hybrid n=${String(subH.length).padStart(3)}/${pairs.length} +-1st=${fmt(subH.length ? (w1H / subH.length) * 100 : NaN, 1).padStart(5)}%`,
      )
    }
  }

  if (dumpIntro) {
    console.log('\nIntro onset-by-onset table:')
    console.log('  idx   time    str   estHz  estN  conf |  yinHz  yinN  | fftPk  pkN   | errYIN')
    introPairs.forEach((p, i) => {
      const errY = p.onset.pitchHz > 0 && p.ref.yinHz > 0 ? semitoneError(p.onset.pitchHz, p.ref.yinHz) : NaN
      const confStr = typeof p.onset.pitchConfidence === 'number' ? p.onset.pitchConfidence.toFixed(2) : ' n/a'
      console.log(
        `  ${String(i).padStart(3)}  ${p.onset.time.toFixed(3).padStart(6)}  ${String(p.onset.strength).padStart(3)}  ${p.onset.pitchHz.toFixed(1).padStart(6)}  ${hzToNoteName(p.onset.pitchHz).padEnd(4)}  ${confStr.padStart(4)} | ${p.ref.yinHz.toFixed(1).padStart(6)}  ${hzToNoteName(p.ref.yinHz).padEnd(4)}  | ${p.ref.fftPeakHz.toFixed(1).padStart(6)} ${hzToNoteName(p.ref.fftPeakHz).padEnd(4)} | ${fmt(errY, 2).padStart(5)}`,
      )
    })
  }
}

await main()

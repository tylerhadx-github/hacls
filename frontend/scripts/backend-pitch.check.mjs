// Repeatable check of the backend pitch tracker (BeatDetectionService.EstimatePitch) on SYNTHETIC audio: no mp3 file needed.
//
//   1. start the backend:   cd backend/AudioAnalyzer.Api && dotnet run --no-launch-profile --urls http://localhost:5000
//   2. run this:            yarn check:backendpitch            (or: node scripts/backend-pitch.check.mjs [baseUrl])
//
// It builds small WAV files of known notes (a fundamental plus two harmonics, a plucked decay), posts each to
// POST /api/audio/analyze and compares the onsets' pitchHz / pitchConfidence with the notes that were played:
//   - mono and stereo, 44.1 kHz, 22.05 kHz and 11.025 kHz (the low rate puts fewer FFT bins on every note);
//   - a file that ends a few milliseconds after the last note starts (the pitch window is cut short by the end of the file:
//     the analysis must still answer, with no NaN, and the cut-short onset must be finite and in range);
//   - the same file twice (the analysis is deterministic);
//   - silence (no onsets, no crash).
// It does not touch the lights, Home Assistant, MQTT or any other host: only the local API on localhost.

const BASE = process.argv[2] || 'http://localhost:5000'
const NOTES = [220, 261.63, 329.63, 440, 523.25, 659.26, 392, 293.66, 349.23, 493.88, 587.33, 246.94] // Hz, a mixed up-and-down run
const SPACING = 0.5 // seconds between note starts
const NOTE_LENGTH = 0.45
const LEAD_IN = 0.25
const TOLERANCE = 0.04 // 4 % (about 0.7 semitone) of the note's frequency
// share of the played notes that must show up as onsets (the 2048-sample onset window is 186 ms at 11 kHz: a note can hide in its neighbour's tail there)
const MIN_FOUND_SHARE = { 44100: 0.9, 22050: 0.9, 11025: 0.7 }
const MIN_RIGHT_SHARE = 0.9 // share of the FOUND notes whose pitch must be right (the pitch tracker's own score)
const MIN_CONFIDENT_SHARE = 0.7 // share of the matched onsets that must report a pitch confidence of 0.35 or more

let failed = 0
let passed = 0
const check = (name, ok, detail = '') => {
  if (ok) passed++
  else failed++
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}${detail ? ` (${detail})` : ''}`)
}

/** PCM16 WAV of `channels` channels from a function of time. */
function wav(sampleRate, channels, seconds, sample) {
  const frames = Math.round(seconds * sampleRate)
  const data = Buffer.alloc(frames * channels * 2)
  for (let i = 0; i < frames; i++) {
    const t = i / sampleRate
    for (let c = 0; c < channels; c++) {
      const v = Math.max(-1, Math.min(1, sample(t, c)))
      data.writeInt16LE(Math.round(v * 32767), (i * channels + c) * 2)
    }
  }
  const header = Buffer.alloc(44)
  header.write('RIFF', 0)
  header.writeUInt32LE(36 + data.length, 4)
  header.write('WAVEfmt ', 8)
  header.writeUInt32LE(16, 16)
  header.writeUInt16LE(1, 20)
  header.writeUInt16LE(channels, 22)
  header.writeUInt32LE(sampleRate, 24)
  header.writeUInt32LE(sampleRate * channels * 2, 28)
  header.writeUInt16LE(channels * 2, 32)
  header.writeUInt16LE(16, 34)
  header.write('data', 36)
  header.writeUInt32LE(data.length, 40)
  return Buffer.concat([header, data])
}

/** The played notes: [{ time, hz }]. */
const schedule = (count) => Array.from({ length: count }, (_, i) => ({ time: LEAD_IN + i * SPACING, hz: NOTES[i % NOTES.length] }))

function tone(notes, hz, t, c) {
  // find the note that started last
  let note
  for (const n of notes) if (n.time <= t) note = n
  if (!note) return 0
  const age = t - note.time
  if (age > NOTE_LENGTH) return 0
  const attack = Math.min(1, age / 0.005)
  const decay = Math.exp(-age * 5)
  const f = note.hz
  const body = Math.sin(2 * Math.PI * f * age) + 0.5 * Math.sin(2 * Math.PI * 2 * f * age) + 0.25 * Math.sin(2 * Math.PI * 3 * f * age)
  const pan = c === 0 ? 1 : 0.8 // a slightly different level in the second channel
  return 0.35 * attack * decay * body * pan
}

async function analyze(name, buffer) {
  const form = new FormData()
  form.append('file', new Blob([buffer], { type: 'audio/wav' }), `${name}.wav`)
  const response = await fetch(`${BASE}/api/audio/analyze`, { method: 'POST', body: form })
  const text = await response.text()
  if (!response.ok) throw new Error(`${name}: HTTP ${response.status} ${text.slice(0, 200)}`)
  return JSON.parse(text)
}

/** Match each played note to the nearest onset (within 80 ms after the start; the analyzer reports the frame centre). */
function score(notes, onsets) {
  const rows = notes.map((note) => {
    let best
    for (const o of onsets) {
      const dt = o.time - note.time
      if (dt < -0.03 || dt > 0.08) continue
      if (!best || Math.abs(dt) < Math.abs(best.time - note.time)) best = o
    }
    return { note, onset: best }
  })
  const found = rows.filter((r) => r.onset)
  const right = found.filter((r) => r.onset.pitchHz > 0 && Math.abs(r.onset.pitchHz - r.note.hz) / r.note.hz <= TOLERANCE)
  const confident = found.filter((r) => typeof r.onset.pitchConfidence === 'number' && r.onset.pitchConfidence >= 0.35)
  return { rows, found, right, confident }
}

const finiteOnset = (o) =>
  [o.time, o.strength, o.pitchHz, o.pitchConfidence, o.bassStrength, o.midStrength, o.highStrength].every((v) => v === undefined || v === null || Number.isFinite(v)) &&
  o.pitchHz >= 0 &&
  (o.pitchConfidence === undefined || o.pitchConfidence === null || (o.pitchConfidence >= 0 && o.pitchConfidence <= 1))

async function main() {
  try {
    const health = await fetch(`${BASE}/api/audio/health`)
    if (!health.ok) throw new Error(`HTTP ${health.status}`)
  } catch (error) {
    console.error(`The backend is not reachable at ${BASE} (${error.message}). Start it first (see the header of this file).`)
    process.exit(2)
  }

  const count = 10
  const notes = schedule(count)
  const seconds = LEAD_IN + count * SPACING + 0.4

  for (const sampleRate of [44100, 22050, 11025]) {
    for (const channels of [1, 2]) {
      const name = `${sampleRate / 1000} kHz ${channels === 1 ? 'mono' : 'stereo'}`
      const result = await analyze(name.replace(/[ .]/g, '-'), wav(sampleRate, channels, seconds, (t, c) => tone(notes, 0, t, c)))
      const s = score(notes, result.onsets)
      check(`${name}: ${s.found.length} of ${count} notes found as onsets`, s.found.length >= Math.ceil(count * MIN_FOUND_SHARE[sampleRate]), `${result.onsets.length} onsets in total; missing: ${s.rows.filter((r) => !r.onset).map((r) => `${r.note.time}s`).join(", ") || "none"}`)
      check(
        `${name}: the pitch is right (within ${TOLERANCE * 100}%) for ${Math.round(MIN_RIGHT_SHARE * 100)}% or more of the found notes`,
        s.found.length > 0 && s.right.length / s.found.length >= MIN_RIGHT_SHARE,
        `${s.right.length} of ${s.found.length}; wrong: ${s.found.filter((r) => !s.right.includes(r)).map((r) => `${r.note.hz} -> ${r.onset.pitchHz}`).join(', ') || 'none'}`
      )
      check(
        `${name}: confidence is 0.35 or more on ${Math.round(MIN_CONFIDENT_SHARE * 100)}% of the found notes`,
        s.found.length > 0 && s.confident.length / s.found.length >= MIN_CONFIDENT_SHARE,
        `${s.confident.length} of ${s.found.length}`
      )
      check(`${name}: every onset is finite and in range`, result.onsets.every(finiteOnset))
    }
  }

  // truncated end of file: the file ends a few tens of milliseconds after the last note starts, so the 4096-sample pitch window
  // (which starts 35 ms after the onset) is cut short by the end of the file, by different amounts
  for (const afterMs of [60, 75, 90, 110, 140]) {
    const tail = notes.slice(0, 6)
    const lastNote = tail[tail.length - 1]
    const result = await analyze('truncated', wav(44100, 1, lastNote.time + afterMs / 1000, (t, c) => tone(tail, 0, t, c)))
    const label = `truncated end of file (${afterMs} ms after the last note starts)`
    check(`${label}: the analysis answers and every onset is finite and in range`, result.onsets.length > 0 && result.onsets.every(finiteOnset), `${result.onsets.length} onsets`)
    const s = score(tail.slice(0, -1), result.onsets)
    check(`${label}: the notes before the cut are unaffected`, s.right.length >= tail.length - 2, `${s.right.length} of ${tail.length - 1}`)
    const last = result.onsets[result.onsets.length - 1]
    const lastIsTheCutNote = Math.abs(last.time - lastNote.time) < 0.08
    check(
      `${label}: the cut-short onset reports no pitch, or the right one (never a wrong one)`,
      !lastIsTheCutNote || last.pitchHz === 0 || Math.abs(last.pitchHz - lastNote.hz) / lastNote.hz <= TOLERANCE,
      lastIsTheCutNote ? `pitch ${last.pitchHz} Hz, confidence ${last.pitchConfidence}` : 'the cut note is too late to be an onset'
    )
  }
  // deterministic: the same audio twice gives identical onsets
  {
    const file = wav(44100, 1, seconds, (t, c) => tone(notes, 0, t, c))
    const a = await analyze('same-a', file)
    const b = await analyze('same-b', file)
    check('the same audio twice gives identical onsets', JSON.stringify(a.onsets) === JSON.stringify(b.onsets), `${a.onsets.length} onsets`)
  }

  // silence
  {
    const result = await analyze('silence', wav(44100, 1, 3, () => 0))
    check('silence gives no onsets and does not crash', Array.isArray(result.onsets) && result.onsets.length === 0)
  }

  console.log(`backend pitch checks: ${passed} passed, ${failed} failed (${passed + failed} total)`)
  process.exit(failed === 0 ? 0 : 1)
}

main().catch((error) => {
  console.error(error)
  process.exit(1)
})

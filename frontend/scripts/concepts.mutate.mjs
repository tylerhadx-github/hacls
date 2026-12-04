// Mutation proof for `yarn check:concepts` (ADR-010 Slice 1a and 1b). Run from frontend/:
//   node scripts/concepts.mutate.mjs
// For each rule of the `piano_keys` core it breaks that rule in the source (one edit at a time), runs the checks, and requires
// them to FAIL (the mutant is "killed"). The original file text is restored after every run, and at exit, whatever happens.
// A mutant the checks do not kill is a gap in the checks, unless it is listed as `equivalent` (the edit cannot change any
// behaviour because another rule already covers it), which this script states instead of hiding.
// No network, no Home Assistant, no hardware. Do not run it while another process edits the two source files.
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'

const root = process.cwd()
const CORE = 'src/services/visualConceptPianoKeys.ts'
const METRICS = 'src/services/visualConceptMetrics.ts'
const PASS = 'src/services/visualConceptPass.ts'
const PULSE = 'src/services/pulseLock.ts'
const SCENESEC = 'src/services/pulseSceneSections.ts'
const PLAN = 'src/services/planShow.ts'
const YAML = 'src/services/yamlGenerator.ts'
const NORM = 'src/services/showNormalize.ts'
const LIB = 'src/services/showLibraryService.ts'
const STORE = 'src/stores/timelineStore.ts'
const STYLE = 'src/components/ShowStyleControls.vue'
const SYNCVUE = 'src/components/ShowSyncPanel.vue'
const PANEL = 'src/services/showSyncPanel.ts'
const UPLOADER = 'src/components/AudioUploader.vue'

/** [name, file, find, replace, equivalentReason?] */
const MUTANTS = [
  ['confidence gate (>= 0.35) removed', CORE, 'return confidence >= PIANO_KEYS_MIN_CONFIDENCE;', 'return confidence >= 0;'],
  ['unknown confidence counts as 0 instead of 0.5', CORE, 'export const PIANO_KEYS_UNKNOWN_CONFIDENCE = 0.5;', 'export const PIANO_KEYS_UNKNOWN_CONFIDENCE = 0;'],
  ['pitch mode also plays the unconfident notes', CORE, 'qualifying = confidentNotes;', 'qualifying = notes;'],
  ["tilt fallback share (60 %) removed", CORE, "const confidentEnough = notes.length > 0 && share >= PIANO_KEYS_MIN_CONFIDENT_SHARE;", "const confidentEnough = notes.length > 0 && share >= 0;"],
  ["tilt fallback boundary: exactly 60 % falls back", CORE, "const confidentEnough = notes.length > 0 && share >= PIANO_KEYS_MIN_CONFIDENT_SHARE;", "const confidentEnough = notes.length > 0 && share > PIANO_KEYS_MIN_CONFIDENT_SHARE;"],
  ['flat-pitch fallback removed', CORE, 'const flat = spread < PIANO_KEYS_MIN_PITCH_SPREAD_SEMITONES;', 'const flat = false;'],
  ['section minimum of 8 notes removed', CORE, 'export const PIANO_KEYS_MIN_NOTES = PULSE_DEFAULTS.minOnsets;', 'export const PIANO_KEYS_MIN_NOTES = 1;'],
  ["register binning replaced by round-robin", CORE, "let bin = clamp(Math.floor(((from + to) / 2 / n) * count), 0, count - 1);", "let bin = clamp(position % count, 0, count - 1);"],
  ['note clustering removed (one note may straddle two strips)', CORE, 'export const PIANO_KEYS_CLUSTER_SEMITONES = 0.05;', 'export const PIANO_KEYS_CLUSTER_SEMITONES = 0;'],
  ['placement order replaced by id order', CORE, '.sort((a, b) => a.order - b.order ||', '.sort((a, b) => 0 ||'],
  ['rtl direction ignored', CORE, "if (direction === 'rtl') ordered.reverse();", "if (false) ordered.reverse();"],
  ['fewer-than-2-fast-lights guard removed (1 is enough)', CORE, 'if (roles.stage.length < 2) return insufficient(', 'if (roles.stage.length < 1) return insufficient('],
  ['not-in-show lights allowed', CORE, 'if (!isInShow(light)) skip(', 'if (false) skip('],
  ['per-segment cloud entities allowed', CORE, "else if (SEGMENT_ENTITY.test(light.entityId ?? ''))", 'else if (false)'],
  ['plugs allowed', CORE, 'else if (light.type === LightType.GeenioSocket)', 'else if (false)'],
  ['relay transport allowed', CORE, "else if (transport === 'relay_switch')", 'else if (false)'],
  ['cloud_iot lights allowed', CORE, "else if (transport === 'cloud_iot')", 'else if (false)'],
  ['slow lights (LIFX) allowed on the stage', CORE, "else if (getLatencyClass(light) !== 'fast') {", 'else if (false) {'],
  ['white-only strips allowed', CORE, 'else if (light.type === LightType.GoveeStripWhite)', 'else if (false)'],
  ['slow accent on by default', CORE, 'const slowCues = input.slowAccent', 'const slowCues = (input.slowAccent || true)'],
  ['per-light minimum gap removed', CORE, 'if (neighbours.some(t => Math.abs(t - c.time) < limits.minGapSec - EPS)) {', 'if (false) {'],
  ['per-light notes-per-second cap removed', CORE, 'if (windowViolates(mine, at, slowed(limits.maxNotesPerSecPerLight))) {', 'if (false) {'],
  ['whole-stage notes-per-second cap removed', CORE, 'if (windowViolates(acceptedAll, total, slowed(limits.maxNotesPerSecTotal[tier]))) {', 'if (false) {'],
  ['peak aggregate cap lowered to 4', CORE, 'export const PIANO_KEYS_PEAK_RATE = 6;', 'export const PIANO_KEYS_PEAK_RATE = 4;'],
  ['calm half rate removed', CORE, 'export const PIANO_KEYS_CALM_RATE_DIVISOR = 2;', 'export const PIANO_KEYS_CALM_RATE_DIVISOR = 1;'],
  ['thinning keeps the weakest note instead of the strongest', CORE, '[...candidates].sort((a, b) => b.strength - a.strength ||', '[...candidates].sort((a, b) => a.strength - b.strength ||'],
  ['call ceiling not enforced', CORE, 'if (drafts.length > input.callCeiling) {', 'if (false) {'],
  ['the budget drops the strongest notes first', CORE, 'const weakestFirst = [...kept].sort((a, b) => a.strength - b.strength ||', 'const weakestFirst = [...kept].sort((a, b) => b.strength - a.strength ||'],
  ['build-up ramp before a peak ignored', CORE, '? Math.max(start, end - rampSeconds) : end', '? end : end'],
  ['flash always above the rest level by 0 (MIN_RISE = 0)', CORE, 'const MIN_RISE = 10;', 'const MIN_RISE = 0;'],
  ['brightness ignores strength', CORE, 'clamp(c.strength / plan.strengthRef, 0, 1)', '1'],
  ['randomness in a tie-break (Math.random)', CORE, 'droppedNotes.sort((a, b) => a.time - b.time || a.strength - b.strength);', 'droppedNotes.sort(() => Math.random() - 0.5);'],
  ["onset order of the input leaks into the output (the strength tie-break is the input position)", CORE, "(b.strength ?? 50) - (a.strength ?? 50) ||", "a.index - b.index ||"],
  ['spearman ties get the low rank instead of the mean rank', METRICS, 'const rank = (i + 1 + j) / 2;', 'const rank = i + 1;'],
  ['metrics count unconfident notes in rho', METRICS, 'isConfidentPitch(o) ? i : -1', 'i'],
  [
    'weakest-flash floor constant lowered (35 to 5)',
    CORE,
    'export const PIANO_KEYS_BRIGHTNESS_MIN = 35;',
    'export const PIANO_KEYS_BRIGHTNESS_MIN = 5;',
    'equivalent: every tier floor is rest + 10 = 35, 40 or 50, so the 35 constant is never the binding value',
  ],

  // ---------------------------------------------------------------------------------------------------------------
  // Slice 1b: the integration (the pass, Pulse Lock, the planner, the settings, the exporter, the sync panel, the wiring)
  ["coverage: strips outnumbering the pitch clusters are no longer split by rank", CORE, "while (clusters.length < count) {", "while (false) {"],
  ["rest: every strip gets a section-long rest cue, also the ones that play notes", CORE, "if (byKey.has(`${sectionPos}|${stage.lightId}|${pieceIndex}`)) return;", "if (false) return;"],
  ["rest: the idle strips are not claimed (the planner cue stays under the rest cue)", CORE, "for (const stage of roles.stage) (plan.pieces.get(stage.lightId) ?? []).forEach((_, pieceIndex) => claim(sectionPos, stage.lightId, pieceIndex));", "void 0;"],
  ['rest: idle strips always get a rest cue (restIdleStrips ignored)', CORE, 'const restIdle = input.restIdleStrips === true;', 'const restIdle = true;'],
  ['rest: idle strips never get a rest cue', CORE, 'const restIdle = input.restIdleStrips === true;', 'const restIdle = false;'],
  ['pass: every truthy value is a visual concept', PASS, "value === 'piano_keys' ? 'piano_keys' : 'off';", "value ? 'piano_keys' : 'off';"],
  ['pass: one fast strip is enough for the rig status', PASS, 'ok: roles.stage.length >= 2,', 'ok: roles.stage.length >= 1,'],
  ['pass: off still runs the concept', PASS, "if (sanitizeVisualConcept(input.mode) === 'off') return { effects: input.effects as Effect[], report: null };", "if (false) return { effects: input.effects as Effect[], report: null };"],
  ['pass: no share of the ceiling is kept for Pulse Lock', PASS, 'const reserve = input.pulseLockEnabled ? Math.round(ceiling * VISUAL_CONCEPT_PULSE_RESERVE) : 0;', 'const reserve = 0;'],
  ['pass: the limit ignores the Pulse Lock reserve', PASS, 'const limit = Math.max(0, ceiling - reserve);', 'const limit = ceiling;'],
  ["pass: a size that goes over the limit is accepted", PASS, "if (calls <= limit) {", "if (true) {"],
  ["splice: scene and device-effect cues touching the span are trimmed instead of dropped", PASS, "if (!isPlainColourCue(effect)) {", "if (false) {"],
  ['splice: the planner cue is never cut around the span (two cues overlap)', PASS, 'const touching = mine.filter(s => effect.startTime < s.end - EPS && effect.endTime > s.start + EPS);', 'const touching: Array<{ start: number; end: number }> = [];'],
  ['colour: one key per group, so a repeated section loses its own colour', PASS, 'groupId: index, // one colour key per section (see `sectionColours`)', 'groupId: input.sections[index].groupId, // mutated'],
  ['colour: the strips\' colour is never read (palette first colour everywhere)', PASS, 'const cues = effects.filter(e => isShownColourCue(e) && !isOpeningWhiteAccent(e, sections));', 'const cues: Effect[] = [];'],
  ['summary: the budget drops are reported as all drops', PASS, 'dropped ${report.droppedBy.budget} by the call budget', 'dropped ${report.dropped} by the call budget'],
  ['summary: a concept that did nothing gives no reason', PASS, 'Piano keys did nothing: ${report.reason}', 'Piano keys did nothing'],
  ["pulse lock: drives the lights a concept already plays (double driving)", PULSE, "if (drivenByConcept(overlapping, section)) {", "if (false) {"],
  ['pulse lock: its budget steps merge and trim the concept\'s cues', PULSE, "!p.visualConcept && // a visual concept's cue is never merged, trimmed or rewritten by a Pulse Lock budget step", 'true && // mutated'],
  ['pulse lock: counts the concept\'s flashes as its own (flashCues)', PULSE, 'report.flashCues = effects.filter(e => e.parameters.pulseFlash && !e.parameters.visualConcept).length;', 'report.flashCues = effects.filter(e => e.parameters.pulseFlash).length;'],
  ['pulse lock: counts the concept\'s flashes as its own (pulses kept)', PULSE, 'const discreteStarts = [...new Set(effects.filter(e => e.parameters.pulseFlash && !e.parameters.visualConcept).map(e => e.startTime))];', 'const discreteStarts = [...new Set(effects.filter(e => e.parameters.pulseFlash).map(e => e.startTime))];'],
  [
    'pulse lock: scene-swap check counts a concept flash as a pulse flash',
    PULSE,
    'const isPulseFlashCue = (effect: Effect): boolean => (!!effect.parameters.pulseFlash && !effect.parameters.visualConcept) ||',
    'const isPulseFlashCue = (effect: Effect): boolean => (!!effect.parameters.pulseFlash) ||',
    'equivalent: it only runs on the lights Pulse Lock picked, and `pickLanes` already skips every light a concept plays',
  ],
  [
    'scene sections: a concept cue counts as a droppable scene cue',
    SCENESEC,
    '    !p.visualConcept &&',
    '    true &&',
    'equivalent: a concept cue is a plain colour cue with no scene name, and a droppable scene cue needs one',
  ],
  ['planner: the concept result is lost when Pulse Lock is off', PLAN, "if (!input.pulseLock?.enabled) return { effects: conceptual.effects, pulse: null, concept: conceptual.report };", "if (!input.pulseLock?.enabled) return { effects: spaced, pulse: null, concept: conceptual.report };"],
  ['planner: concept cues do not switch on grouped export', PLAN, 'if (show.effects.some(effect => effect.parameters.pulseLock || effect.parameters.visualConcept)) return true;', 'if (show.effects.some(effect => effect.parameters.pulseLock)) return true;'],
  ['snapshot: off is stored as a key', PLAN, "...(visualConcept === 'piano_keys' ? { visualConcept } : {}),", '...({ visualConcept }),'],
  ['snapshot: a concept change does not make Step 3 stale', PLAN, "if ((a.visualConcept ?? 'off') !== (b.visualConcept ?? 'off')) diffs.push('visual concept');", ''],
  ['snapshot: planSettingsFor drops the concept', PLAN, "visualConcept: sanitizeVisualConcept(input.visualConcept) === 'off' ? undefined : 'piano_keys',", 'visualConcept: undefined,'],
  ["summary: the generated-show line forgets the concept", PLAN, "? ` · Visual concept: ${VISUAL_CONCEPT_LABELS[settings.visualConcept]}${concept && !concept.ok ? ' (inactive)' : ''}`", "? ''"],
  ['export: the significance filter may drop or merge concept cues', YAML, '|| !!effect.parameters.visualConcept;', ';'],
  ['file: the concept tag is lost on save/reload', NORM, 'if (raw.visualConcept === true) p.visualConcept = true;', 'if (false) p.visualConcept = true;'],
  ['file: pitchConfidence is lost on save/reload', NORM, 'if (pitchConfidence !== undefined) onset.pitchConfidence = Math.max(0, Math.min(1, pitchConfidence));', 'if (false) onset.pitchConfidence = 0;'],
  ['file: pitchConfidence is not clamped', NORM, 'onset.pitchConfidence = Math.max(0, Math.min(1, pitchConfidence));', 'onset.pitchConfidence = pitchConfidence;'],
  ['file: off is stored (older shows would change)', NORM, "...(visualConcept === 'piano_keys' ? { visualConcept } : {}),", '...({ visualConcept }),'],
  ["library: the cached-song save drops the concept", LIB, "...(sanitizeVisualConcept(existing?.visualConcept) === 'piano_keys' ? { visualConcept: 'piano_keys' as const } : {}),", "...({}),"],
  ['library: off is stored when a show is saved', LIB, "...(timelineStore.visualConcept === 'off' ? {} : { visualConcept: timelineStore.visualConcept }),", '...({ visualConcept: timelineStore.visualConcept }),'],
  ['library: a loaded show does not restore its concept', LIB, 'timelineStore.setVisualConcept(safe.visualConcept);', 'void 0;'],
  ['store: the planner is not given the concept', STORE, "visualConcept: usedSettings.visualConcept ?? 'off'", "visualConcept: 'off'"],
  ['store: the concept report is not kept', STORE, 'this.conceptReport = planned.concept', 'this.conceptReport = null'],
  ['ui: Piano keys stays selectable on a rig that cannot play it', STYLE, ':disabled="mode === \'piano_keys\' && !rig.ok"', ':disabled="false"'],
  ['ui: the sync panel is not told about the concept', SYNCVUE, "visualConcept: timelineStore.lastGenerated?.settings.visualConcept ?? 'off'", "visualConcept: 'off'"],
  ['panel: the Piano keys row is not added', PANEL, 'rows: concept ? [...rowsFromScore(result, hasOnsets), concept] : rowsFromScore(result, hasOnsets),', 'rows: rowsFromScore(result, hasOnsets),'],
  ['panel: the row appears without the concept', PANEL, "input.visualConcept === 'piano_keys' || input.cues.some(c => c.parameters.visualConcept);", 'true;'],

  // ---------------------------------------------------------------------------------------------------------------
  // the fix round (review and QA findings B1 to B4, I1 to I8, and the suggestions)
  ["fix: binByQuantile: the skew clamp is gone (a skewed cluster leaves an edge strip dark)", CORE, "bin = clamp(bin, Math.max(previous, count - (total - position)), previous + 1);", "bin = bin;"],
  ["fix: binByQuantile: a cut may separate equal values", CORE, "if (order[k].value - order[k - 1].value <= 1e-12) continue;", "if (false) continue;"],
  ["fix: binByQuantile: a cluster with nothing to cut is still a candidate (cut = -1)", CORE, ".filter(candidate => candidate.cut >= 0)", ".filter(() => true)"],
  ["fix: binByQuantile: a NaN bin count is not guarded", CORE, "const count = Number.isFinite(bins) ? Math.floor(bins) : 0;", "const count = Math.floor(bins);"],
  ["fix: binByQuantile: a non-finite value takes part in the cut", CORE, ".filter(entry => Number.isFinite(entry.value))", ".filter(() => true)"],
  ["fix: splice: a scene cue that only brushes a claimed span is dropped", PASS, "if (heaviest <= SECTION_EDGE_SLACK + EPS) out.push(effect);", "if (false) out.push(effect);"],
  ["fix: reserved: the planner OnOff cues (peak dark rests) are not reserved", PASS, "if (effect.type === EffectType.OnOff) window(effect);", "if (false) window(effect);"],
  ["fix: reserved: the opening white accents are not reserved", PASS, "if (isOpeningWhiteAccent(effect, sections)) window(effect);", "if (false) window(effect);"],
  ["fix: reserved: a cue that brushes a section (post-peak drop) is not reserved", PASS, "else if (sections.some(s => overlapSeconds(effect, s) > EPS && cueBrushesSection(effect, s))) {", "else if (false) {"],
  ["fix: reserved: an opening accent is any white cue in any section", PASS, "sections.some(s => s.tier === 'peak' && effect.startTime >=", "sections.some(s => true && effect.startTime >="],
  ["fix: reserved: the core plays the notes inside a reserved window", CORE, "if (piece < 0) reservedNotes.push(candidate);", "if (piece < 0) candidates.push(candidate);"],
  ["fix: reserved: the core does not cut the reserved windows out of a strip", CORE, "carve(start, limit, reservedBy.get(stage.lightId) ?? [])", "carve(start, limit, [])"],
  ["fix: colours: a scene cue is not a shown colour cue (the default theme has none)", PASS, "!effect.parameters.pulseLock && !effect.parameters.noteChase;", "!effect.parameters.pulseLock && !effect.parameters.noteChase && !effect.parameters.nativeEffectName;"],
  ["fix: colours: the opening white accent sets a section colour", PASS, "const cues = effects.filter(e => isShownColourCue(e) && !isOpeningWhiteAccent(e, sections));", "const cues = effects.filter(e => isShownColourCue(e));"],
  ["fix: budget: a failed size overwrites a valid best", PASS, "failure = failure ?? trial;", "best = trial;"],
  ["fix: budget: the last size that fits wins, not the biggest", PASS, "if (!best || calls > best.calls) best = trial;", "best = trial;"],
  ["fix: budget: an overshoot clamps to 0 instead of stepping down", PASS, "next = next >= 1 ? Math.min(next, over - 1) : Math.floor(over / 2);", "next = Math.max(0, next);"],
  ["fix: budget: an exact fit does not end the search", PASS, "if (calls === limit) break;", "void 0;"],
  ["fix: budget: the starting size may go below 0 when the base is over the limit", PASS, "let budget = Math.max(0, limit - baseCalls);", "let budget = limit - baseCalls;"],
  ["fix: budget: the pass limit is ignored", PASS, "pass < maxPasses && !tried.includes(budget)", "!tried.includes(budget) && pass < 1000"],
  ["fix: budget: no bisect between the size that fits and the one that does not", PASS, "if (next <= fits || next >= over) next = Math.floor((fits + over) / 2);", "void 0;"],
  ["fix: planner order: the store hands the planner only the in-show lights", STORE, "lights: lightsStore.lights, // the whole rig", "lights: showLights(lightsStore.lights), // the whole rig"],
  ["fix: sync key: placement, names and anchors are not part of the key", PANEL, "lightsSignature(input.lights, conceptActive(input))", "lightsSignature(input.lights, false)"],
  ["fix: sync panel watcher: placement is not watched", SYNCVUE, "lightsSignature(lightsStore.lights, true)", "lightsSignature(lightsStore.lights)"],
  ["fix: sync panel watcher: the generated concept is not watched", SYNCVUE, "timelineStore.showSections, timelineStore.lastGenerated?.settings.visualConcept ?? 'off']", "timelineStore.showSections]"],
  ["fix: pulse lock: any overlap, however small, counts as driven by the concept", PULSE, "overlapping.some(e => !!e.parameters.visualConcept && overlapSeconds(e, section) > CONCEPT_MIN_OVERLAP);", "overlapping.some(e => !!e.parameters.visualConcept);"],
  ["fix: pulse lock: the overlap tolerance is 0", PULSE, "const CONCEPT_MIN_OVERLAP = 0.005;", "const CONCEPT_MIN_OVERLAP = 0;"],
  ["fix: pulse lock: the scene-swap loop drives a light a concept plays", PULSE, "if (drivenByConcept(overlapping, section)) continue;", "void 0;"],
  ["fix: NaN: a non-finite number is not cleaned from the onsets", CORE, "(typeof value === 'number' && Number.isFinite(value) ? value : undefined)", "(typeof value === 'number' ? value : undefined)", "equivalent: every later use re-checks finiteness (the note's strength falls back to 50, the pitch and band helpers test isFinite, binByQuantile skips a non-finite register), and a NaN in a sort comparator reads as a tie, so only the order of notes that are identical in every output field could change; the cleaning is defence in depth, covered by the junk-onset and shuffle checks"],
  ["fix: ties: the pitch tie-break is gone", CORE, "(a.pitchHz ?? 0) - (b.pitchHz ?? 0) ||", "0 ||"],
  ["fix: ties: the band-strength tie-break is gone", CORE, "(b.bassStrength ?? 0) - (a.bassStrength ?? 0) ||", "0 ||"],
  ["fix: ties: the mid-strength tie-break is gone", CORE, "(b.midStrength ?? 0) - (a.midStrength ?? 0) ||", "0 ||"],
  ["fix: ties: the high-strength tie-break is gone", CORE, "(b.highStrength ?? 0) - (a.highStrength ?? 0) ||", "0 ||"],
  ["fix: ties: the pitch-confidence tie-break is gone", CORE, "(b.pitchConfidence ?? -1) - (a.pitchConfidence ?? -1) ||", "0 ||", "equivalent: two onsets with the same time, strength and pitch differ only in confidence, and the confidence only decides whether a note qualifies, which does not depend on the order; the cue and the dropped count are the same either way"],
  ["fix: too_few_confident: reported as flat_pitch", CORE, "row.fallbackReason = tooFew ? 'too_few_confident' : confidentEnough ? 'flat_pitch' : 'low_confidence';", "row.fallbackReason = confidentEnough ? 'flat_pitch' : 'low_confidence';"],
  ["fix: too_few_confident: the status does not know a section with too few confident notes", CORE, "const tooFew = confidentEnough && !flat && confidentNotes.length < PIANO_KEYS_MIN_NOTES;", "const tooFew = false;"],
  ["fix: rho: the headline is the whole-show number", METRICS, "const headline = modesGiven ? rhoPitched : rho;", "const headline = rho;"],
  ["fix: rho: the tilt sections stay in the pitched number", METRICS, "const pitchedMatched = modesGiven ? matchedConfident.filter(i => !inTilt(notes[i].time)) : matchedConfident;", "const pitchedMatched = matchedConfident;"],
  ["fix: panel: every played section is told to the score as pitched", PANEL, "return pitchSectionStatus(notes).pitched ? 'pitch' : 'tilt';", "return 'pitch';"],
  ["fix: reanalyse: the warning is never given", PASS, "if (needsReanalysis) warnings.push(VISUAL_CONCEPT_REANALYSE_WARNING);", "void 0;"],
  ["fix: reanalyse: a song that has pitch confidence still warns", PASS, "if (typeof onset.pitchConfidence === 'number' && Number.isFinite(onset.pitchConfidence)) return false;", "void 0;"],
  ["fix: reanalyse: the settings note is never shown", STYLE, "v-if=\"timelineStore.conceptReport?.needsReanalysis\"", "v-if=\"false\""],
  ["fix: summary: \"(inactive)\" is never added", PLAN, "${concept && !concept.ok ? ' (inactive)' : ''}", ""],
  ["fix: file: a band strength is not clamped", NORM, "if (band !== undefined) onset[key] = Math.max(0, Math.min(100, band));", "if (band !== undefined) onset[key] = band;"],
  ["fix: file: pitchConfidence is not clamped at 0", NORM, "onset.pitchConfidence = Math.max(0, Math.min(1, pitchConfidence));", "onset.pitchConfidence = Math.min(1, pitchConfidence);"],
  ["fix: new song: a concept the user has not touched is kept", PASS, "userEdited ? sanitizeVisualConcept(current) : 'off';", "sanitizeVisualConcept(current);"],
  ["fix: new song: a concept the user chose is reset", PASS, "userEdited ? sanitizeVisualConcept(current) : 'off';", "'off';"],
  ["fix: new song: the uploader does not reset an untouched concept", UPLOADER, "timelineStore.resetVisualConceptForNewSong()", "false"],
  ["fix: new song: a choice in the style controls is not marked as the user's", STORE, "this.visualConceptEdited = true;", "void 0;"],
  ["fix: new song: a load marks the concept as the user's", STORE, "this.visualConceptEdited = false; // a load", "this.visualConceptEdited = true; // a load"],
]

const originals = new Map()
const restore = () => {
  for (const [file, text] of originals) fs.writeFileSync(path.join(root, file), text)
}
process.on('exit', restore)
process.on('SIGINT', () => { restore(); process.exit(130) })
for (const file of new Set(MUTANTS.map(m => m[1]))) originals.set(file, fs.readFileSync(path.join(root, file), 'utf8'))

// --dry: only check that every edit target is found exactly once (no source is touched, no check is run)
// (kept before the baseline run: it is how a stale anchor is found after the sources change)
if (process.argv.includes('--dry')) {
  let bad = 0
  for (const [name, file, find] of MUTANTS) {
    const hits = originals.get(file).split(find).length - 1
    if (hits !== 1) { console.log(`ANCHOR  ${name}: found ${hits} times in ${file}`); bad++ }
  }
  console.log(`anchors: ${MUTANTS.length - bad} of ${MUTANTS.length} found exactly once`)
  originals.clear() // nothing was changed, nothing to restore
  process.exit(bad === 0 ? 0 : 1)
}

const runChecks = () =>
  spawnSync(process.execPath, ['scripts/check-installation.mjs', 'scripts/concepts.checks.ts'], { cwd: root, encoding: 'utf8', timeout: 120000, maxBuffer: 64 * 1024 * 1024 })

const baseline = runChecks()
if (baseline.status !== 0) {
  console.error('The checks fail before any mutation; fix them first.\n' + (baseline.stderr || baseline.stdout).slice(0, 2000))
  process.exit(2)
}

const only = process.argv.find(a => a.startsWith('--only='))?.slice(7)
let killed = 0
let survived = 0
let equivalent = 0
let harness = 0
for (const [name, file, find, replace, equivalentReason] of MUTANTS) {
  if (only && !name.includes(only)) continue
  const original = originals.get(file)
  const hits = original.split(find).length - 1
  if (hits !== 1) {
    console.log(`HARNESS  ${name}: the edit target was found ${hits} times in ${file} (needs exactly 1)`)
    harness++
    continue
  }
  fs.writeFileSync(path.join(root, file), original.replace(find, () => replace))
  let result
  try {
    result = runChecks()
  } finally {
    fs.writeFileSync(path.join(root, file), original)
  }
  const out = `${result.stdout ?? ''}${result.stderr ?? ''}`
  const failures = out.split('\n').filter(l => l.startsWith('FAIL '))
  const crashed = result.status !== 0 && failures.length === 0
  if (result.status !== 0) {
    if (equivalentReason) {
      console.log(`UNEXPECTED KILL ${name} (marked equivalent)`)
      harness++
    } else {
      killed++
      const first = failures[0] ? failures[0].slice(5, 110) : crashed ? (out.split('\n').find(l => /Error/.test(l)) ?? 'crashed').slice(0, 110) : ''
      console.log(`killed   ${name}  [${failures.length || 'crash'} failing check${failures.length === 1 ? '' : 's'}; e.g. ${first}]`)
    }
  } else if (equivalentReason) {
    equivalent++
    console.log(`survived ${name}  (${equivalentReason})`)
  } else {
    survived++
    console.log(`SURVIVED ${name}  <-- a rule the checks do not protect`)
  }
}
restore()
const same = [...originals].every(([file, text]) => fs.readFileSync(path.join(root, file), 'utf8') === text)
console.log(`\nmutants: ${MUTANTS.length}; killed ${killed}; survived ${survived}; equivalent ${equivalent}; harness problems ${harness}; sources restored: ${same}`)
process.exit(survived > 0 || harness > 0 || !same ? 1 : 0)

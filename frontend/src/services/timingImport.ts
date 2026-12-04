/**
 * Import note/timing data from a Standard MIDI File, Audacity-style label text, or a plain list of seconds.
 *
 * Pure functions: no DOM, no storage, no network. Every entry point validates its input, enforces size and
 * count caps, and returns a result object instead of throwing, so the UI can show `error` as-is.
 */

/** One imported moment. MIDI notes also carry pitch, velocity and track so a run can be ordered. */
export interface TimingMark {
  /** Seconds from the start of the song. */
  time: number;
  /** Note or label length in seconds, when known. */
  duration?: number;
  /** MIDI note number 0-127 (MIDI only). */
  pitch?: number;
  /** MIDI velocity 1-127 (MIDI only). */
  velocity?: number;
  /** Zero-based MIDI track (chunk) index (MIDI only). */
  track?: number;
  /** Label text (labels only). */
  label?: string;
}

export type TimingFormat = 'midi' | 'labels' | 'seconds';

export interface MidiTrackInfo {
  index: number;
  name: string;
  noteCount: number;
}

export interface TimingImportSuccess {
  ok: true;
  format: TimingFormat;
  /** Sorted by time. */
  marks: TimingMark[];
  /** MIDI only: the tracks that contain notes. */
  tracks: MidiTrackInfo[];
  /** Non-fatal remarks for the user (for example ignored lines). */
  warnings: string[];
  /** Short human-readable description, for example "47 notes from 2 tracks". */
  summary: string;
}

export interface TimingImportFailure {
  ok: false;
  /** User-facing explanation. */
  error: string;
}

export type TimingImportResult = TimingImportSuccess | TimingImportFailure;

export const TIMING_IMPORT_LIMITS = {
  /** Largest accepted file or pasted text. */
  maxBytes: 2 * 1024 * 1024,
  /** Largest number of marks kept (MIDI notes, label lines or seconds values). */
  maxMarks: 20000,
  /** Largest number of events read from a MIDI file. */
  maxMidiEvents: 400000,
  /** Largest number of MIDI tracks read. */
  maxMidiTracks: 64,
  /** Largest number of text lines read. */
  maxLines: 100000,
  /** Latest accepted timestamp, seconds (6 hours). */
  maxSeconds: 6 * 3600,
  maxLabelLength: 60
} as const;

const fail = (error: string): TimingImportFailure => ({ ok: false, error });

const round3 = (value: number): number => Math.round(value * 1000) / 1000;

const sortMarks = (marks: TimingMark[]): TimingMark[] =>
  marks.sort((a, b) => a.time - b.time || (a.pitch ?? 0) - (b.pitch ?? 0));

/** Remove control characters and limit the length of untrusted label text. */
const cleanLabel = (value: string): string =>
  // eslint-disable-next-line no-control-regex
  value.replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, TIMING_IMPORT_LIMITS.maxLabelLength);

// ---------------------------------------------------------------------------
// Standard MIDI File
// ---------------------------------------------------------------------------

class MidiFormatError extends Error {}

interface RawNote {
  tick: number;
  endTick?: number;
  pitch: number;
  velocity: number;
  track: number;
}

interface TempoChange {
  tick: number;
  microsPerQuarter: number;
}

const readU16 = (bytes: Uint8Array, at: number): number => (bytes[at] << 8) | bytes[at + 1];
const readU32 = (bytes: Uint8Array, at: number): number =>
  bytes[at] * 0x1000000 + (bytes[at + 1] << 16) + (bytes[at + 2] << 8) + bytes[at + 3];
const tagAt = (bytes: Uint8Array, at: number): string =>
  String.fromCharCode(bytes[at], bytes[at + 1], bytes[at + 2], bytes[at + 3]);

/**
 * Parse a Standard MIDI File (format 0 or 1) into note marks.
 *
 * Handles running status, meta and sysex events, multiple tracks, and a tempo map (ticks are converted to
 * seconds piecewise across every tempo change, whichever track holds it). SMPTE time division is supported.
 * A note-on with velocity 0 ends a note. Notes left open at the end of a track are kept without a duration.
 */
export function parseMidi(input: Uint8Array): TimingImportResult {
  try {
    return parseMidiUnsafe(input);
  } catch (error) {
    if (error instanceof MidiFormatError) return fail(error.message);
    return fail('That MIDI file could not be read. It may be damaged.');
  }
}

function parseMidiUnsafe(bytes: Uint8Array): TimingImportResult {
  const limits = TIMING_IMPORT_LIMITS;
  if (bytes.length > limits.maxBytes) {
    throw new MidiFormatError(`That file is too large (${(bytes.length / 1048576).toFixed(1)} MB). The limit is ${limits.maxBytes / 1048576} MB.`);
  }
  if (bytes.length < 14 || tagAt(bytes, 0) !== 'MThd') {
    throw new MidiFormatError('That is not a standard MIDI file (it does not start with an MThd header).');
  }
  const headerLength = readU32(bytes, 4);
  if (headerLength < 6 || 8 + headerLength > bytes.length) throw new MidiFormatError('The MIDI header is damaged.');
  const format = readU16(bytes, 8);
  const declaredTracks = readU16(bytes, 10);
  const division = readU16(bytes, 12);
  if (format > 1) {
    throw new MidiFormatError(`MIDI format ${format} (independent sequences) is not supported. Export it as format 0 or 1.`);
  }
  if (declaredTracks === 0) throw new MidiFormatError('The MIDI file declares no tracks.');

  // Time division: ticks per quarter note, or SMPTE frames/second x ticks/frame (tempo-independent).
  let ticksPerQuarter = 0;
  let smpteTicksPerSecond = 0;
  if (division & 0x8000) {
    const fps = 256 - (division >> 8);
    const ticksPerFrame = division & 0xff;
    smpteTicksPerSecond = fps * ticksPerFrame;
    if (![24, 25, 29, 30].includes(fps) || ticksPerFrame === 0) throw new MidiFormatError('The MIDI time division is not valid.');
  } else {
    ticksPerQuarter = division;
    if (ticksPerQuarter === 0) throw new MidiFormatError('The MIDI time division is zero, so times cannot be computed.');
  }

  const notes: RawNote[] = [];
  const tempos: TempoChange[] = [];
  const trackNames = new Map<number, string>();
  let eventCount = 0;
  let trackIndex = 0;
  let offset = 8 + headerLength;

  while (offset + 8 <= bytes.length) {
    const tag = tagAt(bytes, offset);
    const length = readU32(bytes, offset + 4);
    const start = offset + 8;
    const end = start + length;
    if (end > bytes.length) throw new MidiFormatError('The MIDI file is truncated: a track runs past the end of the file.');
    offset = end;
    if (tag !== 'MTrk') continue; // unknown chunks are skipped, as the specification requires
    if (trackIndex >= limits.maxMidiTracks) throw new MidiFormatError(`The MIDI file has more than ${limits.maxMidiTracks} tracks.`);

    const index = trackIndex++;
    const open = new Map<number, RawNote[]>(); // (channel << 8 | key) -> notes waiting for their note-off
    let pos = start;
    let tick = 0;
    let runningStatus = 0;

    const readByte = (): number => {
      if (pos >= end) throw new MidiFormatError('The MIDI file is damaged: a track ends in the middle of an event.');
      return bytes[pos++];
    };
    const readVarLen = (): number => {
      let value = 0;
      for (let i = 0; i < 4; i++) {
        const byte = readByte();
        value = value * 128 + (byte & 0x7f);
        if (!(byte & 0x80)) return value;
      }
      throw new MidiFormatError('The MIDI file is damaged: an invalid variable-length value.');
    };
    const closeNote = (channel: number, key: number) => {
      const queue = open.get((channel << 8) | key);
      const note = queue?.shift();
      if (note) note.endTick = tick;
    };

    while (pos < end) {
      if (++eventCount > limits.maxMidiEvents) throw new MidiFormatError('The MIDI file has too many events to import.');
      tick += readVarLen();
      let status = readByte();
      if (status < 0x80) {
        if (runningStatus === 0) throw new MidiFormatError('The MIDI file is damaged: data without a status byte.');
        pos--; // running status: the byte just read is the first data byte
        status = runningStatus;
      } else if (status < 0xf0) {
        runningStatus = status;
      }

      if (status === 0xff) {
        const type = readByte();
        const metaLength = readVarLen();
        if (pos + metaLength > end) throw new MidiFormatError('The MIDI file is damaged: a meta event runs past its track.');
        if (type === 0x51 && metaLength === 3) {
          const micros = (bytes[pos] << 16) | (bytes[pos + 1] << 8) | bytes[pos + 2];
          if (micros > 0) tempos.push({ tick, microsPerQuarter: micros });
        } else if (type === 0x03 && !trackNames.has(index)) {
          trackNames.set(index, cleanLabel(String.fromCharCode(...bytes.subarray(pos, pos + Math.min(metaLength, 80)))));
        }
        pos += metaLength;
        if (type === 0x2f) break; // end of track
      } else if (status === 0xf0 || status === 0xf7) {
        const sysexLength = readVarLen();
        if (pos + sysexLength > end) throw new MidiFormatError('The MIDI file is damaged: a system-exclusive event runs past its track.');
        pos += sysexLength;
      } else if (status >= 0xf1) {
        throw new MidiFormatError('The MIDI file is damaged: an unexpected system message inside a track.');
      } else {
        const kind = status & 0xf0;
        const channel = status & 0x0f;
        const first = readByte();
        const second = kind === 0xc0 || kind === 0xd0 ? 0 : readByte();
        if (first > 0x7f || second > 0x7f) throw new MidiFormatError('The MIDI file is damaged: a data byte is out of range.');
        if (kind === 0x90 && second > 0) {
          if (notes.length >= limits.maxMarks) throw new MidiFormatError(`The MIDI file has more than ${limits.maxMarks} notes.`);
          const note: RawNote = { tick, pitch: first, velocity: second, track: index };
          notes.push(note);
          const key = (channel << 8) | first;
          const queue = open.get(key);
          if (queue) queue.push(note);
          else open.set(key, [note]);
        } else if (kind === 0x80 || kind === 0x90) {
          closeNote(channel, first);
        }
      }
    }
  }

  if (trackIndex === 0) throw new MidiFormatError('The MIDI file contains no tracks.');
  if (notes.length === 0) throw new MidiFormatError('The MIDI file contains no notes.');

  const toSeconds = buildTickConverter(tempos, ticksPerQuarter, smpteTicksPerSecond);
  const marks: TimingMark[] = [];
  const noteCounts = new Map<number, number>();
  for (const note of notes) {
    const time = toSeconds(note.tick);
    if (!Number.isFinite(time) || time > limits.maxSeconds) throw new MidiFormatError('The MIDI file has a note beyond 6 hours, so it is probably damaged.');
    const mark: TimingMark = { time: round3(time), pitch: note.pitch, velocity: note.velocity, track: note.track };
    if (note.endTick !== undefined && note.endTick > note.tick) {
      mark.duration = round3(toSeconds(note.endTick) - time);
    }
    marks.push(mark);
    noteCounts.set(note.track, (noteCounts.get(note.track) ?? 0) + 1);
  }
  sortMarks(marks);

  const tracks: MidiTrackInfo[] = [...noteCounts.entries()]
    .sort((a, b) => a[0] - b[0])
    .map(([index, noteCount]) => ({ index, name: trackNames.get(index) || `Track ${index + 1}`, noteCount }));
  const warnings: string[] = [];
  if (declaredTracks !== trackIndex) warnings.push(`The header declares ${declaredTracks} tracks but ${trackIndex} were found.`);
  return {
    ok: true,
    format: 'midi',
    marks,
    tracks,
    warnings,
    summary: `${marks.length} note${marks.length === 1 ? '' : 's'} from ${tracks.length} track${tracks.length === 1 ? '' : 's'}`
  };
}

/** Piecewise ticks -> seconds across the tempo map (default 120 BPM until the first tempo event). */
function buildTickConverter(
  tempos: TempoChange[],
  ticksPerQuarter: number,
  smpteTicksPerSecond: number
): (tick: number) => number {
  if (smpteTicksPerSecond > 0) return tick => tick / smpteTicksPerSecond;

  const sorted = [...tempos].sort((a, b) => a.tick - b.tick);
  // segment i holds from `tick` (seconds already elapsed at that tick) with its own tempo
  const segments: Array<{ tick: number; seconds: number; secondsPerTick: number }> = [
    { tick: 0, seconds: 0, secondsPerTick: 500000 / 1e6 / ticksPerQuarter }
  ];
  for (const tempo of sorted) {
    const last = segments[segments.length - 1];
    const seconds = last.seconds + (tempo.tick - last.tick) * last.secondsPerTick;
    const secondsPerTick = tempo.microsPerQuarter / 1e6 / ticksPerQuarter;
    if (tempo.tick === last.tick) {
      last.secondsPerTick = secondsPerTick; // a later tempo at the same tick wins
    } else {
      segments.push({ tick: tempo.tick, seconds, secondsPerTick });
    }
  }
  return tick => {
    let low = 0;
    let high = segments.length - 1;
    while (low < high) {
      const mid = (low + high + 1) >> 1;
      if (segments[mid].tick <= tick) low = mid;
      else high = mid - 1;
    }
    const segment = segments[low];
    return segment.seconds + (tick - segment.tick) * segment.secondsPerTick;
  };
}

// ---------------------------------------------------------------------------
// Text: Audacity labels and plain seconds
// ---------------------------------------------------------------------------

const NUMBER = /^[+-]?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?$/i;

const parseSeconds = (token: string): number | null => {
  const trimmed = token.trim();
  if (!NUMBER.test(trimmed)) return null;
  const value = Number(trimmed);
  return Number.isFinite(value) ? value : null;
};

function checkText(text: string): TimingImportFailure | null {
  if (text.length > TIMING_IMPORT_LIMITS.maxBytes) {
    return fail(`That text is too large. The limit is ${TIMING_IMPORT_LIMITS.maxBytes / 1048576} MB.`);
  }
  if (text.trim() === '') return fail('There is nothing to import: the text is empty.');
  return null;
}

/**
 * Parse text where each line is either an Audacity label (`start<TAB>end<TAB>label`) or one or more seconds
 * values separated by commas, semicolons or spaces. Mixed files are accepted; a line with a tab is a label.
 * Audacity's frequency-range lines (starting with a backslash) are ignored. `#` starts a comment line.
 */
export function parseTimingText(text: string): TimingImportResult {
  try {
    const tooBig = checkText(text);
    if (tooBig) return tooBig;
    const limits = TIMING_IMPORT_LIMITS;
    const lines = text.split(/\r\n|\n|\r/);
    if (lines.length > limits.maxLines) return fail(`That text has more than ${limits.maxLines} lines.`);

    const marks: TimingMark[] = [];
    const warnings: string[] = [];
    let labelLines = 0;
    let secondsLines = 0;
    let ignored = 0;

    const add = (mark: TimingMark, lineNumber: number): TimingImportFailure | null => {
      if (mark.time < 0) return fail(`Line ${lineNumber}: a time before 0 seconds cannot be used.`);
      if (mark.time > limits.maxSeconds) return fail(`Line ${lineNumber}: ${mark.time} seconds is more than 6 hours.`);
      if (marks.length >= limits.maxMarks) return fail(`That text has more than ${limits.maxMarks} entries.`);
      marks.push(mark);
      return null;
    };

    for (let i = 0; i < lines.length; i++) {
      const lineNumber = i + 1;
      const line = lines[i].replace(/^\uFEFF/, '').trim();
      if (line === '' || line.startsWith('#')) continue;
      if (line.startsWith('\\')) {
        ignored++;
        continue;
      }
      if (line.includes('\t')) {
        const fields = line.split('\t');
        const start = parseSeconds(fields[0]);
        if (start === null) return fail(`Line ${lineNumber}: "${cleanLabel(fields[0]).slice(0, 20)}" is not a time in seconds. Labels need "start<TAB>end<TAB>label".`);
        let duration: number | undefined;
        if (fields.length > 1 && fields[1].trim() !== '') {
          const endTime = parseSeconds(fields[1]);
          if (endTime === null) return fail(`Line ${lineNumber}: the end time "${cleanLabel(fields[1]).slice(0, 20)}" is not a number.`);
          if (endTime < start) return fail(`Line ${lineNumber}: the end time is before the start time.`);
          if (endTime > start) duration = round3(endTime - start);
        }
        const mark: TimingMark = { time: round3(start) };
        if (duration !== undefined) mark.duration = duration;
        const label = fields.length > 2 ? cleanLabel(fields.slice(2).join(' ')) : '';
        if (label) mark.label = label;
        const rejected = add(mark, lineNumber);
        if (rejected) return rejected;
        labelLines++;
      } else {
        for (const token of line.split(/[\s,;]+/).filter(t => t !== '')) {
          const value = parseSeconds(token);
          if (value === null) return fail(`Line ${lineNumber}: "${cleanLabel(token).slice(0, 20)}" is not a number of seconds.`);
          const rejected = add({ time: round3(value) }, lineNumber);
          if (rejected) return rejected;
        }
        secondsLines++;
      }
    }

    if (marks.length === 0) return fail('No times were found in that text.');
    if (ignored > 0) warnings.push(`Ignored ${ignored} frequency-range line${ignored === 1 ? '' : 's'}.`);
    sortMarks(marks);
    const format: TimingFormat = labelLines >= secondsLines && labelLines > 0 ? 'labels' : 'seconds';
    return {
      ok: true,
      format,
      marks,
      tracks: [],
      warnings,
      summary: `${marks.length} ${format === 'labels' ? 'label' : 'time'}${marks.length === 1 ? '' : 's'}`
    };
  } catch {
    return fail('That text could not be read.');
  }
}

/** Audacity label text. Same parser as {@link parseTimingText}; kept as a named entry point. */
export const parseLabelText = parseTimingText;

/** A plain list of seconds. Same parser as {@link parseTimingText}; kept as a named entry point. */
export const parseSecondsList = parseTimingText;

// ---------------------------------------------------------------------------
// Files
// ---------------------------------------------------------------------------

const looksLikeMidi = (bytes: Uint8Array): boolean => bytes.length >= 4 && tagAt(bytes, 0) === 'MThd';

/**
 * Parse a dropped or chosen file: a MIDI file (detected by its header, so a wrong extension still works)
 * or text. `fileName` only improves the error message.
 */
export function parseTimingFile(bytes: Uint8Array, fileName = ''): TimingImportResult {
  try {
    if (bytes.length === 0) return fail('That file is empty.');
    if (bytes.length > TIMING_IMPORT_LIMITS.maxBytes) {
      return fail(`That file is too large (${(bytes.length / 1048576).toFixed(1)} MB). The limit is ${TIMING_IMPORT_LIMITS.maxBytes / 1048576} MB.`);
    }
    if (looksLikeMidi(bytes)) return parseMidi(bytes);
    if (/\.(mid|midi|smf)$/i.test(fileName)) return fail('That file has a MIDI extension but is not a standard MIDI file.');
    if (bytes.subarray(0, 2048).includes(0)) return fail('That file is not text or MIDI. Use a .mid file, a label export (.txt), or a list of seconds.');
    return parseTimingText(new TextDecoder('utf-8').decode(bytes));
  } catch {
    return fail('That file could not be read.');
  }
}

// ---------------------------------------------------------------------------
// Saved data
// ---------------------------------------------------------------------------

const finiteIn = (value: unknown, min: number, max: number): number | undefined =>
  typeof value === 'number' && Number.isFinite(value) && value >= min && value <= max ? value : undefined;

/** Rebuild timing marks from untrusted saved or imported show data (known fields only, bounded). */
export function sanitizeTimingMarks(value: unknown): TimingMark[] {
  if (!Array.isArray(value)) return [];
  const marks: TimingMark[] = [];
  for (const item of value.slice(0, TIMING_IMPORT_LIMITS.maxMarks)) {
    if (!item || typeof item !== 'object') continue;
    const raw = item as Record<string, unknown>;
    const time = finiteIn(raw.time, 0, TIMING_IMPORT_LIMITS.maxSeconds);
    if (time === undefined) continue;
    const mark: TimingMark = { time: round3(time) };
    const duration = finiteIn(raw.duration, 0, TIMING_IMPORT_LIMITS.maxSeconds);
    if (duration !== undefined && duration > 0) mark.duration = round3(duration);
    const pitch = finiteIn(raw.pitch, 0, 127);
    if (pitch !== undefined) mark.pitch = Math.round(pitch);
    const velocity = finiteIn(raw.velocity, 0, 127);
    if (velocity !== undefined) mark.velocity = Math.round(velocity);
    const track = finiteIn(raw.track, 0, TIMING_IMPORT_LIMITS.maxMidiTracks);
    if (track !== undefined) mark.track = Math.round(track);
    if (typeof raw.label === 'string' && raw.label.trim()) mark.label = cleanLabel(raw.label);
    marks.push(mark);
  }
  return sortMarks(marks);
}

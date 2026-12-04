// Command-line parsing for score-onsets.mjs: boolean flags never take a value, value options must have one, numbers must
// be finite and in range, unknown options are an error. Throws UsageError; the script prints it and exits with code 2.

export class UsageError extends Error {}

export const SCORE_USAGE = 'usage: node score-onsets.mjs <analyzer-json> [--changes <json>] [--stream whole|regions] [--tolerance-ms 60] [--latency-ms 0] [--lag-ms 0] [--no-beats] [--shuffles 100] [--seed 1] [--rests <json>] [--json <out.json>]';

const FLAGS = new Set(['no-beats']);
const STRINGS = new Set(['changes', 'stream', 'rests', 'json']);
// name -> [default, test, requirement text]
const NUMBERS = {
  'tolerance-ms': [60, (v) => v > 0, 'a number above 0'],
  'latency-ms': [0, (v) => v >= 0, 'a number of 0 or more'],
  'lag-ms': [0, () => true, 'a number'],
  shuffles: [100, (v) => Number.isInteger(v) && v >= 1, 'a whole number of 1 or more'],
  seed: [1, (v) => Number.isInteger(v), 'a whole number'],
};

/** @returns {{file: string, noBeats: boolean, stream: string, changes: string|null, rests: string|null, json: string|null, toleranceMs: number, latencyMs: number, lagMs: number, shuffles: number, seed: number}} */
export function parseScoreArgs(argv) {
  const positional = [], values = {};
  let noBeats = false;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (!a.startsWith('--')) { positional.push(a); continue; }
    const name = a.slice(2);
    if (FLAGS.has(name)) { noBeats = true; continue; }
    if (!STRINGS.has(name) && !(name in NUMBERS)) throw new UsageError(`unknown option ${a}`);
    const v = argv[i + 1];
    if (v === undefined || v.startsWith('--')) throw new UsageError(`${a} needs a value`);
    values[name] = v;
    i++;
  }
  if (positional.length !== 1) throw new UsageError(positional.length === 0 ? 'missing <analyzer-json>' : `expected one <analyzer-json>, got ${positional.length}: ${positional.join(' ')}`);
  const num = (name) => {
    const [def, ok, what] = NUMBERS[name];
    if (!(name in values)) return def;
    const n = values[name].trim() === '' ? NaN : Number(values[name]);
    if (!Number.isFinite(n) || !ok(n)) throw new UsageError(`--${name} must be ${what}, got "${values[name]}"`);
    return n;
  };
  const stream = values.stream ?? 'whole';
  if (stream !== 'whole' && stream !== 'regions') throw new UsageError(`--stream must be whole or regions, got "${stream}"`);
  return {
    file: positional[0], noBeats, stream, changes: values.changes ?? null, rests: values.rests ?? null, json: values.json ?? null,
    toleranceMs: num('tolerance-ms'), latencyMs: num('latency-ms'), lagMs: num('lag-ms'), shuffles: num('shuffles'), seed: num('seed'),
  };
}

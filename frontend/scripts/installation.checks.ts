/**
 * Fixture checks for the installation settings and show-window logic (slice 3b-0).
 * The repo has no test framework, so this is a plain assertion script. Run it with:
 *
 *   yarn check:installation
 *
 * `check-installation.mjs` bundles this file with esbuild for plain Node (no DOM, no Vue) and runs it.
 * Nothing here touches Home Assistant, the network or any .env file; the only file read is
 * `installation.example.json`.
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import {
  PATTERNS,
  buildInstallation,
  describeShowWindow,
  forBuild,
  generateEndCondition,
  generateOffTrigger,
  generateStartTrigger,
  isPrivateAddress,
  isPrivateHost,
  mergeInstallation,
  validateInstallation,
  validatePlayerUrl,
  isIpv4Literal,
  type InstallationSettings,
} from '../src/services/installationSettings'
import { YamlGenerator } from '../src/services/yamlGenerator'
import {
  computeShowWindow,
  evaluateWriteGuard,
  isRunningState,
  loopWriteRefusal,
  readSun,
  resolveZone,
  wallToInstant,
  type GuardInput,
  type ShowWindow,
} from '../src/services/showWindow'

// --- tiny harness -------------------------------------------------------------------------------

let passed = 0
const failures: string[] = []
const test = (name: string, fn: () => void) => {
  try {
    fn()
    passed++
  } catch (error) {
    failures.push(`${name}\n    ${(error as Error).message.split('\n').slice(0, 4).join('\n    ')}`)
  }
}

// --- fixtures -----------------------------------------------------------------------------------

const exampleText = fs.readFileSync(path.join(process.cwd(), 'installation.example.json'), 'utf8')
const example = (): Record<string, any> => JSON.parse(exampleText)
const mutate = (fn: (o: Record<string, any>) => void): Record<string, any> => {
  const o = example()
  fn(o)
  return o
}

const ok = (raw: unknown): InstallationSettings => {
  const r = validateInstallation(raw)
  assert.ok(r.ok, r.ok ? '' : r.errors.join('; '))
  return r.settings
}
const errorsOf = (raw: unknown): string[] => {
  const r = validateInstallation(raw)
  assert.equal(r.ok, false, 'expected a validation failure')
  return r.ok ? [] : r.errors
}
const rejects = (label: string, raw: unknown, pathHint: string) => {
  test(`rejects ${label}`, () => {
    const errors = errorsOf(raw)
    assert.ok(errors.some(e => e.startsWith(pathHint)), `expected an error at ${pathHint}, got: ${errors.join('; ')}`)
  })
}

const houseSettings = ok(example())

// --- node-only import ---------------------------------------------------------------------------

test('settings modules run in plain Node with no browser globals', () => {
  assert.equal(typeof (globalThis as any).window, 'undefined')
  assert.equal(typeof (globalThis as any).document, 'undefined')
  assert.equal(typeof (globalThis as any).localStorage, 'undefined')
})

// --- settings: the example and positive cases ---------------------------------------------------

test('the example file validates with placeholder automation ids', () => {
  assert.deepEqual(houseSettings.showWindow.start, { mode: 'sunset', offsetMinutes: 0 })
  assert.equal(houseSettings.showWindow.end, '22:00:00')
  assert.equal(houseSettings.timeZone, 'ha')
  assert.equal(houseSettings.mqtt.playTopic, 'christmas/lights/play')
  assert.equal(houseSettings.playlistIndexEntity, 'input_number.christmas_playlist_index')
  assert.equal(houseSettings.playlistLoop.id, '')
  assert.equal(houseSettings.playlistLoop.alias, 'Christmas Playlist Loop')
  assert.equal(houseSettings.offAutomation, undefined) // empty id+alias means not configured
  assert.equal(houseSettings.gapSeconds, 5)
  assert.equal(houseSettings.scriptPrefix, 'light_show_')
  assert.equal(houseSettings.songDelete, 'off')
  assert.equal(houseSettings.playerBaseUrl, '')
})

test('absent keys take generic defaults', () => {
  const s = ok({
    showWindow: { start: { mode: 'clock', time: '17:00:00' }, end: '22:00:00' },
    mqtt: { playTopic: 'a/b' },
    playlistLoop: { alias: 'Loop' },
    playlistIndexEntity: 'input_number.idx',
  })
  assert.equal(s.gapSeconds, 5)
  assert.equal(s.showWindow.guardLeadMinutes, 15)
  assert.equal(s.timeZone, 'ha')
  assert.equal(s.scriptPrefix, 'light_show_')
  assert.equal(s.songDelete, 'off')
  assert.equal(s.playerBaseUrl, '')
  assert.equal(s.offAutomation, undefined)
  assert.equal(s.version, 1)
})

test('accepted values: ids, prefix, zone, topic, private player URLs', () => {
  assert.equal(ok(mutate(o => { o.scriptPrefix = 'xmas_' })).scriptPrefix, 'xmas_')
  assert.equal(ok(mutate(o => { o.playlistLoop.id = 'a-b_C9' })).playlistLoop.id, 'a-b_C9')
  assert.equal(ok(mutate(o => { o.playlistLoop.id = 'x'.repeat(80) })).playlistLoop.id.length, 80)
  assert.equal(ok(mutate(o => { o.timeZone = 'America/Denver' })).timeZone, 'America/Denver')
  assert.equal(ok(mutate(o => { o.mqtt.playTopic = 'x'.repeat(128) })).mqtt.playTopic.length, 128)
  assert.equal(ok(mutate(o => { o.gapSeconds = 0 })).gapSeconds, 0)
  assert.equal(ok(mutate(o => { o.gapSeconds = 60 })).gapSeconds, 60)
  assert.equal(ok(mutate(o => { o.showWindow.start = { mode: 'sunset', offsetMinutes: -180 } })).showWindow.start.mode, 'sunset')
  assert.equal(ok(mutate(o => { o.showWindow.start = { mode: 'sunset', offsetMinutes: 180 } })).showWindow.start.mode, 'sunset')
  assert.equal(ok(mutate(o => { o.playerBaseUrl = 'http://192.168.1.20:5003/' })).playerBaseUrl, 'http://192.168.1.20:5003')
  assert.equal(ok(mutate(o => { o.playerBaseUrl = 'http://localhost:5003' })).playerBaseUrl, 'http://localhost:5003')
  assert.equal(ok(mutate(o => { o.playerBaseUrl = 'https://player.local' })).playerBaseUrl, 'https://player.local')
})

test('an off automation with both id and alias empty means "not configured"', () => {
  assert.equal(ok(mutate(o => { o.offAutomation = { id: '', alias: '' } })).offAutomation, undefined)
  assert.equal(ok(mutate(o => { delete o.offAutomation })).offAutomation, undefined)
})

// --- settings: rejections -----------------------------------------------------------------------

rejects('an unknown top-level key', mutate(o => { o.foo = 1 }), 'foo')
rejects('an unknown nested key', mutate(o => { o.mqtt.extra = 'x' }), 'mqtt.extra')
rejects('a key named token', mutate(o => { o.token = 'x' }), 'token')
rejects('a nested key named password', mutate(o => { o.mqtt.password = 'x' }), 'mqtt.password')
rejects('a key named apiKey', mutate(o => { o.apiKey = 'x' }), 'apiKey')
rejects('a key named secret', mutate(o => { o.playlistLoop.secret = 'x' }), 'playlistLoop.secret')
rejects('version 2', mutate(o => { o.version = 2 }), 'version')
rejects('a missing showWindow', mutate(o => { delete o.showWindow }), 'showWindow')
rejects('a missing end', mutate(o => { delete o.showWindow.end }), 'showWindow.end')
rejects('a missing start', mutate(o => { delete o.showWindow.start }), 'showWindow.start')
rejects('a missing topic', mutate(o => { delete o.mqtt }), 'mqtt')
rejects('a missing helper', mutate(o => { delete o.playlistIndexEntity }), 'playlistIndexEntity')
rejects('a start mode that is neither', mutate(o => { o.showWindow.start = { mode: 'dawn' } }), 'showWindow.start.mode')
rejects('a clock start with an offset key', mutate(o => { o.showWindow.start = { mode: 'clock', time: '17:00:00', offsetMinutes: 1 } }), 'showWindow.start.offsetMinutes')
rejects('a sunset start with a time key', mutate(o => { o.showWindow.start = { mode: 'sunset', time: '17:00:00' } }), 'showWindow.start.time')
for (const bad of ['24:00:00', '7:00:00', '22:60:00', '22:00', '22:00:60', '22:00:00 ', '', 22]) {
  rejects(`end ${JSON.stringify(bad)}`, mutate(o => { o.showWindow.end = bad }), 'showWindow.end')
  rejects(`clock start ${JSON.stringify(bad)}`, mutate(o => { o.showWindow.start = { mode: 'clock', time: bad } }), 'showWindow.start.time')
}
rejects('offset 181', mutate(o => { o.showWindow.start = { mode: 'sunset', offsetMinutes: 181 } }), 'showWindow.start.offsetMinutes')
rejects('offset -181', mutate(o => { o.showWindow.start = { mode: 'sunset', offsetMinutes: -181 } }), 'showWindow.start.offsetMinutes')
rejects('a fractional offset', mutate(o => { o.showWindow.start = { mode: 'sunset', offsetMinutes: 1.5 } }), 'showWindow.start.offsetMinutes')
rejects('guardLeadMinutes 121', mutate(o => { o.showWindow.guardLeadMinutes = 121 }), 'showWindow.guardLeadMinutes')
rejects('guardLeadMinutes -1', mutate(o => { o.showWindow.guardLeadMinutes = -1 }), 'showWindow.guardLeadMinutes')
for (const topic of ['#', 'a/#', 'a/+/b', 'a b', '$SYS/x', '', 'a'.repeat(129), 'caf\u00e9', 'a;b']) {
  rejects(`topic ${JSON.stringify(topic.slice(0, 12))}`, mutate(o => { o.mqtt.playTopic = topic }), 'mqtt.playTopic')
}
for (const helper of ['light.x', 'input_number.', 'input_number.Upper', 'input_number.a b', 'sensor.input_number.x', '']) {
  rejects(`helper ${JSON.stringify(helper)}`, mutate(o => { o.playlistIndexEntity = helper }), 'playlistIndexEntity')
}
for (const gap of [61, -1, 5.5, '5']) {
  rejects(`gapSeconds ${JSON.stringify(gap)}`, mutate(o => { o.gapSeconds = gap }), 'gapSeconds')
}
rejects('an empty loop id and alias', mutate(o => { o.playlistLoop = { id: '', alias: '' } }), 'playlistLoop')
rejects('a missing loop section', mutate(o => { delete o.playlistLoop }), 'playlistLoop')
for (const id of ['a/b', 'a b', 'x'.repeat(81), 'a.b', 'a{b']) {
  rejects(`loop id ${JSON.stringify(id.slice(0, 10))}`, mutate(o => { o.playlistLoop.id = id }), 'playlistLoop.id')
  rejects(`off id ${JSON.stringify(id.slice(0, 10))}`, mutate(o => { o.offAutomation.id = id }), 'offAutomation.id')
}
rejects('an alias with a control character', mutate(o => { o.playlistLoop.alias = 'a\nb' }), 'playlistLoop.alias')
rejects('an alias of 65 characters', mutate(o => { o.playlistLoop.alias = 'a'.repeat(65) }), 'playlistLoop.alias')
rejects('an unknown time zone', mutate(o => { o.timeZone = 'Not/AZone' }), 'timeZone')
rejects('a time zone with a space', mutate(o => { o.timeZone = 'America/New York' }), 'timeZone')
for (const prefix of ['a_', 'ab_', 'Light_show_', '1light_', 'light_show', 'a'.repeat(24) + '_', 'tmp_', 'tmp_designer_', 'tmp_designer_x_', '']) {
  rejects(`scriptPrefix ${JSON.stringify(prefix)}`, mutate(o => { o.scriptPrefix = prefix }), 'scriptPrefix')
}
test('a 22-character body plus underscore is the longest prefix (24 characters)', () => {
  const longest = 'a' + 'b'.repeat(22) + '_'
  assert.equal(longest.length, 24)
  assert.equal(ok(mutate(o => { o.scriptPrefix = longest })).scriptPrefix, longest)
  assert.ok(errorsOf(mutate(o => { o.scriptPrefix = longest + '_' })).some(e => e.startsWith('scriptPrefix')))
})
rejects('songDelete "yes"', mutate(o => { o.songDelete = 'yes' }), 'songDelete')
for (const url of [
  'http://user:pw@192.168.1.5:5003', 'http://192.168.1.5:5003/?a=1', 'http://192.168.1.5:5003/#x', 'http://192.168.1.5:5003/api',
  'ftp://192.168.1.5', 'http://example.com', 'https://8.8.8.8', 'http://172.32.0.1', 'http://192.169.0.1', 'not a url', ' http://192.168.1.5',
  'http://192.168.1.5:5003?', 'http://192.168.1.5:5003/ ',
]) {
  rejects(`playerBaseUrl ${JSON.stringify(url.replace(/:\/\/[^@/]*@/, '://***@'))}`, mutate(o => { o.playerBaseUrl = url }), 'playerBaseUrl')
}
test('error text never repeats a rejected value', () => {
  const errors = errorsOf(mutate(o => { o.playerBaseUrl = 'http://user:hunter2@192.168.1.5'; o.mqtt.playTopic = 'sekrit topic' }))
  assert.ok(errors.every(e => !e.includes('hunter2') && !e.includes('sekrit')))
})

// --- settings: prototype keys and merge ---------------------------------------------------------

for (const key of ['__proto__', 'constructor', 'prototype']) {
  test(`rejects ${key} at the top level and at depth`, () => {
    const top = JSON.parse(`{"${key}":{"x":1}}`)
    const deep = example()
    deep.mqtt = JSON.parse(`{"playTopic":"a/b","${key}":{"x":1}}`)
    const deeper = example()
    deeper.showWindow.start = JSON.parse(`{"mode":"sunset","nested":{"${key}":1}}`)
    for (const raw of [top, deep, deeper]) {
      const result = buildInstallation(example(), raw)
      assert.equal(result.ok, false)
    }
    assert.equal(validateInstallation(deep).ok, false)
    assert.equal(({} as any).x, undefined)
  })
}

test('a prototype-pollution attempt in the local file fails and pollutes nothing', () => {
  const local = JSON.parse('{"__proto__":{"polluted":"yes"},"gapSeconds":7}')
  const result = buildInstallation(example(), local)
  assert.equal(result.ok, false)
  assert.equal(({} as any).polluted, undefined)
  const { merged } = mergeInstallation(example(), local)
  assert.equal(({} as any).polluted, undefined)
  assert.equal(Object.getPrototypeOf(merged), Object.prototype)
  assert.equal(Object.prototype.hasOwnProperty.call(merged, '__proto__'), false)
})

test('merge never copies an inherited property', () => {
  const inherited = Object.create({ gapSeconds: 42, showWindow: { end: '23:00:00' } })
  inherited.mqtt = { playTopic: 'own/topic' }
  const { merged, sources } = mergeInstallation(example(), inherited)
  assert.equal((merged as any).gapSeconds, 5)
  assert.equal((merged as any).showWindow.end, '22:00:00')
  assert.equal((merged as any).mqtt.playTopic, 'own/topic')
  assert.equal(sources.mqtt, 'local')
  assert.equal(sources.gapSeconds, 'example')
})

test('a local override wins per section and merges one level deep', () => {
  const result = buildInstallation(example(), {
    playlistLoop: { id: '1700000000000' },
    showWindow: { start: { mode: 'clock', time: '17:30:00' }, end: '23:00:00' },
    gapSeconds: 10,
    songDelete: 'scratch',
  })
  assert.ok(result.ok, result.ok ? '' : result.errors.join('; '))
  if (!result.ok) return
  const s = result.settings
  assert.deepEqual(s.playlistLoop, { id: '1700000000000', alias: '' }) // replaced whole: example alias is not kept
  assert.deepEqual(s.showWindow.start, { mode: 'clock', time: '17:30:00' }) // replaced whole, no leftover offset
  assert.equal(s.showWindow.end, '23:00:00')
  assert.equal(s.showWindow.guardLeadMinutes, 15) // kept from example
  assert.equal(s.gapSeconds, 10)
  assert.equal(s.songDelete, 'scratch')
  assert.equal(s.mqtt.playTopic, 'christmas/lights/play') // untouched section
  assert.equal(result.sources.gapSeconds, 'local')
  assert.equal(result.sources.showWindow, 'local')
  assert.equal(result.sources.mqtt, 'example')
})

test('playlistLoop and offAutomation in the local file replace the example object entirely', () => {
  const alias = buildInstallation(example(), { playlistLoop: { alias: 'Their Loop' } })
  assert.ok(alias.ok, alias.ok ? '' : alias.errors.join('; '))
  if (alias.ok) assert.deepEqual(alias.settings.playlistLoop, { id: '', alias: 'Their Loop' })
  const off = buildInstallation(example(), { offAutomation: { alias: 'Their Off' } })
  assert.ok(off.ok)
  if (off.ok) assert.deepEqual(off.settings.offAutomation, { id: '', alias: 'Their Off' })
  const cleared = buildInstallation(example(), { offAutomation: {} })
  assert.ok(cleared.ok)
  if (cleared.ok) assert.equal(cleared.settings.offAutomation, undefined) // an empty local object disables it
  const other = buildInstallation(example(), { mqtt: { playTopic: 'other/topic' } })
  assert.ok(other.ok)
  if (other.ok) assert.deepEqual(other.settings.playlistLoop, houseSettings.playlistLoop) // untouched when absent
  const { merged, sources } = mergeInstallation(example(), { playlistLoop: { alias: 'x' } })
  assert.deepEqual((merged as any).playlistLoop, { alias: 'x' })
  assert.equal(sources.playlistLoop, 'local')
})

test('an invalid local file fails with the file name, the key path and no value', () => {
  const result = buildInstallation(example(), { mqtt: { playTopic: '#' }, token: 'abc123' })
  assert.equal(result.ok, false)
  if (result.ok) return
  assert.ok(result.errors.some(e => e.startsWith('installation.local.json: token')))
  assert.ok(result.errors.every(e => !e.includes('abc123')))
  const second = buildInstallation(example(), { mqtt: { playTopic: '#' } })
  assert.equal(second.ok, false)
  if (!second.ok) assert.ok(second.errors.some(e => e.startsWith('mqtt.playTopic')))
})

test('non-object example or local are rejected', () => {
  assert.equal(buildInstallation([]).ok, false)
  assert.equal(buildInstallation(example(), 'x').ok, false)
  assert.equal(buildInstallation(example(), null).ok, false)
})

test('a build forces playerBaseUrl "" and songDelete "off"', () => {
  const dev = ok(mutate(o => { o.playerBaseUrl = 'http://192.168.1.20:5003'; o.songDelete = 'on' }))
  assert.equal(dev.songDelete, 'on')
  const built = forBuild(dev)
  assert.equal(built.playerBaseUrl, '')
  assert.equal(built.songDelete, 'off')
  assert.equal(built.mqtt.playTopic, dev.mqtt.playTopic)
})

// --- player URL and private host ----------------------------------------------------------------

test('validatePlayerUrl: one rule for the file value and PLAYER_URL', () => {
  const good = validatePlayerUrl('http://192.168.5.9:5003')
  assert.ok(good.ok && good.value === 'http://192.168.5.9:5003' && good.hostname === '192.168.5.9')
  assert.ok(validatePlayerUrl('http://10.0.0.1/').ok)
  assert.ok(validatePlayerUrl('http://172.16.0.1:1').ok)
  assert.ok(validatePlayerUrl('http://127.0.0.1:5003').ok)
  assert.ok(validatePlayerUrl('http://[::1]:5003').ok)
  for (const bad of [
    '', 'http://u:p@10.0.0.1', 'http://10.0.0.1/?x', 'http://10.0.0.1/#x', 'http://10.0.0.1/a', 'ftp://10.0.0.1',
    'https://example.org', 'http://0.0.0.0', 'http://169.254.1.1', 'javascript:alert(1)', 'http://10.0.0.1:99999',
  ]) assert.equal(validatePlayerUrl(bad).ok, false, bad)
  assert.equal(validatePlayerUrl(undefined).ok, false)
  assert.equal(validatePlayerUrl(5).ok, false)
})

test('isPrivateHost / isPrivateAddress', () => {
  for (const h of ['localhost', '127.0.0.1', '10.1.2.3', '192.168.0.25', '172.16.0.1', '172.31.255.255', 'x.local', '[::1]']) assert.ok(isPrivateHost(h), h)
  for (const h of ['example.com', '172.15.0.1', '172.32.0.1', '8.8.8.8', '192.169.0.1', '999.1.1.1', 'a.localhost', 'local']) assert.equal(isPrivateHost(h), false, h)
  for (const a of ['10.0.0.5', '::1', '::ffff:192.168.1.1']) assert.ok(isPrivateAddress(a), a)
  for (const a of ['8.8.8.8', '2001:4860:4860::8888', '::ffff:8.8.8.8']) assert.equal(isPrivateAddress(a), false, a)
})

test('patterns match the ADR classes', () => {
  assert.ok(PATTERNS.automationConfigId.test('1764384920885') && !PATTERNS.automationConfigId.test('a/b'))
  assert.ok(PATTERNS.scriptObjectId.test('light_show_x') && !PATTERNS.scriptObjectId.test('Light'))
  assert.ok(PATTERNS.songId.test('a'.repeat(64)) && !PATTERNS.songId.test('a'.repeat(65)))
  assert.ok(PATTERNS.time.test('00:00:00') && PATTERNS.time.test('23:59:59') && !PATTERNS.time.test('24:00:00'))
})

// --- generators ---------------------------------------------------------------------------------

test('generators take their values from the settings only', () => {
  assert.deepEqual(generateStartTrigger(houseSettings), { trigger: 'sun', event: 'sunset' })
  assert.deepEqual(generateStartTrigger(ok(mutate(o => { o.showWindow.start = { mode: 'sunset', offsetMinutes: -30 } }))),
    { trigger: 'sun', event: 'sunset', offset: '-00:30:00' })
  assert.deepEqual(generateStartTrigger(ok(mutate(o => { o.showWindow.start = { mode: 'sunset', offsetMinutes: 90 } }))),
    { trigger: 'sun', event: 'sunset', offset: '+01:30:00' })
  assert.deepEqual(generateStartTrigger(ok(mutate(o => { o.showWindow.start = { mode: 'clock', time: '17:15:00' } }))),
    { trigger: 'time', at: '17:15:00' })
  const later = ok(mutate(o => { o.showWindow.end = '23:00:00' }))
  assert.deepEqual(generateEndCondition(later), { condition: 'time', before: '23:00:00' })
  assert.deepEqual(generateOffTrigger(later), { trigger: 'time', at: '23:00:00' })
})

test('describeShowWindow', () => {
  assert.equal(describeShowWindow(houseSettings), 'sunset to 22:00:00')
  assert.equal(describeShowWindow(ok(mutate(o => { o.showWindow.start = { mode: 'sunset', offsetMinutes: -15 } }))), 'sunset -15 min to 22:00:00')
  assert.equal(describeShowWindow(ok(mutate(o => { o.showWindow.start = { mode: 'clock', time: '17:00:00' } }))), '17:00:00 to 22:00:00')
})

// --- window math --------------------------------------------------------------------------------

const DEN = 'America/Denver'
// Dec 2026: Denver is MST (UTC-7). Sunset tonight about 16:40 local = 23:40Z.
const SUNSET_DEC = '2026-12-02T23:40:00+00:00'
const at = (utc: string) => Date.parse(utc)

const house = (now: string, extra: Partial<{ zone: string | null; sun: string | null }> = {}, settings = houseSettings): ShowWindow =>
  computeShowWindow(settings, {
    now: at(now),
    zone: extra.zone === undefined ? DEN : extra.zone,
    sunNextSetting: extra.sun === undefined ? SUNSET_DEC : extra.sun,
  })

test('example window: sunset +0 to 22:00 (Dec, America/Denver)', () => {
  const w = house('2026-12-03T03:00:00Z') // 20:00 local
  assert.equal(w.status, 'inside')
  assert.equal(w.startKnown, true)
  assert.equal(w.startApproximate, true)
  assert.equal(w.startMs, at('2026-12-02T23:40:00Z'))
  assert.equal(w.endMs, at('2026-12-03T05:00:00Z'))
  assert.equal(w.windowSeconds, 5 * 3600 + 20 * 60)
  assert.equal(w.budgetSeconds, 5 * 3600 + 20 * 60)
  assert.equal(w.crossesMidnight, false)
  assert.equal(w.noShowTonight, false)
  assert.equal(w.guardActive, true)
})

test('status before / inside / after and the guard lead (15 minutes)', () => {
  assert.equal(house('2026-12-02T21:00:00Z').status, 'before') // 14:00 local
  assert.equal(house('2026-12-02T21:00:00Z').guardActive, false)
  assert.equal(house('2026-12-02T23:24:00Z').guardActive, false) // 16:24, 16 min before 16:40
  assert.equal(house('2026-12-02T23:25:00Z').guardActive, true) // 16:25 = start - 15
  assert.equal(house('2026-12-02T23:25:00Z').status, 'before')
  assert.equal(house('2026-12-02T23:40:00Z').status, 'inside')
  assert.equal(house('2026-12-03T04:59:59Z').status, 'inside')
  assert.equal(house('2026-12-03T05:00:00Z').status, 'after')
  assert.equal(house('2026-12-03T05:00:00Z').guardActive, true) // the end instant is still guarded
  assert.equal(house('2026-12-03T05:00:01Z').guardActive, false)
  assert.equal(house('2026-12-03T06:00:00Z').guardActive, false) // 23:00 local
})

test('a negative and a positive sunset offset', () => {
  const minus = ok(mutate(o => { o.showWindow.start = { mode: 'sunset', offsetMinutes: -30 } }))
  const plus = ok(mutate(o => { o.showWindow.start = { mode: 'sunset', offsetMinutes: 30 } }))
  assert.equal(house('2026-12-03T03:00:00Z', {}, minus).startMs, at('2026-12-02T23:10:00Z'))
  assert.equal(house('2026-12-03T03:00:00Z', {}, minus).windowSeconds, 5 * 3600 + 50 * 60)
  assert.equal(house('2026-12-03T03:00:00Z', {}, plus).startMs, at('2026-12-03T00:10:00Z'))
  assert.equal(house('2026-12-03T03:00:00Z', {}, plus).windowSeconds, 4 * 3600 + 50 * 60)
})

test('a clock start ignores the sun entity', () => {
  const clock = ok(mutate(o => { o.showWindow.start = { mode: 'clock', time: '17:00:00' } }))
  const w = house('2026-12-03T03:00:00Z', { sun: null }, clock)
  assert.equal(w.startKnown, true)
  assert.equal(w.startApproximate, false)
  assert.equal(w.windowSeconds, 5 * 3600)
  assert.equal(w.status, 'inside')
})

test('a window crossing midnight (clock 17:00 to 01:00): +24 h length, wrap logic', () => {
  const night = ok(mutate(o => { o.showWindow.start = { mode: 'clock', time: '17:00:00' }; o.showWindow.end = '01:00:00' }))
  const evening = house('2026-12-03T06:00:00Z', {}, night) // 23:00 local
  assert.equal(evening.crossesMidnight, true)
  assert.equal(evening.status, 'inside')
  assert.equal(evening.windowSeconds, 8 * 3600)
  assert.equal(evening.budgetSeconds, 8 * 3600)
  assert.equal(evening.noShowTonight, false)
  const after_midnight = house('2026-12-03T07:30:00Z', {}, night) // 00:30 local, belongs to yesterday's window
  assert.equal(after_midnight.status, 'inside')
  assert.equal(after_midnight.guardActive, true)
  assert.equal(after_midnight.endMs, at('2026-12-03T08:00:00Z'))
  assert.equal(house('2026-12-03T10:00:00Z', {}, night).status, 'before') // 03:00 local
  assert.equal(house('2026-12-03T10:00:00Z', {}, night).guardActive, false)
  assert.equal(house('2026-12-03T23:50:00Z', {}, night).guardActive, true) // 16:50 local, inside the lead
  assert.equal(house('2026-12-03T23:30:00Z', {}, night).guardActive, false) // 16:30 local, before the lead
  assert.ok(loopWriteRefusal(night, evening, readSun([])) !== null)
})

const expectNoShow = (w: ShowWindow, why: string) => {
  assert.equal(w.noShowTonight, true)
  assert.equal(w.status, 'none')
  assert.notEqual(w.status, 'inside')
  assert.equal(w.crossesMidnight, false)
  assert.equal(w.windowSeconds, 0)
  assert.equal(w.budgetSeconds, 0)
  assert.equal(w.guardActive, false)
  assert.equal(w.unknownStartBeforeEnd, false)
  assert.ok(w.notes.some(n => n.includes('no show tonight')), `notes: ${w.notes.join('; ')}`)
  assert.ok(w.notes.some(n => n.includes(why)), `expected "${why}" in: ${w.notes.join('; ')}`)
}

test('sunset start at or after the end (22:30 vs 22:00): no show tonight, not an overnight window', () => {
  for (const now of ['2026-12-03T03:00:00Z', '2026-12-03T05:20:00Z', '2026-12-03T06:00:00Z']) { // 20:00, 22:20, 23:00 local
    const w = house(now, { sun: '2026-12-03T05:30:00Z' }) // sunset 22:30 local
    expectNoShow(w, 'at or after the end')
    assert.equal(loopWriteRefusal(houseSettings, w, readSun([{ entity_id: 'sun.sun', state: 'below_horizon', attributes: { next_setting: '2026-12-03T05:30:00Z' } }])), null)
  }
  // exactly equal to the end is also no show
  expectNoShow(house('2026-12-03T03:00:00Z', { sun: '2026-12-03T05:00:00Z' }), 'at or after the end')
  // a sunset an early-morning end cannot rescue: a sunset start is never an overnight show
  const earlyEnd = ok(mutate(o => { o.showWindow.end = '01:00:00' }))
  expectNoShow(house('2026-12-03T03:00:00Z', {}, earlyEnd), 'at or after the end')
})

test('sunset offset that leaves the day: no show tonight, never a shifted end', () => {
  const plus60 = ok(mutate(o => { o.showWindow.start = { mode: 'sunset', offsetMinutes: 60 } }))
  // sunset 23:30 local + 60 min = 00:30 tomorrow: not a start on today's date
  const late = house('2026-12-03T03:00:00Z', { sun: '2026-12-03T06:30:00Z' }, plus60)
  expectNoShow(late, 'outside today')
  // with an end of 23:59:59 the unwrapped start (00:30) would otherwise look like an early start
  const lateEnd = ok(mutate(o => { o.showWindow.start = { mode: 'sunset', offsetMinutes: 60 }; o.showWindow.end = '23:59:59' }))
  expectNoShow(house('2026-12-03T03:00:00Z', { sun: '2026-12-03T06:30:00Z' }, lateEnd), 'outside today')
  // negative offset before 00:00: sunset 00:30 - 60 min = 23:30 yesterday
  const minus60 = ok(mutate(o => { o.showWindow.start = { mode: 'sunset', offsetMinutes: -60 } }))
  expectNoShow(house('2026-12-03T03:00:00Z', { sun: '2026-12-03T07:30:00Z' }, minus60), 'outside today') // sunset 00:30 local
  // an offset that stays inside the day is a normal window
  const ok60 = house('2026-12-03T03:00:00Z', { sun: '2026-12-02T23:40:00Z' }, plus60) // sunset 16:40 + 60 = 17:40
  assert.equal(ok60.noShowTonight, false)
  assert.equal(ok60.status, 'inside')
  assert.equal(ok60.startMs, at('2026-12-03T00:40:00Z'))
})

test('clock start after the end is an overnight show: 18:00 to 02:00', () => {
  const overnight = ok(mutate(o => { o.showWindow.start = { mode: 'clock', time: '18:00:00' }; o.showWindow.end = '02:00:00' }))
  const w = (now: string) => house(now, {}, overnight)
  const mid = w('2026-12-03T05:00:00Z') // 22:00 local
  assert.equal(mid.crossesMidnight, true)
  assert.equal(mid.noShowTonight, false)
  assert.equal(mid.status, 'inside')
  assert.equal(mid.windowSeconds, 8 * 3600)
  assert.equal(mid.budgetSeconds, 8 * 3600)
  assert.equal(mid.startMs, at('2026-12-03T01:00:00Z'))
  assert.equal(mid.endMs, at('2026-12-03T09:00:00Z'))
  assert.equal(w('2026-12-03T08:00:00Z').status, 'inside') // 01:00 local, yesterday's window
  assert.equal(w('2026-12-03T08:00:00Z').guardActive, true)
  assert.equal(w('2026-12-03T09:30:00Z').status, 'before') // 02:30 local, tonight's has not started
  assert.equal(w('2026-12-03T09:30:00Z').guardActive, false)
  assert.equal(w('2026-12-03T00:50:00Z').guardActive, true) // 17:50 local, inside the 15 min lead
  assert.ok(loopWriteRefusal(overnight, mid, readSun([])) !== null)
})

test('clock window starting just after midnight is guarded by the lead at 23:55', () => {
  const small = ok(mutate(o => { o.showWindow.start = { mode: 'clock', time: '00:05:00' }; o.showWindow.end = '03:00:00' }))
  const at2355 = house('2026-12-03T06:55:00Z', {}, small) // 23:55 Dec 2 local
  assert.equal(at2355.guardActive, true) // 00:05 minus 15 min is 23:50
  assert.equal(house('2026-12-03T06:49:00Z', {}, small).guardActive, false) // 23:49
  assert.equal(house('2026-12-03T06:50:00Z', {}, small).guardActive, true) // 23:50
  assert.equal(at2355.crossesMidnight, false)
  assert.equal(house('2026-12-03T08:00:00Z', {}, small).status, 'inside') // 01:00 local
  assert.equal(house('2026-12-03T08:00:00Z', {}, small).windowSeconds, (3 * 3600) - 5 * 60)
  assert.equal(house('2026-12-03T12:00:00Z', {}, small).guardActive, false) // 05:00 local
  // and the guard decision follows
  assert.equal(evaluateWriteGuard({ kind: 'write', window: at2355, haReachable: true, loop: { resolved: true, running: false }, runningScripts: [] }).outcome, 'ack-required')
})

test('equal clock start and end is refused by the settings validator, and is no show in the math', () => {
  const errors = errorsOf(mutate(o => { o.showWindow.start = { mode: 'clock', time: '22:00:00' }; o.showWindow.end = '22:00:00' }))
  assert.ok(errors.some(e => e.startsWith('showWindow.end') && e.includes('ambiguous')))
  // a start later than the end is accepted (overnight); a start earlier is a same-day show
  assert.ok(validateInstallation(mutate(o => { o.showWindow.start = { mode: 'clock', time: '22:00:01' } })).ok)
  assert.ok(validateInstallation(mutate(o => { o.showWindow.start = { mode: 'clock', time: '21:59:59' } })).ok)
  const hand = { ...houseSettings, showWindow: { ...houseSettings.showWindow, start: { mode: 'clock', time: '22:00:00' } as const } }
  expectNoShow(computeShowWindow(hand, { now: at('2026-12-03T03:00:00Z'), zone: DEN }), 'start equals end')
})
test('start within 30 minutes of the end is flagged', () => {
  const w = house('2026-12-03T04:00:00Z', { sun: '2026-12-03T04:40:00Z' }) // sunset 21:40 local
  assert.equal(w.startNearEnd, true)
  assert.equal(w.noShowTonight, false)
  assert.equal(w.budgetSeconds, 20 * 60)
  assert.equal(house('2026-12-03T03:00:00Z').startNearEnd, false)
})

test('no sun entity: start unknown, the end is still today, before-end flag', () => {
  const evening = house('2026-12-03T03:00:00Z', { sun: null }) // 20:00 local
  assert.equal(evening.status, 'unknown')
  assert.equal(evening.startKnown, false)
  assert.equal(evening.guardActive, null)
  assert.equal(evening.unknownStartBeforeEnd, true)
  assert.equal(evening.endMs, at('2026-12-03T05:00:00Z'))
  assert.ok(evening.notes.some(n => n.includes('no sun entity')))
  assert.equal(house('2026-12-03T06:00:00Z', { sun: null }).unknownStartBeforeEnd, false) // 23:00 local
  assert.ok(loopWriteRefusal(houseSettings, evening, readSun([])) !== null)
  assert.equal(loopWriteRefusal(houseSettings, house('2026-12-03T03:00:00Z'), readSun([{ entity_id: 'sun.sun', state: 'below_horizon', attributes: { next_setting: SUNSET_DEC } }])), null)
})

test('zone unknown: the window is unknown', () => {
  const w = house('2026-12-03T03:00:00Z', { zone: null })
  assert.equal(w.status, 'unknown')
  assert.equal(w.endMs, undefined)
  assert.equal(w.startKnown, false)
})

test('the window is computed in the resolved zone, not the machine zone', () => {
  const now = '2026-12-03T03:00:00Z' // 20:00 Denver, 22:00 New York
  assert.equal(house(now, { zone: DEN, sun: '2026-12-02T23:40:00Z' }).status, 'inside')
  const ny = computeShowWindow(houseSettings, { now: at(now), zone: 'America/New_York', sunNextSetting: '2026-12-02T21:40:00Z' }) // sunset 16:40 NY
  assert.equal(ny.status, 'after')
  assert.equal(ny.endMs, at('2026-12-03T03:00:00Z'))
})

test('DST: the two US change days in the HA zone', () => {
  const clock = (start: string, end: string) => ok(mutate(o => { o.showWindow.start = { mode: 'clock', time: start }; o.showWindow.end = end }))
  // Spring forward, Sunday 2026-03-08: MST until 02:00, MDT after (UTC-6 in the evening).
  const evening = clock('17:00:00', '22:00:00')
  const spring = computeShowWindow(evening, { now: at('2026-03-09T02:00:00Z'), zone: DEN }) // 20:00 MDT
  assert.equal(spring.status, 'inside')
  assert.equal(spring.startMs, at('2026-03-08T23:00:00Z'))
  assert.equal(spring.endMs, at('2026-03-09T04:00:00Z'))
  assert.equal(spring.windowSeconds, 5 * 3600)
  // The same evening window on the day before is one hour of UTC later.
  assert.equal(computeShowWindow(evening, { now: at('2026-03-08T03:00:00Z'), zone: DEN }).endMs, at('2026-03-08T05:00:00Z'))
  // A window that spans the change itself is an hour shorter in real time.
  const early = clock('00:30:00', '06:00:00')
  assert.equal(computeShowWindow(early, { now: at('2026-03-08T11:00:00Z'), zone: DEN }).windowSeconds, 4.5 * 3600) // 05:00 MDT
  // Fall back, Sunday 2026-11-01: MDT until 02:00, MST after.
  const fall = computeShowWindow(evening, { now: at('2026-11-02T03:00:00Z'), zone: DEN }) // 20:00 MST
  assert.equal(fall.status, 'inside')
  assert.equal(fall.startMs, at('2026-11-02T00:00:00Z')) // 17:00 MST
  assert.equal(fall.endMs, at('2026-11-02T05:00:00Z'))
  assert.equal(fall.windowSeconds, 5 * 3600)
  assert.equal(computeShowWindow(early, { now: at('2026-11-01T12:00:00Z'), zone: DEN }).windowSeconds, 6.5 * 3600) // 05:00 MST
  // A sunset start on a change day still resolves in the zone.
  const sun = computeShowWindow(houseSettings, { now: at('2026-03-09T02:00:00Z'), zone: DEN, sunNextSetting: '2026-03-08T01:40:00Z' })
  assert.equal(sun.status, 'inside')
})

test('wallToInstant round-trips on ordinary evening times', () => {
  assert.equal(wallToInstant({ y: 2026, m: 7, d: 4, sod: 22 * 3600 }, DEN), at('2026-07-05T04:00:00Z')) // MDT
  assert.equal(wallToInstant({ y: 2026, m: 12, d: 25, sod: 22 * 3600 }, DEN), at('2026-12-26T05:00:00Z')) // MST
  assert.equal(wallToInstant({ y: 2026, m: 12, d: 25, sod: 22 * 3600 }, 'UTC'), at('2026-12-25T22:00:00Z'))
})

// --- zone resolution ----------------------------------------------------------------------------

test('resolveZone: "ha" versus an explicit zone, carrying both names', () => {
  assert.deepEqual(resolveZone(houseSettings, DEN), { zone: DEN, source: 'ha', configuredZone: 'ha', haZone: DEN, timeDrift: 'none' })
  assert.deepEqual(resolveZone(houseSettings, undefined), { zone: null, source: 'ha', configuredZone: 'ha', haZone: null, timeDrift: 'unknown' })
  assert.deepEqual(resolveZone(houseSettings, 'Not/AZone'), { zone: null, source: 'ha', configuredZone: 'ha', haZone: null, timeDrift: 'unknown' })
  const explicit = ok(mutate(o => { o.timeZone = 'America/Denver' }))
  assert.deepEqual(resolveZone(explicit, DEN), { zone: DEN, source: 'explicit', configuredZone: DEN, haZone: DEN, timeDrift: 'none' })
  assert.equal(resolveZone(explicit, 'america/denver').timeDrift, 'none')
  assert.deepEqual(resolveZone(explicit, 'America/Chicago'), { zone: DEN, source: 'explicit', configuredZone: DEN, haZone: 'America/Chicago', timeDrift: 'mismatch' })
  assert.equal(resolveZone(explicit, null).timeDrift, 'unknown')
  assert.equal(resolveZone(explicit, null).haZone, null)
  assert.equal(resolveZone(explicit, null).zone, DEN) // still usable for display
  // an alias of the same zone is a mismatch, and fails closed
  const alias = ok(mutate(o => { o.timeZone = 'US/Mountain' }))
  assert.equal(resolveZone(alias, DEN).timeDrift, 'mismatch')
  const aliasHa = resolveZone(ok(mutate(o => { o.timeZone = DEN })), 'US/Mountain')
  assert.equal(aliasHa.timeDrift, 'mismatch')
})
// --- running state and sun readers --------------------------------------------------------------

test('isRunningState: scripts are on or current > 0; an enabled automation is running only with an instance', () => {
  assert.equal(isRunningState({ entity_id: 'script.a', state: 'on' }), true)
  assert.equal(isRunningState({ entity_id: 'script.a', state: 'on', attributes: { current: 0 } }), true)
  assert.equal(isRunningState({ entity_id: 'script.a', state: 'off', attributes: { current: 2 } }), true)
  assert.equal(isRunningState({ entity_id: 'script.a', state: 'off', attributes: { current: 0 } }), false)
  assert.equal(isRunningState({ entity_id: 'script.a', state: 'off' }), false)
  assert.equal(isRunningState({ entity_id: 'automation.l', state: 'on', attributes: { current: 0 } }), false) // enabled, idle
  assert.equal(isRunningState({ entity_id: 'automation.l', state: 'on' }), false)
  assert.equal(isRunningState({ entity_id: 'automation.l', state: 'on', attributes: { current: 1 } }), true)
  assert.equal(isRunningState({ entity_id: 'automation.l', state: 'off', attributes: { current: 1 } }), true)
  assert.equal(isRunningState({ entity_id: 'automation.l', state: 'off', attributes: { current: 0 } }), false)
  assert.equal(isRunningState({ entity_id: 'light.x', state: 'on' }), false) // not a runner
  assert.equal(isRunningState(undefined), false)
})
test('readSun', () => {
  assert.deepEqual(readSun(undefined), { present: false, usable: false, nextSetting: null })
  assert.deepEqual(readSun([{ entity_id: 'light.x', state: 'on' }]), { present: false, usable: false, nextSetting: null })
  assert.deepEqual(readSun([{ entity_id: 'sun.sun', state: 'above_horizon', attributes: { next_setting: SUNSET_DEC } }]),
    { present: true, usable: true, nextSetting: SUNSET_DEC })
  assert.equal(readSun([{ entity_id: 'sun.sun', state: 'unavailable', attributes: { next_setting: SUNSET_DEC } }]).usable, false)
  assert.equal(readSun([{ entity_id: 'sun.sun', state: 'unknown' }]).present, true)
  assert.equal(readSun([{ entity_id: 'sun.sun', state: 'above_horizon' }]).usable, false)
  assert.equal(readSun([{ entity_id: 'sun.sun', state: 'above_horizon', attributes: { next_setting: 'garbage' } }]).usable, false)
})

// --- write guard (ADR-007 G7 / D4 / N1 / N3 / R4) -----------------------------------------------

const OUTSIDE = house('2026-12-02T21:00:00Z') // 14:00 local, before the lead
const INSIDE = house('2026-12-03T03:00:00Z') // 20:00 local
const AFTER = house('2026-12-03T06:00:00Z') // 23:00 local
const UNKNOWN_BEFORE_END = house('2026-12-03T03:00:00Z', { sun: null })
const UNKNOWN_AFTER_END = house('2026-12-03T06:00:00Z', { sun: null })
const NO_ZONE = house('2026-12-03T03:00:00Z', { zone: null })

const guard = (over: Partial<GuardInput> & Pick<GuardInput, 'window'>) =>
  evaluateWriteGuard({
    kind: 'write', haReachable: true, loop: { resolved: true, running: false }, runningScripts: [], ...over,
  })
const codes = (r: { reasons: { code: string }[] }) => r.reasons.map(x => x.code)

test('guard: outside the window a write is allowed', () => {
  for (const w of [OUTSIDE, AFTER]) {
    assert.deepEqual(guard({ window: w }), { outcome: 'allow', reasons: [] })
  }
})

test('guard: inside the window a write needs the acknowledgement', () => {
  const r = guard({ window: INSIDE })
  assert.equal(r.outcome, 'ack-required')
  assert.deepEqual(codes(r), ['window-ack-required'])
  const acked = guard({ window: INSIDE, windowAck: true })
  assert.equal(acked.outcome, 'allow')
  assert.deepEqual(codes(acked), ['window-active-acknowledged'])
  assert.equal(guard({ window: house('2026-12-02T23:25:00Z') }).outcome, 'ack-required') // inside the lead
})

test('guard: a running loop or show script is a hard block, the acknowledgement cannot override it', () => {
  for (const window of [OUTSIDE, INSIDE]) {
    const loop = guard({ window, loop: { resolved: true, running: true }, windowAck: true })
    assert.equal(loop.outcome, 'blocked')
    assert.deepEqual(codes(loop), ['loop-running'])
    const script = guard({ window, runningScripts: ['script.light_show_x'], windowAck: true })
    assert.equal(script.outcome, 'blocked')
    assert.deepEqual(codes(script), ['script-running'])
  }
})

test('guard: fail closed on an unreachable HA or an unresolved loop', () => {
  assert.deepEqual(codes(guard({ window: OUTSIDE, haReachable: false })), ['ha-unreachable'])
  assert.deepEqual(codes(guard({ window: OUTSIDE, loop: { resolved: false, running: false } })), ['loop-unresolved'])
  assert.equal(guard({ window: OUTSIDE, haReachable: false, windowAck: true }).outcome, 'blocked')
})

test('guard: an unknown start (no sun entity) needs the box while before the end, then proceeds', () => {
  assert.equal(guard({ window: UNKNOWN_BEFORE_END }).outcome, 'ack-required')
  assert.equal(guard({ window: UNKNOWN_BEFORE_END, windowAck: true }).outcome, 'allow')
  assert.equal(guard({ window: UNKNOWN_AFTER_END }).outcome, 'allow')
  // the running hard blocks do not depend on the sun
  assert.equal(guard({ window: UNKNOWN_AFTER_END, loop: { resolved: true, running: true } }).outcome, 'blocked')
})

test('guard: an unknown zone blocks writes', () => {
  const r = guard({ window: NO_ZONE })
  assert.equal(r.outcome, 'blocked')
  assert.deepEqual(codes(r), ['zone-unknown'])
})

test('guard: delete and manual restore are hard-blocked in the window (no box), allowed outside', () => {
  for (const kind of ['delete', 'restore'] as const) {
    assert.deepEqual(codes(guard({ kind, window: INSIDE, windowAck: true })), ['window-hard'])
    assert.equal(guard({ kind, window: UNKNOWN_BEFORE_END, windowAck: true }).outcome, 'blocked')
    assert.equal(guard({ kind, window: OUTSIDE }).outcome, 'allow')
    assert.equal(guard({ kind, window: AFTER }).outcome, 'allow')
    assert.equal(guard({ kind, window: OUTSIDE, loop: { resolved: true, running: true } }).outcome, 'blocked')
  }
})

test('guard: fan-out jobs are refused in the window and no box overrides it', () => {
  assert.deepEqual(codes(guard({ kind: 'fanout', window: INSIDE, windowAck: true })), ['window-fanout'])
  assert.equal(guard({ kind: 'fanout', window: OUTSIDE }).outcome, 'allow')
})

const zoneFor = (zoneSetting: string, ha: string | null) =>
  resolveZone(ok(mutate(o => { o.timeZone = zoneSetting })), ha)

test('guard: a time write also needs a verified, matching time zone, and the message names both zones', () => {
  const same = zoneFor('ha', DEN)
  assert.equal(guard({ kind: 'timeWrite', window: OUTSIDE, zone: same }).outcome, 'allow')
  const mismatch = guard({ kind: 'timeWrite', window: OUTSIDE, zone: zoneFor('America/New_York', DEN) })
  assert.deepEqual(codes(mismatch), ['time-zone-mismatch'])
  assert.ok(mismatch.reasons[0].message.includes('America/New_York') && mismatch.reasons[0].message.includes('America/Denver'))
  const aliasCase = guard({ kind: 'timeWrite', window: OUTSIDE, zone: zoneFor('US/Mountain', DEN) })
  assert.deepEqual(codes(aliasCase), ['time-zone-mismatch'])
  assert.ok(aliasCase.reasons[0].message.includes('US/Mountain') && aliasCase.reasons[0].message.includes('America/Denver'))
  assert.deepEqual(codes(guard({ kind: 'timeWrite', window: OUTSIDE, zone: zoneFor('America/Denver', null) })), ['time-zone-unverified'])
  assert.deepEqual(codes(guard({ kind: 'timeWrite', window: OUTSIDE, zone: zoneFor('ha', null) })), ['time-zone-unverified'])
  assert.deepEqual(codes(guard({ kind: 'timeWrite', window: OUTSIDE })), ['time-zone-unverified']) // no zone given
  // a script write is not affected by the time zone
  const bad = zoneFor('America/New_York', DEN)
  assert.equal(guard({ kind: 'write', window: OUTSIDE, zone: bad }).outcome, 'allow')
  assert.equal(guard({ kind: 'delete', window: OUTSIDE, zone: bad }).outcome, 'allow')
  // blocks are reported together
  assert.deepEqual(codes(guard({ kind: 'timeWrite', window: OUTSIDE, zone: bad, loop: { resolved: true, running: true } })).sort(),
    ['loop-running', 'time-zone-mismatch'])
})

test('guard: an explicit zone that differs from HA blocks time writes end to end', () => {
  const explicit = ok(mutate(o => { o.timeZone = 'America/New_York' }))
  const z = resolveZone(explicit, DEN)
  assert.equal(z.timeDrift, 'mismatch')
  const w = computeShowWindow(explicit, { now: at('2026-12-02T21:00:00Z'), zone: z.zone, sunNextSetting: SUNSET_DEC })
  assert.deepEqual(codes(guard({ kind: 'timeWrite', window: w, zone: z })), ['time-zone-mismatch'])
})

test('guard: no show tonight is outside the window for every kind', () => {
  const none = house('2026-12-03T03:00:00Z', { sun: '2026-12-03T05:30:00Z' })
  assert.equal(none.status, 'none')
  for (const kind of ['write', 'delete', 'restore', 'fanout'] as const) assert.equal(guard({ kind, window: none }).outcome, 'allow')
  assert.equal(guard({ window: none, loop: { resolved: true, running: true } }).outcome, 'blocked') // running still blocks
})

// --- other validation suggestions ---------------------------------------------------------------

test('leading-zero octets, control characters and port 0 are not private hosts / valid player URLs', () => {
  for (const h of ['010.0.0.1', '192.168.001.5', '127.0.0.01', '0010.0.0.1']) {
    assert.equal(isPrivateHost(h), false, h)
    assert.equal(isIpv4Literal(h), false, h)
  }
  assert.ok(isIpv4Literal('10.0.0.1') && isIpv4Literal('0.0.0.0') && isIpv4Literal('192.168.0.25'))
  assert.equal(isPrivateAddress('::ffff:010.0.0.1'), false)
  for (const url of ['http://10.0.0.1:5003/\u0000', 'http://10.0.0.1:5003\t', 'http://10.0.\n0.1', 'http://10.0.0.1:0', 'http://localhost:0/']) {
    assert.equal(validatePlayerUrl(url).ok, false, JSON.stringify(url))
  }
  assert.ok(validatePlayerUrl('http://10.0.0.1:1').ok)
})

test('a whitespace-only alias is invalid', () => {
  assert.ok(errorsOf(mutate(o => { o.playlistLoop = { id: '', alias: '   ' } })).some(e => e.startsWith('playlistLoop.alias')))
  assert.ok(errorsOf(mutate(o => { o.playlistLoop = { id: '123', alias: ' ' } })).some(e => e.startsWith('playlistLoop.alias')))
  assert.ok(errorsOf(mutate(o => { o.offAutomation = { id: '', alias: '  ' } })).some(e => e.startsWith('offAutomation.alias')))
})

test('a start object without a mode is refused cleanly', () => {
  assert.ok(errorsOf(mutate(o => { o.showWindow.start = {} })).some(e => e.startsWith('showWindow.start.mode')))
  assert.ok(errorsOf(mutate(o => { o.showWindow.start = { time: '17:00:00' } })).some(e => e.startsWith('showWindow.start.mode')))
})

// --- script prefix flows into the generators (QA gap) -------------------------------------------

const prefixLight = { id: 'l1', name: 'Porch Light', entityId: 'light.porch', type: 'lifx_bulb', position: { x: 0, y: 0 } } as any
const prefixEffect = {
  id: 'e1', lightId: 'l1', startTime: 1, endTime: 3, type: 'color',
  parameters: { color: { r: 255, g: 0, b: 0 }, brightness: 80 },
} as any
const prefixConfig = { mqttTopic: 'show/play', scriptName: 'My Song', transitionSpeed: 0.3 }

test('the default generator keeps the light_show_ ids', () => {
  const g = new YamlGenerator()
  assert.equal(g.generateScriptId('My Song'), 'light_show_my_song')
  assert.equal(g.generateScriptId('My Song', 'Porch Light'), 'light_show_my_song_porch_light')
  assert.equal(g.generateCoordinatorScriptId('My Song'), 'light_show_my_song_coordinator')
  assert.ok(g.generateAutomationOnly('My Song', 'show/play').includes('entity_id: script.light_show_my_song\n'))
})

test('a non-default scriptPrefix flows into ids, the automation target, the coordinator turn_on targets', () => {
  const g = new YamlGenerator('xmas_')
  assert.equal(g.generateScriptId('My Song'), 'xmas_my_song')
  assert.equal(g.generateScriptId('My Song', 'Porch Light'), 'xmas_my_song_porch_light')
  assert.equal(g.generateCoordinatorScriptId('My Song'), 'xmas_my_song_coordinator')
  assert.ok(g.generateAutomationOnly('My Song', 'show/play').includes('entity_id: script.xmas_my_song\n'))
  const full = g.generateAutomation([prefixLight], [prefixEffect], prefixConfig, 5)
  assert.ok(full.includes('entity_id: script.xmas_my_song\n'))
  const per = g.generatePerLightScripts([prefixLight], [prefixEffect], prefixConfig, 5)
  assert.ok(per.automation.includes('entity_id: script.xmas_my_song_coordinator\n'), per.automation)
  assert.ok(per.coordinatorScript.includes('entity_id: script.xmas_my_song_porch_light\n'), per.coordinatorScript)
  for (const text of [full, per.automation, per.coordinatorScript, ...per.lightScripts.map(s => s.script)]) {
    assert.equal(text.includes('light_show_'), false, 'no leftover default prefix')
  }
})

test('the generator refuses an invalid prefix', () => {
  for (const bad of ['', 'x', 'Xmas_', 'xmas', 'tmp_', 'a-b_']) assert.throws(() => new YamlGenerator(bad), /scriptPrefix/)
})
// --- report -------------------------------------------------------------------------------------

if (failures.length > 0) {
  console.error(`FAILED ${failures.length} check(s), ${passed} passed:\n`)
  for (const f of failures) console.error(`  - ${f}`)
  process.exitCode = 1
} else {
  console.log(`installation checks: ${passed} passed, 0 failed`)
}

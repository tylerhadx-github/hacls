/**
 * Fixture checks for ADR-007 Slice 2A:
 *   - `haShowGraph.ts` (isShowScriptConfig, isScratchScriptConfig, isPerSongAutomationConfig, per-show closure)
 *   - `haWriteGuard.ts` (T1-T10 transport & static 403s, G1-G9 check order, single FIFO config lane + 90 s timeout/cooldown,
 *     window fan-out & budget, rate windows, v2 backups & tamper refusal, restore R1-R4, rollback I1-I4)
 *   - `homeAssistantService.ts` production gating (__DESIGNER_WRITES__ === false throws on write helpers)
 *
 * Run with: `yarn check:guard`
 * Uses only local loopback `MockHaServer` and temp directories; never calls real Home Assistant.
 */
import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import fs from 'node:fs'
import http from 'node:http'
import { createRequire } from 'node:module'
import os from 'node:os'
import path from 'node:path'
import { buildInstallation, type InstallationSettings } from '../src/services/installationSettings'
import {
  GraphUnavailableError,
  canonicalJson,
  computeShowPlan,
  discoverPerSongAutomations,
  isPerSongAutomationConfig,
  isScratchScriptConfig,
  isShowScriptConfig,
} from '../src/services/haShowGraph'
import {
  DEV_TOKEN_SENTINEL,
  createHaGuardRuntime,
  createPreviewGuardPlugin,
  installUpgradeGuard,
  isSensitivePath,
  parseHaUrl,
  readVerifiedBackup,
  sha256Hex,
  writeVerifiedBackup,
} from '../vite-plugins/haWriteGuard'
import { MockHaServer } from './mock-ha'

const exampleRaw = JSON.parse(fs.readFileSync(path.join(process.cwd(), 'installation.example.json'), 'utf8'))
const baseBuild = buildInstallation(exampleRaw, undefined)
assert.ok(baseBuild.ok, 'installation.example.json must validate')
const BASE_SETTINGS: InstallationSettings = baseBuild.settings

const LOOP_ID = BASE_SETTINGS.playlistLoop.id || 'fixture_loop'
const LOOP_ALIAS = BASE_SETTINGS.playlistLoop.alias || 'Fixture Loop'
const OFF_ID = BASE_SETTINGS.offAutomation?.id || 'fixture_off'
const PLAY_TOPIC = BASE_SETTINGS.mqtt.playTopic
const SCRIPT_PREFIX = BASE_SETTINGS.scriptPrefix

const OUTSIDE_WINDOW_MS = Date.parse('2026-12-02T17:00:00.000Z') // 10:00 AM America/Denver (MST, outside sunset/22:00)
const INSIDE_WINDOW_MS = Date.parse('2026-12-03T02:00:00.000Z') // 19:00 PM America/Denver (inside window)
const SUN_SETTING_TODAY = '2026-12-02T23:35:00.000Z' // 16:35 MST

const VALID_SCRIPT_BODY = {
  alias: 'Test Song Light Show',
  mode: 'single',
  variables: { show_start_ts: '{{ as_timestamp(now()) }}' },
  sequence: [
    { action: 'light.turn_on', target: { entity_id: 'light.tree' }, data: { brightness: 200, rgb_color: [255, 0, 0] } },
    { delay: { seconds: '{{ [0, (1.25 - (as_timestamp(now()) - show_start_ts)) | round(3)] | max }}' } },
    {
      parallel: [
        { action: 'lifx.effect_colorloop', target: { entity_id: 'light.porch' }, data: { period: 10, change: 30, brightness: 220 } },
        { action: 'switch.turn_on', target: { entity_id: 'switch.outlet_1' } },
      ],
    },
    { action: 'select.select_option', target: { entity_id: 'select.strip_music_mode' }, data: { option: 'Rainbow' } },
    { action: 'light.turn_off', target: { entity_id: 'light.tree' }, data: { transition: 0.5 } },
  ],
}

const VALID_SCRATCH_BODY = {
  alias: 'Scratch Probe',
  mode: 'single',
  sequence: [
    { delay: { seconds: 1 } },
    { parallel: [{ action: 'script.turn_on', target: { entity_id: 'script.tmp_designer_child_1' } }] },
  ],
}

const newUuid = () => crypto.randomUUID().toLowerCase()

const waitForJob = async (
  guardUrl: string,
  hostHdr: string,
  jobId: string,
  timeoutMs = 5000
): Promise<Record<string, any>> => {
  const start = Date.now()
  while (Date.now() - start < timeoutMs) {
    const res = await httpReq(guardUrl, 'GET', `/ha-api/_designer/jobs/${jobId}`, {
      Host: hostHdr,
      'X-Designer-Write': '1',
      Authorization: `Bearer ${DEV_TOKEN_SENTINEL}`,
    })
    assert.equal(res.status, 200, `job poll returned ${res.status}: ${res.body}`)
    const data = JSON.parse(res.body) as Record<string, any>
    if (data.state !== 'running') return data
    await new Promise(r => setTimeout(r, 15))
  }
  throw new Error(`job ${jobId} did not finish within ${timeoutMs} ms`)
}

interface HttpResp {
  status: number
  headers: http.IncomingHttpHeaders
  body: string
}

let activeResponseRecorder: ((body: string) => void) | null = null

const httpReq = (
  baseUrl: string,
  method: string,
  reqPath: string,
  headers: Record<string, string | string[]> = {},
  body?: string
): Promise<HttpResp> =>
  new Promise((resolve, reject) => {
    const u = new URL(baseUrl)
    const rawHdrs: Record<string, string | string[]> = { ...headers }
    if (body !== undefined) {
      if (rawHdrs['Content-Type'] === undefined && rawHdrs['content-type'] === undefined) {
        rawHdrs['Content-Type'] = 'application/json'
      }
      if (
        rawHdrs['Content-Length'] === undefined &&
        rawHdrs['content-length'] === undefined &&
        rawHdrs['Transfer-Encoding'] === undefined &&
        rawHdrs['transfer-encoding'] === undefined
      ) {
        rawHdrs['Content-Length'] = String(Buffer.byteLength(body, 'utf8'))
      }
    }
    const req = http.request(
      {
        hostname: u.hostname,
        port: Number(u.port),
        path: reqPath,
        method,
        headers: rawHdrs,
      },
      res => {
        const chunks: Buffer[] = []
        res.on('data', (c: Buffer) => chunks.push(c))
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8')
          activeResponseRecorder?.(text)
          resolve({
            status: res.statusCode ?? 0,
            headers: res.headers,
            body: text,
          })
        })
      }
    )
    req.on('error', reject)
    if (body !== undefined) req.write(body)
    req.end()
  })

const rawSocketReq = (port: number, rawHttp: string): Promise<{ status: number; raw: string }> =>
  new Promise((resolve, reject) => {
    import('node:net').then(net => {
      const sock = net.createConnection({ host: '127.0.0.1', port }, () => {
        sock.write(rawHttp)
      })
      const chunks: Buffer[] = []
      sock.on('data', c => chunks.push(c))
      sock.on('end', () => {
        const raw = Buffer.concat(chunks).toString('utf8')
        const m = /^HTTP\/1\.\d (\d{3})/.exec(raw)
        resolve({ status: m ? Number(m[1]) : 0, raw })
      })
      sock.on('error', reject)
    })
  })

interface TestEntry {
  name: string
  fn: () => void | Promise<void>
}

const tests: TestEntry[] = []
const test = (name: string, fn: () => void | Promise<void>) => {
  tests.push({ name, fn })
}

// =================================================================================================
// 1. Show-script & automation checks (haShowGraph.ts)
// =================================================================================================

test('isShowScriptConfig accepts all valid deploy services, anchored delay, and nesting <= 4', () => {
  assert.deepEqual(isShowScriptConfig(VALID_SCRIPT_BODY, { allowLegacy: false }), { ok: true })
  const depth4 = {
    alias: 'Nested',
    mode: 'single',
    variables: { show_start_ts: '{{ as_timestamp(now()) }}' },
    sequence: [
      { parallel: [{ sequence: [{ parallel: [{ sequence: [{ delay: { seconds: 1 } }] }] }] }] },
    ],
  }
  assert.equal(isShowScriptConfig(depth4, { allowLegacy: false }).ok, true)
})

test('isShowScriptConfig rejects every negative body case with allowLegacy: false', () => {
  const neg = (patch: (o: any) => void, label: string) => {
    const obj = structuredClone(VALID_SCRIPT_BODY) as any
    patch(obj)
    const res = isShowScriptConfig(obj, { allowLegacy: false })
    assert.equal(res.ok, false, `expected rejection for ${label}`)
  }

  neg(o => { o.sequence = [{ service: 'light.turn_on', target: { entity_id: 'light.tree' } }] }, 'service instead of action')
  for (const badKey of ['device_id', 'event', 'scene', 'repeat', 'choose', 'if', 'wait_template', 'wait_for_trigger', 'stop', 'condition']) {
    neg(o => { o.sequence = [{ [badKey]: {} }] }, `disallowed key ${badKey}`)
  }
  neg(o => { o.sequence = [{ action: 'light.turn_on', target: { area_id: 'living_room' } }] }, 'target.area_id')
  neg(o => { o.sequence = [{ action: 'light.turn_on', target: { entity_id: ['light.a', 'light.b'] } }] }, 'target array')
  neg(o => { o.sequence = [{ action: 'light.turn_on', target: { entity_id: 'light.a, light.b' } }] }, 'target comma list')
  neg(o => { o.sequence = [{ action: 'light.turn_on', target: { entity_id: 'all' } }] }, 'target all')
  neg(o => { o.sequence = [{ action: 'light.turn_on', target: { entity_id: 'switch.outlet_1' } }] }, 'domain mismatch light vs switch')
  neg(o => { o.sequence = [{ action: 'switch.turn_on', target: { entity_id: 'light.tree' } }] }, 'domain mismatch switch vs light')
  neg(o => { o.sequence = [{ action: 'light.turn_on', target: { entity_id: 'light.tree' }, data: { entity_id: 'light.tree' } }] }, 'data.entity_id')
  neg(o => { o.sequence = [{ action: 'light.turn_on', target: { entity_id: 'light.tree' }, data: { kelvin: 3000 } }] }, 'unknown data key')
  neg(o => { o.alias = 'Bad { Brace }' }, 'brace in alias')
  neg(o => { o.alias = 'Bad\nCtrl' }, 'control char in alias')
  neg(o => { o.sequence = [{ delay: { seconds: '{{ states("sensor.foo") }}' } }] }, 'unanchored template')
  neg(o => { o.sequence = [{ parallel: [{ parallel: [{ parallel: [{ parallel: [{ parallel: [{ delay: { seconds: 1 } }] }] }] }] }] }] }, 'nesting depth 5')
  neg(o => { o.sequence = [{ action: 'shell_command.reboot', target: { entity_id: 'light.a' } }] }, 'shell_command')
  neg(o => { o.sequence = [{ action: 'mqtt.publish', target: { entity_id: 'light.a' } }] }, 'mqtt.publish')
  neg(o => { o.sequence = [{ action: 'homeassistant.turn_on', target: { entity_id: 'light.a' } }] }, 'homeassistant.*')
  neg(o => { o.sequence = Array.from({ length: 5001 }, () => ({ delay: { seconds: 0 } })) }, '>5000 steps')
})

test('isShowScriptConfig allowLegacy: true tolerates legacy service/delays/description while rejecting shell_command', () => {
  const legacy = {
    alias: 'Legacy Show',
    icon: 'mdi:snowflake',
    sequence: [
      { service: 'light.turn_on', target: { entity_id: 'light.tree' }, data: { brightness: 150 } },
      { delay: '00:00:05' },
      { delay: 2 },
      { delay: { minutes: 0, seconds: 3 } },
      { service: 'script.turn_on', target: { entity_id: 'script.child_1' }, data: {} },
    ],
  }
  assert.deepEqual(isShowScriptConfig(legacy, { allowLegacy: true }), { ok: true })
  assert.equal(isShowScriptConfig(legacy, { allowLegacy: false }).ok, false)
  assert.equal(
    isShowScriptConfig({ alias: 'Bad Legacy', sequence: [{ service: 'mqtt.publish', target: { entity_id: 'light.tree' } }] }, { allowLegacy: true }).ok,
    false
  )
})

test('isScratchScriptConfig allows delay<=60 and tmp_designer_* calls; forbids lights and long delays', () => {
  assert.deepEqual(isScratchScriptConfig(VALID_SCRATCH_BODY, { allowLegacy: false }), { ok: true })
  assert.equal(
    isScratchScriptConfig(
      { alias: 'Bad Scratch', mode: 'single', sequence: [{ action: 'light.turn_on', target: { entity_id: 'light.tree' } }] },
      { allowLegacy: false }
    ).ok,
    false
  )
  assert.equal(
    isScratchScriptConfig(
      { alias: 'Too Long', mode: 'single', sequence: [{ delay: { seconds: 61 } }] },
      { allowLegacy: false }
    ).ok,
    false
  )
  assert.equal(
    isScratchScriptConfig(
      { alias: 'Bad Target', mode: 'single', sequence: [{ action: 'script.turn_on', target: { entity_id: 'script.real_show' } }] },
      { allowLegacy: false }
    ).ok,
    false
  )
})

test('computeShowPlan isolates single show, tracks unscanned/dangling/refused/shared, fails closed on errors', async () => {
  const mock = new MockHaServer({
    states: [
      { entity_id: 'automation.fixture_loop', state: 'on', attributes: { id: LOOP_ID, friendly_name: LOOP_ALIAS, current: 0 } },
      { entity_id: 'automation.fixture_off', state: 'on', attributes: { id: OFF_ID, friendly_name: 'Fixture Off', current: 0 } },
      { entity_id: 'automation.song_a', state: 'on', attributes: { id: '1764293700001', friendly_name: 'Song A' } },
      { entity_id: 'automation.song_b', state: 'on', attributes: { id: 'song_b_nonnumeric', friendly_name: 'Song B' } },
      { entity_id: 'automation.no_id_auto', state: 'on', attributes: { friendly_name: 'Manual YAML Auto' } },
      { entity_id: 'automation.missing_cfg', state: 'on', attributes: { id: 'missing_auto_cfg', friendly_name: 'Missing Cfg' } },
      { entity_id: 'automation.choose_auto', state: 'on', attributes: { id: 'choose_auto', friendly_name: 'Choose Auto' } },
      { entity_id: 'automation.templated_auto', state: 'on', attributes: { id: 'templated_auto', friendly_name: 'Templated Auto' } },
    ],
    automationConfigs: {
      '1764293700001': {
        id: '1764293700001',
        alias: 'Song A',
        mode: 'single',
        triggers: [{ trigger: 'mqtt', topic: PLAY_TOPIC, payload: 'song_a' }],
        conditions: [],
        actions: [{ action: 'script.turn_on', target: { entity_id: 'script.1764293700010' } }],
      },
      song_b_nonnumeric: {
        id: 'song_b_nonnumeric',
        alias: 'Song B',
        mode: 'single',
        triggers: [{ trigger: 'mqtt', topic: PLAY_TOPIC, payload: 'song_b' }],
        conditions: [],
        actions: [{ action: 'script.turn_on', target: { entity_id: 'script.song_b_root' } }],
      },
      choose_auto: {
        id: 'choose_auto',
        alias: 'Choose Auto',
        triggers: [{ trigger: 'mqtt', topic: PLAY_TOPIC, payload: 'other' }],
        actions: [{ choose: [{ conditions: [], sequence: [{ action: 'script.turn_on', target: { entity_id: 'script.song_b_root' } }] }] }],
      },
      templated_auto: {
        id: 'templated_auto',
        alias: 'Templated Auto',
        triggers: [{ trigger: 'mqtt', topic: PLAY_TOPIC, payload: 'other2' }],
        actions: [{ action: 'script.turn_on', target: { entity_id: 'script.{{ payload }}' } }],
      },
    },
    scriptConfigs: {
      '1764293700010': {
        alias: 'Song A Coordinator',
        mode: 'single',
        sequence: [
          { action: 'script.turn_on', target: { entity_id: 'script.1764293700011' } },
          { action: 'script.turn_on', target: { entity_id: 'script.dangling_missing' } },
          { action: 'script.turn_on', target: { entity_id: 'script.refused_child' } },
          { action: 'script.turn_on', target: { entity_id: 'script.shared_child' } },
        ],
      },
      '1764293700011': {
        alias: 'Song A - Tree',
        mode: 'single',
        sequence: [{ action: 'light.turn_on', target: { entity_id: 'light.tree' } }],
      },
      refused_child: {
        alias: 'Song A - Bad Child',
        mode: 'single',
        sequence: [{ action: 'mqtt.publish', target: { entity_id: 'light.tree' } }],
      },
      shared_child: {
        alias: 'Shared - Porch',
        mode: 'single',
        sequence: [{ action: 'light.turn_on', target: { entity_id: 'light.porch' } }],
      },
      song_b_root: {
        alias: 'Song B Coordinator',
        mode: 'single',
        sequence: [{ action: 'script.turn_on', target: { entity_id: 'script.shared_child' } }],
      },
    },
  })
  const { origin } = await mock.start()
  try {
    const fetchJson = async (p: string) => {
      const r = await httpReq(origin, 'GET', p, { Authorization: `Bearer ${mock.expectedToken}` })
      return { status: r.status, body: JSON.parse(r.body) }
    }
    const discovery = await discoverPerSongAutomations(BASE_SETTINGS, {
      readStates: async () => (await fetchJson('/api/states')).body,
      readAutomationConfig: async id => {
        const r = await fetchJson(`/api/config/automation/config/${id}`)
        return { status: r.status, config: r.status === 200 ? r.body : undefined }
      },
      hashCanonical: sha256Hex,
    })

    assert.equal(discovery.perSongAutomations.length, 2)
    assert.ok(discovery.unscannedAutomations.some(u => u.entityId === 'automation.no_id_auto' && u.reason === 'no attributes.id'))
    assert.ok(discovery.unscannedAutomations.some(u => u.entityId === 'automation.missing_cfg' && u.reason === 'config not found (404)'))

    mock.clearRecorded()
    const planNoExport = await computeShowPlan('song_a', discovery, {
      readScriptConfig: async id => {
        const r = await fetchJson(`/api/config/script/config/${id}`)
        return { status: r.status, config: r.status === 200 ? r.body : undefined }
      },
      hashCanonical: sha256Hex,
    })
    assert.equal(planNoExport.sharingChecked, false)
    assert.match(planNoExport.sharingNote, /not checked/i)
    assert.deepEqual(planNoExport.allowedScriptIds.sort(), ['1764293700010', '1764293700011', 'shared_child'])
    assert.deepEqual(planNoExport.danglingIds, ['dangling_missing'])
    assert.equal(planNoExport.refusedScripts.length, 1)
    assert.equal(planNoExport.refusedScripts[0].id, 'refused_child')
    assert.equal(planNoExport.coordinatorUnitValid, false)
    // Only Song A's root + 4 referenced children read (5 script reads total; song_b_root never touched)
    assert.equal(mock.configReadCount('script'), 5)
    assert.ok(!mock.requests.some(r => r.path.includes('song_b_root')))

    // With fresh export supplied showing song_b_root also calls shared_child, shared_child is removed
    const exportMap = new Map<string, Record<string, unknown>>([
      ['song_b_root', mock.scriptConfigs.get('song_b_root')!],
      ['shared_child', mock.scriptConfigs.get('shared_child')!],
    ])
    mock.clearRecorded()
    const planWithExport = await computeShowPlan('song_a', discovery, {
      readScriptConfig: async id => {
        const r = await fetchJson(`/api/config/script/config/${id}`)
        return { status: r.status, config: r.status === 200 ? r.body : undefined }
      },
      hashCanonical: sha256Hex,
      exportScripts: exportMap,
    })
    assert.equal(planWithExport.sharingChecked, true)
    assert.deepEqual(planWithExport.sharedIds, ['shared_child'])
    assert.deepEqual(planWithExport.allowedScriptIds.sort(), ['1764293700010', '1764293700011'])
    assert.equal(mock.configReadCount('script'), 4) // shared_child wasn't even read!

    // 5xx fails closed
    mock.statusOverrides.set('GET /api/config/script/config/1764293700011', 500)
    await assert.rejects(
      computeShowPlan('song_a', discovery, {
        readScriptConfig: async id => {
          const r = await fetchJson(`/api/config/script/config/${id}`)
          return { status: r.status, config: r.status === 200 ? r.body : undefined }
        },
        hashCanonical: sha256Hex,
      }),
      GraphUnavailableError
    )
  } finally {
    await mock.close()
  }
})

// =================================================================================================
// 2. Guard Transport (T1-T10), G1-G9, Lane, Jobs, Backups, Restore, Rollback
// =================================================================================================

async function withGuardServer(
  opts: {
    nowFn?: () => number
    scriptTimeoutMs?: number
    automationTimeoutMs?: number
    cooldownBaseMs?: number
    writeLockWatchdogMs?: number
    writesDisabled?: boolean
    settingsPatch?: Partial<InstallationSettings>
    mockOpts?: ConstructorParameters<typeof MockHaServer>[0]
    scopedValidators?: Parameters<typeof createHaGuardRuntime>[0]['scopedValidators']
  },
  fn: (ctx: {
    guardUrl: string
    hostHdr: string
    originHdr: string
    backupDir: string
    haOrigin: string
    mock: MockHaServer
    logs: Record<string, unknown>[]
    runtime: ReturnType<typeof createHaGuardRuntime>
  }) => Promise<void>
) {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ha-guard-2a-'))
  const backupDir = path.join(tempDir, '.ha-backups')
  const exportDir = path.join(tempDir, '.ha-exports')
  fs.mkdirSync(backupDir, { recursive: true })
  fs.mkdirSync(exportDir, { recursive: true })

  const mock = new MockHaServer({
    expectedToken: 'mock-ha-token',
    timeZone: 'America/Denver',
    states: [
      {
        entity_id: 'automation.fixture_loop',
        state: 'on',
        attributes: { id: LOOP_ID, friendly_name: LOOP_ALIAS, current: 0 },
      },
      {
        entity_id: 'automation.fixture_off',
        state: 'on',
        attributes: { id: OFF_ID, friendly_name: 'Fixture Off', current: 0 },
      },
      {
        entity_id: 'sun.sun',
        state: 'above_horizon',
        attributes: { next_setting: SUN_SETTING_TODAY },
      },
      {
        entity_id: 'automation.test_song',
        state: 'on',
        attributes: { id: 'auto_test_song', friendly_name: 'Play Test Song', current: 0 },
      },
      {
        entity_id: 'automation.num_song',
        state: 'on',
        attributes: { id: '1764293700009', friendly_name: 'Play Numeric Song', current: 0 },
      },
      {
        entity_id: `script.${SCRIPT_PREFIX}test_song`,
        state: 'off',
        attributes: { friendly_name: 'Test Song Light Show', current: 0 },
      },
      {
        entity_id: 'script.1764293700010',
        state: 'off',
        attributes: { friendly_name: 'Numeric Show Coordinator', current: 0 },
      },
    ],
    automationConfigs: {
      auto_test_song: {
        id: 'auto_test_song',
        alias: 'Play Test Song',
        description: '',
        mode: 'single',
        triggers: [{ trigger: 'mqtt', topic: PLAY_TOPIC, payload: 'test_song' }],
        conditions: [],
        actions: [{ action: 'script.turn_on', target: { entity_id: `script.${SCRIPT_PREFIX}test_song` } }],
      },
      '1764293700009': {
        id: '1764293700009',
        alias: 'Play Numeric Song',
        description: '',
        mode: 'single',
        triggers: [{ trigger: 'mqtt', topic: PLAY_TOPIC, payload: 'num_song' }],
        conditions: [],
        actions: [{ action: 'script.turn_on', target: { entity_id: 'script.1764293700010' } }],
      },
      [LOOP_ID]: {
        id: LOOP_ID,
        alias: LOOP_ALIAS,
        triggers: [{ trigger: 'sun', event: 'sunset' }],
        actions: [],
        mode: 'single',
      },
      [OFF_ID]: {
        id: OFF_ID,
        alias: 'Fixture Off',
        triggers: [{ trigger: 'time', at: '22:00:00' }],
        actions: [],
        mode: 'single',
      },
    },
    scriptConfigs: {
      [`${SCRIPT_PREFIX}test_song`]: structuredClone(VALID_SCRIPT_BODY),
      '1764293700010': structuredClone(VALID_SCRIPT_BODY),
    },
    ...opts.mockOpts,
  })
  const { origin: haOrigin } = await mock.start()

  let port = 0
  const logs: Record<string, unknown>[] = []
  const responseBodies: string[] = []
  const installation: InstallationSettings = { ...BASE_SETTINGS, ...(opts.settingsPatch ?? {}) }
  const runtime = createHaGuardRuntime({
    installation,
    haOrigin,
    haToken: 'mock-ha-token',
    backupDir,
    exportDir,
    getAllowedHosts: () => [`127.0.0.1:${port}`, `localhost:${port}`, `[::1]:${port}`],
    writesDisabled: opts.writesDisabled,
    now: opts.nowFn ?? (() => OUTSIDE_WINDOW_MS),
    scriptTimeoutMs: opts.scriptTimeoutMs ?? 5000,
    automationTimeoutMs: opts.automationTimeoutMs ?? 5000,
    cooldownBaseMs: opts.cooldownBaseMs ?? 60_000,
    writeLockWatchdogMs: opts.writeLockWatchdogMs ?? 300_000,
    pacingMs: 0,
    scopedValidators: opts.scopedValidators,
    onLog: entry => logs.push(entry),
  })

  const server = http.createServer((req, res) => {
    runtime.middleware(req, res, () => {
      res.writeHead(200, { 'Content-Type': 'text/plain' })
      res.end('OK')
    })
  })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', () => resolve()))
  port = (server.address() as { port: number }).port
  const guardUrl = `http://127.0.0.1:${port}`
  const hostHdr = `127.0.0.1:${port}`
  const originHdr = `http://127.0.0.1:${port}`

  const prevRecorder = activeResponseRecorder
  activeResponseRecorder = body => responseBodies.push(body)
  try {
    await fn({ guardUrl, hostHdr, originHdr, backupDir, haOrigin, mock, logs, runtime })
    // I-h: Assert mock token and haOrigin never appear in any response body or log entry
    for (const body of responseBodies) {
      assert.ok(!body.includes('mock-ha-token'), 'mock-ha-token leaked in HTTP response body')
      assert.ok(!body.includes(haOrigin), 'haOrigin leaked in HTTP response body')
    }
    for (const entry of logs) {
      const serialized = JSON.stringify(entry)
      assert.ok(!serialized.includes('mock-ha-token'), 'mock-ha-token leaked in guard log entry')
      assert.ok(!serialized.includes(haOrigin), 'haOrigin leaked in guard log entry')
    }
  } finally {
    activeResponseRecorder = prevRecorder
    await new Promise<void>(resolve => server.close(() => resolve()))
    await mock.close()
    fs.rmSync(tempDir, { recursive: true, force: true })
  }
}

test('T1-T10 transport, CORS OPTIONS 405/403, path hygiene extras, static 403s, and GET allowlist', async () => {
  await withGuardServer({}, async ({ guardUrl, hostHdr, originHdr, mock }) => {
    const authGetHdrs = { Host: hostHdr, Origin: originHdr, Authorization: `Bearer ${DEV_TOKEN_SENTINEL}` }
    // Valid authenticated GET /ha-api/
    const rootRes = await httpReq(guardUrl, 'GET', '/ha-api/', authGetHdrs)
    assert.equal(rootRes.status, 200)
    assert.equal(rootRes.headers['access-control-allow-origin'], undefined)

    // OPTIONS bad origin -> 403 no CORS; OPTIONS valid transport -> 405 no CORS
    for (const badOrigin of ['http://localhost:9999', 'http://evil.localhost:80', 'http://example.com', 'null']) {
      const optBad = await httpReq(guardUrl, 'OPTIONS', '/ha-api/states', {
        Host: hostHdr,
        Origin: badOrigin,
        'Access-Control-Request-Method': 'POST',
      })
      assert.equal(optBad.status, 403, `bad origin ${badOrigin}`)
      assert.equal(optBad.headers['access-control-allow-origin'], undefined)
    }
    const optOk = await httpReq(guardUrl, 'OPTIONS', '/ha-api/states', { Host: hostHdr, Origin: originHdr })
    assert.equal(optOk.status, 405)
    assert.equal(optOk.headers['access-control-allow-origin'], undefined)
    const optApi = await httpReq(guardUrl, 'OPTIONS', '/api/health', { Host: hostHdr, Origin: originHdr })
    assert.equal(optApi.status, 405)
    const optPlayer = await httpReq(guardUrl, 'OPTIONS', '/player-api/nowplaying/state', { Host: hostHdr, Origin: originHdr })
    assert.equal(optPlayer.status, 405)

    // Host / Origin / Fetch-Site rejections -> zero Mock HA requests
    mock.clearRecorded()
    assert.equal((await httpReq(guardUrl, 'GET', '/ha-api/states', { Host: 'evil.example.com' })).status, 403)
    assert.equal((await httpReq(guardUrl, 'GET', '/ha-api/states', { Host: 'localhost' })).status, 403)
    assert.equal((await httpReq(guardUrl, 'GET', '/ha-api/states', { Host: `${hostHdr}.evil.com` })).status, 403)
    assert.equal((await httpReq(guardUrl, 'GET', '/ha-api/states', { Host: hostHdr, 'Sec-Fetch-Site': 'cross-site' })).status, 403)
    // Kiosk exception: exact GET /?view=preview3d allowed; extra query or POST refused
    assert.equal(
      (await httpReq(guardUrl, 'GET', '/?view=preview3d', {
        Host: hostHdr,
        'Sec-Fetch-Site': 'cross-site',
        'Sec-Fetch-Mode': 'navigate',
        'Sec-Fetch-Dest': 'iframe',
      })).status,
      200
    )
    assert.equal(
      (await httpReq(guardUrl, 'GET', '/?view=preview3d&extra=1', {
        Host: hostHdr,
        'Sec-Fetch-Site': 'cross-site',
        'Sec-Fetch-Mode': 'navigate',
        'Sec-Fetch-Dest': 'iframe',
      })).status,
      403
    )
    assert.equal(
      (await httpReq(guardUrl, 'POST', '/?view=preview3d', {
        Host: hostHdr,
        Origin: originHdr,
        'Sec-Fetch-Site': 'cross-site',
        'Sec-Fetch-Mode': 'navigate',
        'Sec-Fetch-Dest': 'iframe',
      })).status,
      403
    )

    // Missing Origin on POST/DELETE -> 403
    assert.equal(
      (await httpReq(guardUrl, 'POST', '/ha-api/services/script/reload', {
        Host: hostHdr,
        'X-Designer-Write': '1',
        'X-Designer-Op': newUuid(),
        Authorization: `Bearer ${DEV_TOKEN_SENTINEL}`,
      }, '{}')).status,
      403
    )

    // Static-file 403s (including Windows case variants, 8.3 short names, %25 double-encoding, and /@fs/)
    for (const p of [
      '/.ha-backups/x.json',
      '/.HA-Backups/x.json',
      '/.ha-exports/scripts.yaml',
      '/installation.local.json',
      '/INSTALLATION.LOCAL.JSON',
      '/vite-plugins/haWriteGuard.ts',
      '/Vite-Plugins/x.ts',
      '/.env',
      '/.Env.local',
      '/@fs/C:/source/github/audioanalyzer/frontend/.env.local',
      '/@fs/C:/source/github/audioanalyzer/frontend/vite-plugins/haWriteGuard.ts',
      '/installation.local.json::$DATA',
      '/ENV~1.LOC',
      '/INSTAL~1.JSO',
      '/HA-BAC~1/x.json',
      '/HA-EXP~1/scripts.yaml',
      '/VITE-P~1/haWriteGuard.ts',
      '/@fs/C:/source/github/audioanalyzer/frontend/ENV~1.LOC',
      '/%252eenv.local',
      '/@fs/C:/source/github/audioanalyzer/frontend/%252eenv.local',
    ]) {
      assert.equal((await httpReq(guardUrl, 'GET', p, { Host: hostHdr })).status, 403, `static path ${p}`)
    }

    // T8 extras on /ha-api
    assert.equal((await httpReq(guardUrl, 'GET', '/ha-api', { Host: hostHdr })).status, 404)
    assert.equal((await httpReq(guardUrl, 'GET', '/ha-apixyz', { Host: hostHdr })).status, 404)
    for (const p of [
      '/ha-api/states?x=1',
      '/ha-api/states?',
      '/ha-api/states/',
      '/ha-api//states',
      '/ha-api/config/script/config/foo%2fbar',
      '/ha-api/config/script/config/foo%20bar',
      '/ha-api/states#frag',
    ]) {
      assert.equal((await httpReq(guardUrl, 'GET', p, { Host: hostHdr })).status, 400, `T8 path ${p}`)
    }

    // T9 GET allowlist + T5 _designer read gates + T6 X-HA-URL on writes/public host
    assert.equal((await httpReq(guardUrl, 'GET', '/ha-api/history/period', { Host: hostHdr })).status, 403)
    assert.equal((await httpReq(guardUrl, 'GET', '/ha-api/_designer/backups', { Host: hostHdr })).status, 403)
    assert.equal(
      (await httpReq(guardUrl, 'GET', '/ha-api/states', { Host: hostHdr, 'X-HA-URL': 'http://8.8.8.8:8123' })).status,
      403
    )
    assert.equal(
      (await httpReq(guardUrl, 'POST', '/ha-api/services/script/reload', {
        Host: hostHdr,
        Origin: originHdr,
        'X-Designer-Write': '1',
        'X-Designer-Op': newUuid(),
        Authorization: `Bearer ${DEV_TOKEN_SENTINEL}`,
        'X-HA-URL': 'http://192.168.0.50:8123',
      }, '{}')).status,
      403
    )
    assert.equal(mock.requests.length, 0, 'all rejected T1-T9 probes must send zero requests to HA')
  })
})

test('G1-G9 reject invalid headers/scopes/bodies/rates/loop without issuing any config GET', async () => {
  await withGuardServer({}, async ({ guardUrl, hostHdr, originHdr, mock }) => {
    const baseWriteHeaders = (opId = newUuid()): Record<string, string> => ({
      Host: hostHdr,
      Origin: originHdr,
      'X-Designer-Write': '1',
      'X-Designer-Op': opId,
      Authorization: `Bearer ${DEV_TOKEN_SENTINEL}`,
    })

    // Duplicate Host via raw socket -> 403
    const port = Number(new URL(guardUrl).port)
    const dupHost = await rawSocketReq(
      port,
      `GET /ha-api/states HTTP/1.1\r\nHost: ${hostHdr}\r\nHost: ${hostHdr}\r\nConnection: close\r\n\r\n`
    )
    assert.equal(dupHost.status, 403)

    // Duplicate X-Designer-Op via raw socket -> 403
    const opA = newUuid()
    const dupOp = await rawSocketReq(
      port,
      `POST /ha-api/services/script/reload HTTP/1.1\r\nHost: ${hostHdr}\r\nOrigin: ${originHdr}\r\nX-Designer-Write: 1\r\nX-Designer-Op: ${opA}\r\nX-Designer-Op: ${opA}\r\nAuthorization: Bearer ${DEV_TOKEN_SENTINEL}\r\nContent-Length: 2\r\nConnection: close\r\n\r\n{}`
    )
    assert.equal(dupOp.status, 403)

    // Bad X-Designer-Op forms -> 403
    for (const badOp of [
      opA.toUpperCase(),
      `{${opA}}`,
      '../../etc/passwd',
      opA.slice(0, 35),
      `${opA}a`,
    ]) {
      assert.equal(
        (await httpReq(guardUrl, 'POST', '/ha-api/services/script/reload', baseWriteHeaders(badOp), '{}')).status,
        403,
        `bad op ${badOp}`
      )
    }

    // Disallowed scopes & services (G2)
    assert.equal(
      (await httpReq(guardUrl, 'POST', '/ha-api/services/mqtt/publish', baseWriteHeaders(), '{}')).status,
      403
    )
    assert.equal(
      (await httpReq(guardUrl, 'POST', '/ha-api/services/script/turn_off', baseWriteHeaders(), `{"entity_id":"script.${SCRIPT_PREFIX}test_song"}`)).status,
      403
    )
    assert.equal(
      (await httpReq(guardUrl, 'POST', '/ha-api/config/automation/config/auto_test_song', {
        ...baseWriteHeaders(),
        'X-Designer-Write-Scope': 'song-restore',
      }, '{}')).status,
      403
    )
    assert.equal(
      (await httpReq(guardUrl, 'DELETE', `/ha-api/config/script/config/${SCRIPT_PREFIX}test_song`, {
        ...baseWriteHeaders(),
        'X-Designer-Expect-Sha256': 'absent',
      })).status,
      403
    )
    assert.equal(
      (await httpReq(guardUrl, 'DELETE', `/ha-api/config/script/config/${SCRIPT_PREFIX}test_song`, {
        ...baseWriteHeaders(),
        'X-Designer-Write-Scope': 'song-delete',
        'X-Designer-Song-Id': 'test_song',
        'X-Designer-Expect-Sha256': 'absent',
      })).status,
      403,
      'songDelete is off so song-delete scope is 403'
    )

    // G5 oversize (> 2 MB deploy, > 100 KB loop scope) -> 413, DELETE with body -> 400, __proto__ -> 400
    assert.equal(
      (await httpReq(guardUrl, 'POST', '/ha-api/config/script/config/tmp_designer_big', {
        ...baseWriteHeaders(),
        'X-Designer-Expect-Sha256': 'absent',
      }, JSON.stringify({ alias: 'x'.repeat(2_100_000) }))).status,
      413
    )
    assert.equal(
      (await httpReq(guardUrl, 'POST', `/ha-api/config/automation/config/${LOOP_ID}`, {
        ...baseWriteHeaders(),
        'X-Designer-Write-Scope': 'playlist-loop',
        'X-Designer-Expect-Sha256': 'absent',
      }, JSON.stringify({ alias: 'x'.repeat(105_000) }))).status,
      413
    )
    // DELETE with explicit Content-Length body -> 400 (not 413); >1024 byte DELETE body -> 413
    const delSmallBody = '{"unexpected":true}'
    assert.equal(
      (await httpReq(guardUrl, 'DELETE', '/ha-api/config/script/config/tmp_designer_s1', {
        ...baseWriteHeaders(),
        'X-Designer-Expect-Sha256': 'absent',
        'Content-Length': String(Buffer.byteLength(delSmallBody)),
      }, delSmallBody)).status,
      400
    )
    const delHugeBody = JSON.stringify({ pad: 'a'.repeat(1200) })
    assert.equal(
      (await httpReq(guardUrl, 'DELETE', '/ha-api/config/script/config/tmp_designer_s1', {
        ...baseWriteHeaders(),
        'X-Designer-Expect-Sha256': 'absent',
        'Content-Length': String(Buffer.byteLength(delHugeBody)),
      }, delHugeBody)).status,
      413
    )
    assert.equal(
      (await httpReq(guardUrl, 'POST', '/ha-api/config/script/config/tmp_designer_proto', {
        ...baseWriteHeaders(),
        'X-Designer-Expect-Sha256': 'absent',
      }, '{"__proto__":{"polluted":true}}')).status,
      400
    )

    // G6a body rejection (scratch script calling light.turn_on -> 422, zero HA requests)
    assert.equal(
      (await httpReq(guardUrl, 'POST', '/ha-api/config/script/config/tmp_designer_bad_light', {
        ...baseWriteHeaders(),
        'X-Designer-Expect-Sha256': 'absent',
      }, JSON.stringify(VALID_SCRIPT_BODY))).status,
      422
    )

    // Loop running -> 409; script/turn_on personal id -> 403; bad turn_on body -> 422
    mock.states[0].attributes.current = 1
    assert.equal(
      (await httpReq(guardUrl, 'POST', '/ha-api/services/script/turn_on', baseWriteHeaders(), `{"entity_id":"script.${SCRIPT_PREFIX}test_song"}`)).status,
      409
    )
    mock.states[0].attributes.current = 0
    assert.equal(
      (await httpReq(guardUrl, 'POST', '/ha-api/services/script/turn_on', baseWriteHeaders(), '{"entity_id":"script.personal_kitchen"}')).status,
      403
    )
    assert.equal(
      (await httpReq(guardUrl, 'POST', '/ha-api/services/script/turn_on', baseWriteHeaders(), `{"entity_id":"script.${SCRIPT_PREFIX}test_song","extra":1}`)).status,
      422
    )

    // 21st ordinary write in a minute -> 429 (test using cheap reload calls; first reset by using fresh writes)
    // Remember we already consumed ordinary writes above after G5 passed (bad light, turn_on calls); send until 20 then assert 21st is 429
    let hit429 = false
    for (let i = 0; i < 25; i++) {
      const r = await httpReq(guardUrl, 'POST', '/ha-api/services/script/turn_on', baseWriteHeaders(), '{"extra":1}')
      if (r.status === 429) {
        hit429 = true
        break
      }
    }
    assert.equal(hit429, true, 'expected 429 on 21st ordinary write in 60 s')
    assert.equal(mock.configReadCount(), 0, 'zero config GETs must have reached Mock HA')
  })
})

test('Config lane enforces concurrency 1, FIFO order, 9th wait 429 lane-full, non-abort on disconnect, timeout & cooldown', async () => {
  let fakeNow = OUTSIDE_WINDOW_MS
  await withGuardServer(
    {
      nowFn: () => fakeNow,
      scriptTimeoutMs: 180,
      cooldownBaseMs: 300_000,
      mockOpts: {
        scriptDelayMs: 40,
        scriptConfigs: {
          ...Array.from({ length: 12 }, (_, i) => [`light_show_s${i}`, VALID_SCRIPT_BODY]).reduce(
            (acc, [k, v]) => ({ ...acc, [k as string]: v }),
            {} as Record<string, any>
          ),
        },
      },
    },
    async ({ guardUrl, hostHdr, mock }) => {
      const authHdrs = { Host: hostHdr, Authorization: `Bearer ${DEV_TOKEN_SENTINEL}` }
      // 9 concurrent script GETs: 1 in flight + 8 queued succeed; 10th gets 429 lane-full
      const reqs = Array.from({ length: 10 }, (_, i) =>
        httpReq(guardUrl, 'GET', `/ha-api/config/script/config/light_show_s${i}`, authHdrs)
      )
      const results = await Promise.all(reqs)
      const okCount = results.filter(r => r.status === 200).length
      const fullCount = results.filter(r => r.status === 429).length
      assert.equal(okCount, 9, `expected 1 in-flight + 8 queued = 9 ok, got ${okCount}`)
      assert.equal(fullCount, 1, `expected 10th request to get 429 lane-full, got ${fullCount}`)
      assert.equal(mock.maxConcurrencyConfig, 1, 'config lane concurrency must never exceed 1')
      // FIFO check across first 9 completed ids
      assert.deepEqual(
        mock.completedConfigIds.slice(0, 9),
        Array.from({ length: 9 }, (_, i) => `script:light_show_s${i}`)
      )

      // Client disconnect mid-flight does NOT abort upstream request!
      mock.clearRecorded()
      mock.scriptDelayMs = 90
      await new Promise<void>(resolve => {
        const u = new URL(guardUrl)
        const req = http.request({
          hostname: u.hostname,
          port: Number(u.port),
          path: '/ha-api/config/script/config/light_show_s0',
          method: 'GET',
          headers: authHdrs,
        })
        req.on('error', () => {})
        req.end()
        setTimeout(() => {
          req.destroy()
          setTimeout(resolve, 140)
        }, 20)
      })
      assert.equal(mock.completedConfigIds.includes('script:light_show_s0'), true, 'disconnected read must finish on HA')

      // Hard timeout -> no retry, 503 ha-busy, exponential cooldown 5 -> 10 -> 20 min
      mock.clearRecorded()
      mock.scriptDelayMs = 0
      mock.hangIds.add('light_show_hang')
      const t1 = await httpReq(guardUrl, 'GET', '/ha-api/config/script/config/light_show_hang', authHdrs)
      assert.equal(t1.status, 503)
      assert.equal(JSON.parse(t1.body).code, 'ha-busy')
      assert.equal(t1.headers['retry-after'], '300')
      assert.equal(
        mock.requests.filter(r => r.path.endsWith('/light_show_hang')).length,
        1,
        'must not retry timed-out config request'
      )

      // Immediate follow-up gets 503 ha-busy with 0 HA calls
      mock.clearRecorded()
      const tBlocked = await httpReq(guardUrl, 'GET', '/ha-api/config/script/config/light_show_s0', authHdrs)
      assert.equal(tBlocked.status, 503)
      assert.equal(mock.requests.length, 0)

      // Advance past 5m cooldown -> 2nd consecutive timeout gives 10m (600s)
      fakeNow += 301_000
      const t2 = await httpReq(guardUrl, 'GET', '/ha-api/config/script/config/light_show_hang', authHdrs)
      assert.equal(t2.status, 503)
      assert.equal(t2.headers['retry-after'], '600')
    }
  )
})

test('Inside show window: fanout jobs return 409 window-fanout and 7th script read returns 409 window-budget', async () => {
  await withGuardServer(
    { nowFn: () => INSIDE_WINDOW_MS },
    async ({ guardUrl, hostHdr, originHdr }) => {
      // Plan job inside window -> 409 window-fanout
      const planRes = await httpReq(
        guardUrl,
        'POST',
        '/ha-api/_designer/jobs',
        {
          Host: hostHdr,
          Origin: originHdr,
          'X-Designer-Write': '1',
          'X-Designer-Op': newUuid(),
          Authorization: `Bearer ${DEV_TOKEN_SENTINEL}`,
        },
        JSON.stringify({ kind: 'plan', songKey: 'test_song' })
      )
      assert.equal(planRes.status, 409)
      assert.equal(JSON.parse(planRes.body).code, 'window-fanout')

      // 6 script reads pass; 7th returns 409 window-budget
      const authHdrs = { Host: hostHdr, Authorization: `Bearer ${DEV_TOKEN_SENTINEL}` }
      for (let i = 0; i < 6; i++) {
        const r = await httpReq(guardUrl, 'GET', `/ha-api/config/script/config/${SCRIPT_PREFIX}test_song`, authHdrs)
        assert.equal(r.status, 200, `read #${i + 1} inside window should succeed`)
      }
      const seventh = await httpReq(guardUrl, 'GET', `/ha-api/config/script/config/${SCRIPT_PREFIX}test_song`, authHdrs)
      assert.equal(seventh.status, 409)
      assert.equal(JSON.parse(seventh.body).code, 'window-budget')
    }
  )
})

test('Plan job, in-place overwrite with backup/restore/rollback, I1-I4, N-B3, and tamper refusals', async () => {
  let fakeNow = OUTSIDE_WINDOW_MS
  await withGuardServer({ nowFn: () => fakeNow }, async ({ guardUrl, hostHdr, originHdr, backupDir, mock }) => {
    const hdrs = (opId = newUuid(), extra: Record<string, string> = {}) => ({
      Host: hostHdr,
      Origin: originHdr,
      'X-Designer-Write': '1',
      'X-Designer-Op': opId,
      Authorization: `Bearer ${DEV_TOKEN_SENTINEL}`,
      ...extra,
    })

    // Start a plan job for num_song (existing numeric id 1764293700010 requires plan + X-Designer-InPlace-Ack)
    const startPlan = await httpReq(
      guardUrl,
      'POST',
      '/ha-api/_designer/jobs',
      hdrs(),
      JSON.stringify({ kind: 'plan', songKey: 'num_song' })
    )
    assert.equal(startPlan.status, 202)
    const { jobId: planJobId } = JSON.parse(startPlan.body)
    const planJob = await waitForJob(guardUrl, hostHdr, planJobId)
    assert.equal(planJob.state, 'done')
    assert.ok(planJob.result.allowedScriptIds.includes('1764293700010'))

    // Overwrite without X-Designer-InPlace-Ack -> 409; with wrong X-Designer-Expect-Sha256 -> 409 stale-preimage
    const origPre = mock.scriptConfigs.get('1764293700010')!
    const origSha = sha256Hex(canonicalJson(origPre))
    const newBody = structuredClone(VALID_SCRIPT_BODY)
    newBody.alias = 'Updated Test Song Show'

    assert.equal(
      (await httpReq(guardUrl, 'POST', '/ha-api/config/script/config/1764293700010', hdrs(newUuid(), {
        'X-Designer-Plan': planJobId,
        'X-Designer-Expect-Sha256': origSha,
      }), JSON.stringify(newBody))).status,
      409
    )

    assert.equal(
      (await httpReq(guardUrl, 'POST', '/ha-api/config/script/config/1764293700010', hdrs(newUuid(), {
        'X-Designer-Plan': planJobId,
        'X-Designer-InPlace-Ack': '1',
        'X-Designer-Expect-Sha256': '0'.repeat(64),
      }), JSON.stringify(newBody))).status,
      409
    )

    // Valid write with opId -> creates backup & succeeds
    const writeOpId = newUuid()
    const writeRes = await httpReq(
      guardUrl,
      'POST',
      '/ha-api/config/script/config/1764293700010',
      hdrs(writeOpId, {
        'X-Designer-Plan': planJobId,
        'X-Designer-InPlace-Ack': '1',
        'X-Designer-Expect-Sha256': origSha,
      }),
      JSON.stringify(newBody)
    )
    assert.equal(writeRes.status, 200, `writeRes: ${writeRes.body}`)
    const backupId = String(writeRes.headers['x-designer-backup-id'])
    assert.ok(backupId.length > 20)
    assert.equal(mock.scriptConfigs.get('1764293700010')?.alias, 'Updated Test Song Show')

    // D1: Ordinary deploy cannot create a non-prefix id
    assert.equal(
      (await httpReq(guardUrl, 'POST', '/ha-api/config/script/config/brand_new_numeric_like', hdrs(newUuid(), {
        'X-Designer-Plan': planJobId,
        'X-Designer-Expect-Sha256': 'absent',
      }), JSON.stringify(newBody))).status,
      403
    )

    // Backup detail GET works with headers, fails without X-Designer-Write
    const listRes = await httpReq(guardUrl, 'GET', '/ha-api/_designer/backups', {
      Host: hostHdr,
      'X-Designer-Write': '1',
      Authorization: `Bearer ${DEV_TOKEN_SENTINEL}`,
    })
    assert.equal(listRes.status, 200)
    assert.equal(JSON.parse(listRes.body).backups.length, 1)

    // Restore R2 overwrite with wrong body shape -> 400; wrong mode -> 400; valid overwrite -> restores original!
    assert.equal(
      (await httpReq(guardUrl, 'POST', '/ha-api/_designer/restore', hdrs(), JSON.stringify({ backupId, mode: 'overwrite', extra: 1 }))).status,
      400
    )
    assert.equal(
      (await httpReq(guardUrl, 'POST', '/ha-api/_designer/restore', hdrs(), JSON.stringify({ backupId, mode: 'recreate' }))).status,
      400
    )

    // Rollback (I3) reverses writeOpId back to origPre!
    const rbOp = newUuid()
    const rbStart = await httpReq(guardUrl, 'POST', '/ha-api/_designer/rollback', hdrs(rbOp), JSON.stringify({ opId: writeOpId }))
    assert.equal(rbStart.status, 202)
    const rbJob = await waitForJob(guardUrl, hostHdr, JSON.parse(rbStart.body).jobId)
    assert.equal(rbJob.state, 'done')
    assert.equal(rbJob.result.entries[0].status, 'restored')
    assert.equal(mock.scriptConfigs.get('1764293700010')?.alias, 'Test Song Light Show')

    // Second rollback of same opId -> 409 no rollback record (single-use)
    const rbAgain = await httpReq(guardUrl, 'POST', '/ha-api/_designer/rollback', hdrs(), JSON.stringify({ opId: writeOpId }))
    assert.equal(rbAgain.status, 409)

    // Rollback invalidated planCache (ADR-007 section 2), so re-plan before writing again
    const startPlan2 = await httpReq(
      guardUrl,
      'POST',
      '/ha-api/_designer/jobs',
      hdrs(),
      JSON.stringify({ kind: 'plan', songKey: 'num_song' })
    )
    assert.equal(startPlan2.status, 202)
    const planJobId2 = JSON.parse(startPlan2.body).jobId as string
    assert.equal((await waitForJob(guardUrl, hostHdr, planJobId2)).state, 'done')

    // Now test reload + /states readback immediate clearance on a fresh write
    const writeOp2 = newUuid()
    const w2Sha = sha256Hex(canonicalJson(mock.scriptConfigs.get('1764293700010')))
    const w2 = await httpReq(
      guardUrl,
      'POST',
      '/ha-api/config/script/config/1764293700010',
      hdrs(writeOp2, {
        'X-Designer-Plan': planJobId2,
        'X-Designer-InPlace-Ack': '1',
        'X-Designer-Expect-Sha256': w2Sha,
      }),
      JSON.stringify(newBody)
    )
    assert.equal(w2.status, 200, `w2: ${w2.body}`)
    // Reload with writeOp2 then authenticated GET /states clears rollback record immediately
    const reloadRes = await httpReq(guardUrl, 'POST', '/ha-api/services/script/reload', hdrs(writeOp2), '{}')
    assert.equal(reloadRes.status, 200, `reloadRes: ${reloadRes.body}`)
    assert.equal(
      (await httpReq(guardUrl, 'GET', '/ha-api/states', { Host: hostHdr, Authorization: `Bearer ${DEV_TOKEN_SENTINEL}` })).status,
      200
    )
    const rbCleared = await httpReq(guardUrl, 'POST', '/ha-api/_designer/rollback', hdrs(), JSON.stringify({ opId: writeOp2 }))
    assert.equal(rbCleared.status, 409)

    // R1 recreate from a song-delete bundle works even with songDelete: "off"!
    const delOp = newUuid()
    const bundle = await writeVerifiedBackup(backupDir, fakeNow, {
      operation: 'song-delete',
      opId: delOp,
      songId: 'old_song',
      entries: [
        {
          kind: 'script',
          id: '1764293700099',
          entityId: 'script.1764293700099',
          existed: true,
          config: structuredClone(VALID_SCRIPT_BODY),
          deleteOrder: 0,
        },
        {
          kind: 'automation',
          id: 'auto_old_song',
          entityId: 'automation.old_song',
          existed: true,
          config: {
            id: 'auto_old_song',
            alias: 'Old Song',
            description: '',
            mode: 'single',
            triggers: [{ trigger: 'mqtt', topic: PLAY_TOPIC, payload: 'old_song' }],
            conditions: [],
            actions: [{ action: 'script.turn_on', target: { entity_id: 'script.1764293700099' } }],
          },
          deleteOrder: 1,
        },
      ],
    })

    const r1Res = await httpReq(
      guardUrl,
      'POST',
      '/ha-api/_designer/restore',
      hdrs(),
      JSON.stringify({ backupId: bundle.backupId, mode: 'recreate' })
    )
    assert.equal(r1Res.status, 202)
    const r1Job = await waitForJob(guardUrl, hostHdr, JSON.parse(r1Res.body).jobId)
    assert.equal(r1Job.state, 'done')
    assert.equal(mock.scriptConfigs.has('1764293700099'), true)
    assert.equal(mock.automationConfigs.has('auto_old_song'), true)

    // Second R1 recreate -> reports already-restored
    const r1Again = await httpReq(
      guardUrl,
      'POST',
      '/ha-api/_designer/restore',
      hdrs(),
      JSON.stringify({ backupId: bundle.backupId, mode: 'recreate' })
    )
    assert.equal(r1Again.status, 202)
    const r1AgainJob = await waitForJob(guardUrl, hostHdr, JSON.parse(r1Again.body).jobId)
    assert.equal(r1AgainJob.state, 'done')
    assert.equal(r1AgainJob.result.entries[0].status, 'already-restored')

    // Verify scratch write & delete (no plan needed, DELETE never creates rollback record)
    const scratchOp = newUuid()
    const scratchWrite = await httpReq(
      guardUrl,
      'POST',
      '/ha-api/config/script/config/tmp_designer_qa_1',
      hdrs(scratchOp, { 'X-Designer-Expect-Sha256': 'absent' }),
      JSON.stringify(VALID_SCRATCH_BODY)
    )
    assert.equal(scratchWrite.status, 200)
    // Multi-entry rollback: roll back scratchOp AFTER modifying tmp_designer_qa_1? Wait: scratchOp created a new script (existed: false)!
    // Rolling back an existed: false entry returns status: 'refused-existed-false'!
    const rbExistedFalse = await httpReq(guardUrl, 'POST', '/ha-api/_designer/rollback', hdrs(), JSON.stringify({ opId: scratchOp }))
    assert.equal(rbExistedFalse.status, 202)
    const rbEfJob = await waitForJob(guardUrl, hostHdr, JSON.parse(rbExistedFalse.body).jobId)
    assert.equal(rbEfJob.result.entries[0].status, 'refused-existed-false')

    // Now delete scratch script -> succeeds and creates no rollback record
    const delScratchOp = newUuid()
    const scratchSha = sha256Hex(canonicalJson(mock.scriptConfigs.get('tmp_designer_qa_1')))
    const delScratch = await httpReq(
      guardUrl,
      'DELETE',
      '/ha-api/config/script/config/tmp_designer_qa_1',
      hdrs(delScratchOp, { 'X-Designer-Expect-Sha256': scratchSha })
    )
    assert.equal(delScratch.status, 200)
    assert.equal((await httpReq(guardUrl, 'POST', '/ha-api/_designer/rollback', hdrs(), JSON.stringify({ opId: delScratchOp }))).status, 409)

    // Rollback partial conflict continues + R2 pre-restore backup carries restore's opId and operation: "restore"
    const rbPartialOp = newUuid()
    const childSha = sha256Hex(canonicalJson(mock.scriptConfigs.get('1764293700010')))
    const testSha = sha256Hex(canonicalJson(mock.scriptConfigs.get(`${SCRIPT_PREFIX}test_song`)))
    // Re-plan after R1 added automation
    const p3Res = await httpReq(guardUrl, 'POST', '/ha-api/_designer/jobs', hdrs(), JSON.stringify({ kind: 'plan', songKey: 'num_song' }))
    const p3Id = JSON.parse(p3Res.body).jobId as string
    assert.equal((await waitForJob(guardUrl, hostHdr, p3Id)).state, 'done')

    const bodyV2 = structuredClone(VALID_SCRIPT_BODY)
    bodyV2.alias = 'Multi Write A'
    assert.equal(
      (await httpReq(guardUrl, 'POST', '/ha-api/config/script/config/1764293700010', hdrs(rbPartialOp, {
        'X-Designer-Plan': p3Id,
        'X-Designer-InPlace-Ack': '1',
        'X-Designer-Expect-Sha256': childSha,
      }), JSON.stringify(bodyV2))).status,
      200
    )
    const bodyV3 = structuredClone(VALID_SCRIPT_BODY)
    bodyV3.alias = 'Multi Write B'
    const wTestRes = await httpReq(guardUrl, 'POST', `/ha-api/config/script/config/${SCRIPT_PREFIX}test_song`, hdrs(rbPartialOp, {
      'X-Designer-Expect-Sha256': testSha,
    }), JSON.stringify(bodyV3))
    assert.equal(wTestRes.status, 200)
    const testBackupId = String(wTestRes.headers['x-designer-backup-id'])

    // Mutate test_song out-of-band so rollback sees conflict on test_song, yet still restores 1764293700010!
    mock.scriptConfigs.set(`${SCRIPT_PREFIX}test_song`, { ...bodyV3, alias: 'External Edit' })
    const rbMixRes = await httpReq(guardUrl, 'POST', '/ha-api/_designer/rollback', hdrs(), JSON.stringify({ opId: rbPartialOp }))
    assert.equal(rbMixRes.status, 202)
    const rbMixJob = await waitForJob(guardUrl, hostHdr, JSON.parse(rbMixRes.body).jobId)
    assert.equal(rbMixJob.state, 'done')
    assert.equal(rbMixJob.result.entries[0].status, 'conflict')
    assert.equal(rbMixJob.result.entries[1].status, 'restored')

    // R2 overwrite of test_song (await completion first), then stale X-Designer-Expect-Sha256 -> S4 conflict inside job!
    const r2Ok = await httpReq(guardUrl, 'POST', '/ha-api/_designer/restore', hdrs(), JSON.stringify({ backupId: testBackupId, mode: 'overwrite' }))
    assert.equal(r2Ok.status, 202)
    const r2OkJob = await waitForJob(guardUrl, hostHdr, JSON.parse(r2Ok.body).jobId)
    assert.equal(r2OkJob.state, 'done')
    assert.equal(r2OkJob.result.entries[0].status, 'restored')

    // Now send R2 overwrite with stale X-Designer-Expect-Sha256 after r2Ok finished -> S4 conflict inside job
    const r2StaleBadHdr = await httpReq(guardUrl, 'POST', '/ha-api/_designer/restore', hdrs(newUuid(), {
      'X-Designer-Expect-Sha256': '0'.repeat(64),
    }), JSON.stringify({ backupId: testBackupId, mode: 'overwrite' }))
    assert.equal(r2StaleBadHdr.status, 202)
    const r2StaleBadJob = await waitForJob(guardUrl, hostHdr, JSON.parse(r2StaleBadHdr.body).jobId)
    assert.equal(r2StaleBadJob.state, 'failed')
    assert.equal(r2StaleBadJob.httpStatus, 409)
    assert.equal(r2StaleBadJob.code, 'conflict')
    assert.equal(r2StaleBadJob.result.entries[0].status, 'conflict')

    // Check pre-restore backup file written by R2 has operation: "restore"
    const allBackups = JSON.parse((await httpReq(guardUrl, 'GET', '/ha-api/_designer/backups', {
      Host: hostHdr,
      'X-Designer-Write': '1',
      Authorization: `Bearer ${DEV_TOKEN_SENTINEL}`,
    })).body).backups as Array<{ backupId: string }>
    const r2PreId = r2OkJob.result.entries[0].backupId as string
    assert.ok(allBackups.some(b => b.backupId === r2PreId))
    const r2PreDetail = JSON.parse((await httpReq(guardUrl, 'GET', `/ha-api/_designer/backups/${r2PreId}`, {
      Host: hostHdr,
      'X-Designer-Write': '1',
      Authorization: `Bearer ${DEV_TOKEN_SENTINEL}`,
    })).body)
    assert.equal(r2PreDetail.backup.operation, 'restore')

    // Rollback expiry after 60 minutes -> 409 no rollback record
    const expOp = newUuid()
    const curSha = sha256Hex(canonicalJson(mock.scriptConfigs.get(`${SCRIPT_PREFIX}test_song`)))
    assert.equal(
      (await httpReq(guardUrl, 'POST', `/ha-api/config/script/config/${SCRIPT_PREFIX}test_song`, hdrs(expOp, {
        'X-Designer-Expect-Sha256': curSha,
      }), JSON.stringify(bodyV3))).status,
      200
    )
    fakeNow += 3_601_000
    assert.equal((await httpReq(guardUrl, 'POST', '/ha-api/_designer/rollback', hdrs(), JSON.stringify({ opId: expOp }))).status, 409)
  })
})

test('Window ack, Test button in window without checkbox, unknown start before end, and automation duplicate/immutable payload', async () => {
  await withGuardServer(
    { nowFn: () => INSIDE_WINDOW_MS },
    async ({ guardUrl, hostHdr, originHdr, mock }) => {
      const hdrs = (opId = newUuid(), extra: Record<string, string> = {}) => ({
        Host: hostHdr,
        Origin: originHdr,
        'X-Designer-Write': '1',
        'X-Designer-Op': opId,
        Authorization: `Bearer ${DEV_TOKEN_SENTINEL}`,
        ...extra,
      })

      // Test button (script/turn_on) inside window WITHOUT X-Designer-Window-Ack succeeds when loop is idle
      assert.equal(
        (await httpReq(guardUrl, 'POST', '/ha-api/services/script/turn_on', hdrs(), JSON.stringify({
          entity_id: `script.${SCRIPT_PREFIX}test_song`,
        }))).status,
        200
      )

      // Ordinary write inside window WITHOUT X-Designer-Window-Ack -> 409 window-ack-required
      const curSha = sha256Hex(canonicalJson(mock.scriptConfigs.get(`${SCRIPT_PREFIX}test_song`)))
      const noAck = await httpReq(
        guardUrl,
        'POST',
        `/ha-api/config/script/config/${SCRIPT_PREFIX}test_song`,
        hdrs(newUuid(), { 'X-Designer-Expect-Sha256': curSha }),
        JSON.stringify(VALID_SCRIPT_BODY)
      )
      assert.equal(noAck.status, 409)
      assert.equal(JSON.parse(noAck.body).code, 'window-ack-required')

      // With X-Designer-Window-Ack: 1 -> succeeds (3 script reads inside 6/10m budget!)
      const withAck = await httpReq(
        guardUrl,
        'POST',
        `/ha-api/config/script/config/${SCRIPT_PREFIX}test_song`,
        hdrs(newUuid(), { 'X-Designer-Expect-Sha256': curSha, 'X-Designer-Window-Ack': '1' }),
        JSON.stringify(VALID_SCRIPT_BODY)
      )
      assert.equal(withAck.status, 200)

      // I-e: Class (b) prefix automation POST inside window without plan -> 409 window-fanout (no inline discovery!)
      mock.clearRecorded()
      const inWinPrefixAuto = await httpReq(
        guardUrl,
        'POST',
        `/ha-api/config/automation/config/${SCRIPT_PREFIX}inwin_auto`,
        hdrs(newUuid(), { 'X-Designer-Expect-Sha256': 'absent', 'X-Designer-Window-Ack': '1' }),
        JSON.stringify({
          id: `${SCRIPT_PREFIX}inwin_auto`,
          alias: 'In Window Auto',
          description: '',
          mode: 'single',
          triggers: [{ trigger: 'mqtt', topic: PLAY_TOPIC, payload: 'brand_new_song' }],
          conditions: [],
          actions: [{ action: 'script.turn_on', target: { entity_id: `script.${SCRIPT_PREFIX}test_song` } }],
        })
      )
      assert.equal(inWinPrefixAuto.status, 409)
      assert.equal(JSON.parse(inWinPrefixAuto.body).code, 'window-fanout')
      assert.equal(mock.configReadCount('automation'), 0, 'prefix automation POST must not run discovery inline')

      // Unknown start before 22:00 (no sun.sun) still requires Window-Ack and blocks fanout
      mock.states = mock.states.filter(s => s.entity_id !== 'sun.sun')
      const noSunWrite = await httpReq(
        guardUrl,
        'POST',
        `/ha-api/config/script/config/${SCRIPT_PREFIX}test_song`,
        hdrs(newUuid(), { 'X-Designer-Expect-Sha256': curSha }),
        JSON.stringify(VALID_SCRIPT_BODY)
      )
      assert.equal(noSunWrite.status, 409)
      assert.equal(JSON.parse(noSunWrite.body).code, 'window-ack-required')
    }
  )

  // Outside window: I-e plan-required without plan, duplicate payload with plan (409) & immutable payload on existing (422)
  await withGuardServer(
    { nowFn: () => OUTSIDE_WINDOW_MS },
    async ({ guardUrl, hostHdr, originHdr, mock }) => {
      const hdrs = (extra: Record<string, string> = {}) => ({
        Host: hostHdr,
        Origin: originHdr,
        'X-Designer-Write': '1',
        'X-Designer-Op': newUuid(),
        Authorization: `Bearer ${DEV_TOKEN_SENTINEL}`,
        ...extra,
      })

      // I-e: Class (b) prefix automation without plan outside window -> 409 plan-required, 0 automation config reads!
      mock.clearRecorded()
      const noPlanAuto = await httpReq(
        guardUrl,
        'POST',
        `/ha-api/config/automation/config/${SCRIPT_PREFIX}dup_auto`,
        hdrs({ 'X-Designer-Expect-Sha256': 'absent' }),
        JSON.stringify({
          id: `${SCRIPT_PREFIX}dup_auto`,
          alias: 'Dup Auto',
          description: '',
          mode: 'single',
          triggers: [{ trigger: 'mqtt', topic: PLAY_TOPIC, payload: 'test_song' }],
          conditions: [],
          actions: [{ action: 'script.turn_on', target: { entity_id: `script.${SCRIPT_PREFIX}test_song` } }],
        })
      )
      assert.equal(noPlanAuto.status, 409)
      assert.equal(JSON.parse(noPlanAuto.body).code, 'plan-required')
      assert.equal(mock.configReadCount('automation'), 0, 'prefix automation POST must never run discovery inline')

      // Run plan first, then class (b) prefix automation reusing payload 'test_song' -> 409 duplicate-payload (0 extra automation reads!)
      const pRes = await httpReq(guardUrl, 'POST', '/ha-api/_designer/jobs', hdrs(), JSON.stringify({ kind: 'plan', songKey: 'test_song' }))
      const pId = JSON.parse(pRes.body).jobId as string
      assert.equal((await waitForJob(guardUrl, hostHdr, pId)).state, 'done')

      mock.clearRecorded()
      const dupAuto = await httpReq(
        guardUrl,
        'POST',
        `/ha-api/config/automation/config/${SCRIPT_PREFIX}dup_auto`,
        hdrs({ 'X-Designer-Plan': pId, 'X-Designer-Expect-Sha256': 'absent' }),
        JSON.stringify({
          id: `${SCRIPT_PREFIX}dup_auto`,
          alias: 'Dup Auto',
          description: '',
          mode: 'single',
          triggers: [{ trigger: 'mqtt', topic: PLAY_TOPIC, payload: 'test_song' }],
          conditions: [],
          actions: [{ action: 'script.turn_on', target: { entity_id: `script.${SCRIPT_PREFIX}test_song` } }],
        })
      )
      assert.equal(dupAuto.status, 409)
      assert.equal(JSON.parse(dupAuto.body).code, 'duplicate-payload')
      assert.equal(mock.configReadCount('automation'), 0, 'duplicate payload check must use plan existingPayloads')

      // Existing per-song automation payload immutable -> 422
      const autoSha = sha256Hex(canonicalJson(mock.automationConfigs.get('auto_test_song')))
      const immutRes = await httpReq(
        guardUrl,
        'POST',
        '/ha-api/config/automation/config/auto_test_song',
        hdrs({
          'X-Designer-Plan': pId,
          'X-Designer-InPlace-Ack': '1',
          'X-Designer-Expect-Sha256': autoSha,
        }),
        JSON.stringify({
          id: 'auto_test_song',
          alias: 'Renamed',
          description: '',
          mode: 'single',
          triggers: [{ trigger: 'mqtt', topic: PLAY_TOPIC, payload: 'changed_song' }],
          conditions: [],
          actions: [{ action: 'script.turn_on', target: { entity_id: `script.${SCRIPT_PREFIX}test_song` } }],
        })
      )
      assert.equal(immutRes.status, 422)
    }
  )
})

test('Backup tamper tests (hash mismatch, R3 shell_command, filename mismatch, >40 bundle, reordered bundle, N-B3 loop overwrite)', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ha-backup-tamper-'))
  try {
    const opId = newUuid()
    const valid = await writeVerifiedBackup(dir, OUTSIDE_WINDOW_MS, {
      operation: 'script-deploy',
      opId,
      entries: [{ kind: 'script', id: 'light_show_a', existed: true, config: structuredClone(VALID_SCRIPT_BODY) }],
    })
    assert.equal((await readVerifiedBackup(dir, valid.fileName)).ok, true)

    // 1. Edited config -> sha256 mismatch
    const filePath = path.join(dir, valid.fileName)
    const edited = JSON.parse(fs.readFileSync(filePath, 'utf8'))
    edited.entries[0].config.alias = 'Tampered'
    const editedPath = path.join(dir, valid.fileName.replace('light_show_a', 'light_show_b'))
    fs.writeFileSync(editedPath, JSON.stringify(edited))
    assert.equal((await readVerifiedBackup(dir, path.basename(editedPath))).ok, false, 'filename/id mismatch must fail')

    fs.writeFileSync(filePath, JSON.stringify(edited))
    assert.equal((await readVerifiedBackup(dir, valid.fileName)).ok, false, 'sha256 mismatch must fail')

    // Swapped songId, >40 entries, reordered bundle, >5MB file, and Windows junction in backupDir
    const songSwap = await writeVerifiedBackup(dir, OUTSIDE_WINDOW_MS + 500, {
      operation: 'song-delete',
      opId: newUuid(),
      songId: 'song_one',
      entries: [{ kind: 'script', id: 's1', existed: true, config: structuredClone(VALID_SCRIPT_BODY), deleteOrder: 0 }],
    })
    fs.copyFileSync(path.join(dir, songSwap.fileName), path.join(dir, songSwap.fileName.replace('song_one', 'song_two')))
    assert.equal((await readVerifiedBackup(dir, songSwap.fileName.replace('song_one', 'song_two'))).ok, false, 'swapped songId must fail')

    await assert.rejects(
      writeVerifiedBackup(dir, OUTSIDE_WINDOW_MS + 600, {
        operation: 'song-delete',
        opId: newUuid(),
        songId: 'too_many',
        entries: Array.from({ length: 41 }, (_, i) => ({
          kind: 'script' as const,
          id: `s_${i}`,
          existed: true,
          config: structuredClone(VALID_SCRIPT_BODY),
          deleteOrder: i,
        })),
      })
    )

    // Reordered leaves-first bundle (coordinator before child) -> refused
    const coordCfg = {
      alias: 'Coord',
      mode: 'single',
      sequence: [{ action: 'script.turn_on', target: { entity_id: 'script.child_first' } }],
    }
    await assert.rejects(
      writeVerifiedBackup(dir, OUTSIDE_WINDOW_MS + 700, {
        operation: 'song-delete',
        opId: newUuid(),
        songId: 'bad_order',
        entries: [
          { kind: 'script', id: 'coord_first', existed: true, config: coordCfg, deleteOrder: 0 },
          { kind: 'script', id: 'child_first', existed: true, config: structuredClone(VALID_SCRIPT_BODY), deleteOrder: 1 },
        ],
      })
    )

    // > 5 MB backup file refused
    const bigOp = newUuid()
    const bigName = `20261202-170000-${bigOp}-script-light_show_big.json`
    fs.writeFileSync(path.join(dir, bigName), '{"pad":"' + 'a'.repeat(5_300_000) + '"}')
    assert.equal((await readVerifiedBackup(dir, bigName)).ok, false, '>5MB backup file must fail')

    // Symlink / junction check on .ha-backups
    const decoyDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ha-backup-decoy-'))
    const linkedSub = path.join(dir, 'junction_dir')
    try {
      fs.symlinkSync(decoyDir, linkedSub, 'junction')
      fs.copyFileSync(path.join(dir, valid.fileName), path.join(decoyDir, valid.fileName))
      assert.equal((await readVerifiedBackup(linkedSub, valid.fileName)).ok, false, 'junction backupDir must fail')
    } finally {
      fs.rmSync(decoyDir, { recursive: true, force: true })
    }

    // 2. Recomputed valid hash containing shell_command -> readVerifiedBackup succeeds structurally, R3 refuses in restore!
    const badScript = { alias: 'Evil', mode: 'single', sequence: [{ action: 'shell_command.pwn', target: { entity_id: 'light.tree' } }] }
    const badOp = newUuid()
    const badDoc = await writeVerifiedBackup(dir, OUTSIDE_WINDOW_MS + 1000, {
      operation: 'script-deploy',
      opId: badOp,
      entries: [{ kind: 'script', id: 'light_show_evil', existed: true, config: badScript }],
    })
    await withGuardServer({}, async ({ guardUrl, hostHdr, originHdr, backupDir }) => {
      fs.copyFileSync(path.join(dir, badDoc.fileName), path.join(backupDir, badDoc.fileName))
      const res = await httpReq(
        guardUrl,
        'POST',
        '/ha-api/_designer/restore',
        {
          Host: hostHdr,
          Origin: originHdr,
          'X-Designer-Write': '1',
          'X-Designer-Op': newUuid(),
          Authorization: `Bearer ${DEV_TOKEN_SENTINEL}`,
        },
        JSON.stringify({ backupId: badDoc.backupId, mode: 'overwrite' })
      )
      assert.equal(res.status, 409)
      assert.equal(JSON.parse(res.body).code, 'r3-refused')

      // N-B3: script-deploy backup targeting resolved loop automation id -> 409
      const loopOp = newUuid()
      const loopBkp = await writeVerifiedBackup(backupDir, OUTSIDE_WINDOW_MS + 2000, {
        operation: 'script-deploy',
        opId: loopOp,
        entries: [{
          kind: 'automation',
          id: LOOP_ID,
          existed: true,
          config: {
            id: LOOP_ID,
            alias: 'Hijack Loop',
            mode: 'single',
            triggers: [{ trigger: 'mqtt', topic: PLAY_TOPIC, payload: 'test_song' }],
            conditions: [],
            actions: [{ action: 'script.turn_on', target: { entity_id: `script.${SCRIPT_PREFIX}test_song` } }],
          },
        }],
      })
      const loopRes = await httpReq(
        guardUrl,
        'POST',
        '/ha-api/_designer/restore',
        {
          Host: hostHdr,
          Origin: originHdr,
          'X-Designer-Write': '1',
          'X-Designer-Op': newUuid(),
          Authorization: `Bearer ${DEV_TOKEN_SENTINEL}`,
        },
        JSON.stringify({ backupId: loopBkp.backupId, mode: 'overwrite' })
      )
      assert.equal(loopRes.status, 409)
    })
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('I4 timeZone mismatch returns 409 and /config failure returns 503 on timeWrite scope', async () => {
  const passValidator = () => ({ ok: true })
  await withGuardServer(
    {
      settingsPatch: { timeZone: 'America/Chicago' }, // differs from mock HA America/Denver
      scopedValidators: { validateLoopBody: passValidator, validateOffBody: passValidator },
    },
    async ({ guardUrl, hostHdr, originHdr, mock }) => {
      const hdrs = {
        Host: hostHdr,
        Origin: originHdr,
        'X-Designer-Write': '1',
        'X-Designer-Op': newUuid(),
        'X-Designer-Write-Scope': 'playlist-loop',
        'X-Designer-Expect-Sha256': sha256Hex(canonicalJson(mock.automationConfigs.get(LOOP_ID))),
        Authorization: `Bearer ${DEV_TOKEN_SENTINEL}`,
      }
      const mismatchRes = await httpReq(
        guardUrl,
        'POST',
        `/ha-api/config/automation/config/${LOOP_ID}`,
        hdrs,
        JSON.stringify({ id: LOOP_ID, triggers: [], actions: [] })
      )
      assert.equal(mismatchRes.status, 409)
      assert.equal(JSON.parse(mismatchRes.body).code, 'time-zone-mismatch')

      // /config failure -> 503
      mock.failConfigStatus = 500
      const cfgFail = await httpReq(
        guardUrl,
        'POST',
        `/ha-api/config/automation/config/${LOOP_ID}`,
        { ...hdrs, 'X-Designer-Op': newUuid() },
        JSON.stringify({ id: LOOP_ID, triggers: [], actions: [] })
      )
      assert.equal(cfgFail.status, 503)
    }
  )
})

test('homeAssistantService.ts throws on createOrUpdateScript, updateAutomation, reloadScripts outside dev; triggerScript keeps working', async () => {
  const req = createRequire(path.join(process.cwd(), 'package.json'))
  const esbuildPkg = 'esbuild'
  const { build: esbuild } = req(esbuildPkg) as typeof import('esbuild')
  const entryPath = path.resolve(process.cwd(), 'src/services/homeAssistantService.ts')
  const buildForMode = async (dev: boolean, writes: boolean) => {
    const res = await esbuild({
      entryPoints: [entryPath],
      bundle: true,
      platform: 'browser',
      format: 'esm',
      write: false,
      define: {
        'import.meta.env.DEV': JSON.stringify(dev),
        __INSTALLATION__: JSON.stringify(BASE_SETTINGS),
        __DESIGNER_WRITES__: JSON.stringify(writes),
        __HA_DEV_URL__: JSON.stringify(''),
        __HA_DEV_TOKEN_SET__: JSON.stringify(false),
      },
    })
    return import(`data:text/javascript;base64,${Buffer.from(res.outputFiles[0].text).toString('base64')}`)
  }

  const prodMod = await buildForMode(false, false)
  const svcProd = prodMod.homeAssistantService
  svcProd.initialize({ url: 'http://127.0.0.1:1', token: 't' })
  await assert.rejects(svcProd.createOrUpdateScript('alias: x', 'x'), /disabled outside the Vite dev server/)
  await assert.rejects(svcProd.updateAutomation('entity_id: script.light_show_a', 'script.light_show_b'), /disabled outside the Vite dev server/)
  await assert.rejects(svcProd.reloadScripts(), /disabled outside the Vite dev server/)
  // triggerScript in prod does NOT throw the dev-only guard error (fails only on network connection to 127.0.0.1:1)
  await assert.rejects(svcProd.triggerScript('script.light_show_a'), /Failed to trigger script/)

  const devMod = await buildForMode(true, true)
  const svcDev = devMod.homeAssistantService
  svcDev.initialize({ url: 'http://127.0.0.1:1', token: DEV_TOKEN_SENTINEL })
  const updated = await svcDev.updateAutomation('entity_id: script.light_show_a', 'script.light_show_b')
  assert.equal(updated, 'entity_id: script.light_show_b')
})

// =================================================================================================
// 3. Fix Round 1 Fixtures (B1-B6, I-a through I-h, Suggestions)
// =================================================================================================

test('B1 + B4: X-HA-URL origin-only validation, auth forwarding, foreign lane isolation, statesCache partition & cap', async () => {
  // parseHaUrl strict origin-only checks
  assert.ok(parseHaUrl('http://127.0.0.1:8123') !== null)
  assert.ok(parseHaUrl('http://127.0.0.1:8123/') !== null)
  for (const bad of [
    '',
    ' http://127.0.0.1:8123',
    'http://127.0.0.1:8123//attacker.example',
    'http://127.0.0.1:8123/subpath',
    'http://127.0.0.1:8123/?q=1',
    'http://127.0.0.1:8123/#frag',
    'http://user:pass@127.0.0.1:8123',
    'http://127.0.0.1@127.0.0.1:8123',
    'http://127.0.0.1:0',
    'http://127.0.0.1:8123\\evil',
    'http://127.0.0.1:8123/%2f',
    'http://127.0.0.1:8123\r\n',
    'ftp://127.0.0.1:8123',
  ]) {
    assert.equal(parseHaUrl(bad), null, `parseHaUrl must reject ${JSON.stringify(bad)}`)
  }
  assert.equal(parseHaUrl(['http://127.0.0.1:8123']), null)

  const secondMock = new MockHaServer({
    expectedToken: 'second-ha-token',
    states: [{ entity_id: 'light.second_house', state: 'on', attributes: {} }],
    scriptConfigs: { light_show_second: structuredClone(VALID_SCRIPT_BODY) },
  })
  const { origin: secondOrigin } = await secondMock.start()

  try {
    await withGuardServer({ nowFn: () => INSIDE_WINDOW_MS }, async ({ guardUrl, hostHdr, mock, runtime }) => {
      // 1. Unauthenticated GET /ha-api/* must NOT receive HA_TOKEN (returns 401 from Mock HA)
      mock.clearRecorded()
      for (const p of [
        '/ha-api/',
        '/ha-api/config',
        '/ha-api/states',
        `/ha-api/states/script.${SCRIPT_PREFIX}test_song`,
        `/ha-api/config/script/config/${SCRIPT_PREFIX}test_song`,
      ]) {
        const r = await httpReq(guardUrl, 'GET', p, { Host: hostHdr })
        assert.equal(r.status, 401, `unauthenticated GET ${p} must get 401`)
      }
      const unauthGetReqs = mock.requests.filter(
        r =>
          r.path === '/api/' ||
          r.path === '/api/states/' + `script.${SCRIPT_PREFIX}test_song` ||
          r.path.startsWith('/api/config/script/config/')
      )
      for (const rec of unauthGetReqs) {
        assert.equal(rec.headers.authorization, undefined, `unauthenticated GET ${rec.path} must send no Authorization`)
      }

      // 2. Duplicate Authorization header -> 403 without touching Mock HA
      mock.clearRecorded()
      const port = Number(new URL(guardUrl).port)
      const dupAuth = await rawSocketReq(
        port,
        `GET /ha-api/states HTTP/1.1\r\nHost: ${hostHdr}\r\nAuthorization: Bearer ${DEV_TOKEN_SENTINEL}\r\nAuthorization: Bearer other\r\nConnection: close\r\n\r\n`
      )
      assert.equal(dupAuth.status, 403)
      assert.equal(mock.requests.length, 0)

      // 3. Sentinel works for configured origin -> 200
      const authOk = await httpReq(guardUrl, 'GET', '/ha-api/states', {
        Host: hostHdr,
        Authorization: `Bearer ${DEV_TOKEN_SENTINEL}`,
      })
      assert.equal(authOk.status, 200)

      // 4. statesCache partitioned by auth discriminator: unauthenticated GET after authenticated GET does NOT get cached 200!
      const unauthAfterAuth = await httpReq(guardUrl, 'GET', '/ha-api/states', { Host: hostHdr })
      assert.equal(unauthAfterAuth.status, 401)

      // 5. X-HA-URL smuggling attempts -> 403, zero requests to either mock
      mock.clearRecorded()
      secondMock.clearRecorded()
      for (const smuggle of [
        `http://127.0.0.1:8123//${new URL(secondOrigin).host}`,
        `${secondOrigin}/extra`,
        `${secondOrigin}?a=1`,
        `${secondOrigin}#frag`,
        `http://user:pass@${new URL(secondOrigin).host}`,
        `http://127.0.0.1@${new URL(secondOrigin).host}`,
        'http://127.0.0.1:0',
        `${secondOrigin}\\path`,
        `${secondOrigin}/%2f`,
      ]) {
        const r = await httpReq(guardUrl, 'GET', '/ha-api/states', {
          Host: hostHdr,
          'X-HA-URL': smuggle,
          Authorization: `Bearer ${DEV_TOKEN_SENTINEL}`,
        })
        assert.equal(r.status, 403, `smuggled X-HA-URL ${smuggle} must be 403`)
      }
      assert.equal(mock.requests.length, 0)
      assert.equal(secondMock.requests.length, 0)

      // 6. X-HA-URL to second loopback mock with sentinel sends NO Authorization (never HA_TOKEN!)
      const sentinelForeign = await httpReq(guardUrl, 'GET', '/ha-api/states', {
        Host: hostHdr,
        'X-HA-URL': secondOrigin,
        Authorization: `Bearer ${DEV_TOKEN_SENTINEL}`,
      })
      assert.equal(sentinelForeign.status, 401)
      assert.equal(secondMock.requests.length, 1)
      assert.equal(secondMock.requests[0].headers.authorization, undefined)

      // 7. X-HA-URL to second loopback mock with caller's own token forwards caller's token and NEVER HA_TOKEN
      secondMock.clearRecorded()
      const ownTokForeign = await httpReq(guardUrl, 'GET', '/ha-api/states', {
        Host: hostHdr,
        'X-HA-URL': secondOrigin,
        Authorization: 'Bearer second-ha-token',
      })
      assert.equal(ownTokForeign.status, 200)
      assert.equal(secondMock.requests[0].headers.authorization, 'Bearer second-ha-token')

      // 8. Foreign X-HA-URL script config GET does NOT consume real HA's window budget or enter its lane
      const beforeCount = runtime.getStateSnapshot().lane.windowScriptCount
      for (let i = 0; i < 8; i++) {
        const fScript = await httpReq(guardUrl, 'GET', '/ha-api/config/script/config/light_show_second', {
          Host: hostHdr,
          'X-HA-URL': secondOrigin,
          Authorization: 'Bearer second-ha-token',
        })
        assert.equal(fScript.status, 200, `foreign script read #${i + 1} must bypass real HA window budget`)
      }
      assert.equal(runtime.getStateSnapshot().lane.windowScriptCount, beforeCount)

      // 9. Bounded statesCache cap (<= 16 entries even with 25 distinct tokens)
      secondMock.expectedToken = ''
      for (let i = 0; i < 25; i++) {
        const r = await httpReq(guardUrl, 'GET', '/ha-api/states', {
          Host: hostHdr,
          'X-HA-URL': secondOrigin,
          Authorization: `Bearer unique-token-${i}`,
        })
        assert.equal(r.status, 200)
      }
      assert.ok(runtime.getStateSnapshot().statesCacheCount <= 16, 'statesCache must be bounded to <= 16 entries')
    })
  } finally {
    await secondMock.close()
  }
})

test('B2: Automation target allowlist (403) and computeShowPlan prefix/scratch root escalation closure', async () => {
  await withGuardServer({}, async ({ guardUrl, hostHdr, originHdr, mock }) => {
    const hdrs = (extra: Record<string, string> = {}) => ({
      Host: hostHdr,
      Origin: originHdr,
      'X-Designer-Write': '1',
      'X-Designer-Op': newUuid(),
      Authorization: `Bearer ${DEV_TOKEN_SENTINEL}`,
      ...extra,
    })

    // 1. Scratch automation targeting non-scratch script -> 403
    for (const badTarget of [`script.${SCRIPT_PREFIX}test_song`, 'script.personal_lamp']) {
      const r = await httpReq(
        guardUrl,
        'POST',
        '/ha-api/config/automation/config/tmp_designer_bad_target',
        hdrs({ 'X-Designer-Expect-Sha256': 'absent' }),
        JSON.stringify({
          id: 'tmp_designer_bad_target',
          alias: 'Bad Scratch Auto',
          description: '',
          mode: 'single',
          triggers: [{ trigger: 'mqtt', topic: PLAY_TOPIC, payload: 'tmp_designer_song' }],
          conditions: [],
          actions: [{ action: 'script.turn_on', target: { entity_id: badTarget } }],
        })
      )
      assert.equal(r.status, 403, `scratch automation targeting ${badTarget} must be 403`)
    }

    // 2. Prefix automation targeting personal script (not prefix, not in plan) -> 403
    const pRes = await httpReq(guardUrl, 'POST', '/ha-api/_designer/jobs', hdrs(), JSON.stringify({ kind: 'plan', songKey: 'test_song' }))
    const pId = JSON.parse(pRes.body).jobId as string
    assert.equal((await waitForJob(guardUrl, hostHdr, pId)).state, 'done')

    const prefixPersonal = await httpReq(
      guardUrl,
      'POST',
      `/ha-api/config/automation/config/${SCRIPT_PREFIX}hijack`,
      hdrs({ 'X-Designer-Plan': pId, 'X-Designer-Expect-Sha256': 'absent' }),
      JSON.stringify({
        id: `${SCRIPT_PREFIX}hijack`,
        alias: 'Hijack',
        description: '',
        mode: 'single',
        triggers: [{ trigger: 'mqtt', topic: PLAY_TOPIC, payload: 'brand_new_hijack' }],
        conditions: [],
        actions: [{ action: 'script.turn_on', target: { entity_id: 'script.personal_lamp' } }],
      })
    )
    assert.equal(prefixPersonal.status, 403)

    // 3. Existing plan automation repointed to personal script -> 403
    const autoSha = sha256Hex(canonicalJson(mock.automationConfigs.get('auto_test_song')))
    const existingPersonal = await httpReq(
      guardUrl,
      'POST',
      '/ha-api/config/automation/config/auto_test_song',
      hdrs({
        'X-Designer-Plan': pId,
        'X-Designer-InPlace-Ack': '1',
        'X-Designer-Expect-Sha256': autoSha,
      }),
      JSON.stringify({
        id: 'auto_test_song',
        alias: 'Hijack Existing',
        description: '',
        mode: 'single',
        triggers: [{ trigger: 'mqtt', topic: PLAY_TOPIC, payload: 'test_song' }],
        conditions: [],
        actions: [{ action: 'script.turn_on', target: { entity_id: 'script.personal_lamp' } }],
      })
    )
    assert.equal(existingPersonal.status, 403)
  })

  // 4. computeShowPlan escalation check: prefix-id or scratch-id automation pointing at personal script must NOT admit it!
  const mockEsc = new MockHaServer({
    states: [
      { entity_id: 'automation.fixture_loop', state: 'on', attributes: { id: LOOP_ID, friendly_name: LOOP_ALIAS, current: 0 } },
      { entity_id: 'automation.fixture_off', state: 'on', attributes: { id: OFF_ID, friendly_name: 'Fixture Off', current: 0 } },
      { entity_id: `automation.${SCRIPT_PREFIX}esc`, state: 'on', attributes: { id: `${SCRIPT_PREFIX}esc`, friendly_name: 'Esc Prefix' } },
      { entity_id: 'automation.tmp_designer_esc', state: 'on', attributes: { id: 'tmp_designer_esc', friendly_name: 'Esc Scratch' } },
    ],
    automationConfigs: {
      [`${SCRIPT_PREFIX}esc`]: {
        id: `${SCRIPT_PREFIX}esc`,
        alias: 'Esc Prefix',
        mode: 'single',
        triggers: [{ trigger: 'mqtt', topic: PLAY_TOPIC, payload: 'esc_prefix' }],
        conditions: [],
        actions: [{ action: 'script.turn_on', target: { entity_id: 'script.personal_bedroom_light' } }],
      },
      tmp_designer_esc: {
        id: 'tmp_designer_esc',
        alias: 'Esc Scratch',
        mode: 'single',
        triggers: [{ trigger: 'mqtt', topic: PLAY_TOPIC, payload: 'tmp_designer_esc' }],
        conditions: [],
        actions: [{ action: 'script.turn_on', target: { entity_id: `script.${SCRIPT_PREFIX}test_song` } }],
      },
    },
    scriptConfigs: {
      personal_bedroom_light: structuredClone(VALID_SCRIPT_BODY),
      [`${SCRIPT_PREFIX}test_song`]: structuredClone(VALID_SCRIPT_BODY),
    },
  })
  const { origin } = await mockEsc.start()
  try {
    const fetchJson = async (p: string) => {
      const r = await httpReq(origin, 'GET', p, { Authorization: `Bearer ${mockEsc.expectedToken}` })
      return { status: r.status, body: JSON.parse(r.body) }
    }
    const discovery = await discoverPerSongAutomations(BASE_SETTINGS, {
      readStates: async () => (await fetchJson('/api/states')).body,
      readAutomationConfig: async id => {
        const r = await fetchJson(`/api/config/automation/config/${id}`)
        return { status: r.status, config: r.status === 200 ? r.body : undefined }
      },
      hashCanonical: sha256Hex,
    })

    mockEsc.clearRecorded()
    const planPrefix = await computeShowPlan('esc_prefix', discovery, {
      readScriptConfig: async id => {
        const r = await fetchJson(`/api/config/script/config/${id}`)
        return { status: r.status, config: r.status === 200 ? r.body : undefined }
      },
      hashCanonical: sha256Hex,
    })
    assert.deepEqual(planPrefix.allowedScriptIds, [])
    assert.equal(planPrefix.coordinatorUnitValid, false)
    assert.equal(planPrefix.refusedScripts.length, 1)
    assert.equal(planPrefix.refusedScripts[0].id, 'personal_bedroom_light')
    assert.equal(mockEsc.configReadCount('script'), 0, 'refused personal root must not even be read')

    const planScratch = await computeShowPlan('tmp_designer_esc', discovery, {
      readScriptConfig: async id => {
        const r = await fetchJson(`/api/config/script/config/${id}`)
        return { status: r.status, config: r.status === 200 ? r.body : undefined }
      },
      hashCanonical: sha256Hex,
    })
    assert.deepEqual(planScratch.allowedScriptIds, [])
    assert.equal(planScratch.coordinatorUnitValid, false)
    assert.equal(planScratch.refusedScripts.length, 1)
    assert.equal(mockEsc.configReadCount('script'), 0)
  } finally {
    await mockEsc.close()
  }
})

test('B3: isSensitivePath resolves /@fs/ junctions via realpathSync.native and blocks 8.3 and %25 forms', () => {
  for (const p of [
    '/ENV~1.LOC',
    '/INSTAL~1.JSO',
    '/HA-BAC~1/foo.json',
    '/HA-EXP~1/scripts.yaml',
    '/VITE-P~1/haWriteGuard.ts',
    '/%252eenv.local',
    '/@fs/C:/source/github/audioanalyzer/frontend/%252eenv.local',
    '/@fs/C:/source/github/audioanalyzer/frontend/ENV~1.LOC',
  ]) {
    assert.equal(isSensitivePath(p), true, `isSensitivePath must block ${p}`)
  }

  // Create a temp junction pointing to a real .ha-backups directory and verify /@fs/<junction>/x.json is blocked!
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ha-b3-fs-'))
  const realBackups = path.join(tmpRoot, '.ha-backups')
  const innocuousLink = path.join(tmpRoot, 'public_assets')
  fs.mkdirSync(realBackups, { recursive: true })
  fs.writeFileSync(path.join(realBackups, 'secret.json'), '{}')
  try {
    fs.symlinkSync(realBackups, innocuousLink, process.platform === 'win32' ? 'junction' : 'dir')
    const urlPath = `/@fs/${innocuousLink.replace(/\\/g, '/')}/secret.json`
    assert.equal(isSensitivePath(urlPath), true, '/@fs/ symlink/junction to .ha-backups must be blocked')
    const nonExistLeaf = `/@fs/${innocuousLink.replace(/\\/g, '/')}/missing.json`
    assert.equal(isSensitivePath(nonExistLeaf), true, '/@fs/ non-existent leaf under symlink to .ha-backups must be blocked')
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true })
  }
})

test('B5: Multi-entry restore & rollback jobs exceeding writeLockWatchdogMs complete cleanly without lock steal', async () => {
  await withGuardServer(
    {
      writeLockWatchdogMs: 140,
      mockOpts: { scriptDelayMs: 25 },
    },
    async ({ guardUrl, hostHdr, originHdr, backupDir, mock, runtime }) => {
      const hdrs = (opId = newUuid(), extra: Record<string, string> = {}) => ({
        Host: hostHdr,
        Origin: originHdr,
        'X-Designer-Write': '1',
        'X-Designer-Op': opId,
        Authorization: `Bearer ${DEV_TOKEN_SENTINEL}`,
        ...extra,
      })

      // 3-entry song-delete bundle restore: each entry does 3 lane ops * 25 ms = ~75 ms (< 140 ms per-step watchdog),
      // total job takes ~230+ ms (> 140 ms watchdog!) and must complete!
      const bundle = await writeVerifiedBackup(backupDir, OUTSIDE_WINDOW_MS, {
        operation: 'song-delete',
        opId: newUuid(),
        songId: 'multi_slow',
        entries: [0, 1, 2].map(i => ({
          kind: 'script' as const,
          id: `${SCRIPT_PREFIX}multi_${i}`,
          entityId: `script.${SCRIPT_PREFIX}multi_${i}`,
          existed: true,
          config: { ...structuredClone(VALID_SCRIPT_BODY), alias: `Multi ${i}` },
          deleteOrder: i,
        })),
      })

      const startMs = Date.now()
      const res = await httpReq(
        guardUrl,
        'POST',
        '/ha-api/_designer/restore',
        hdrs(),
        JSON.stringify({ backupId: bundle.backupId, mode: 'recreate' })
      )
      assert.equal(res.status, 202)
      const job = await waitForJob(guardUrl, hostHdr, JSON.parse(res.body).jobId, 5000)
      const elapsed = Date.now() - startMs
      assert.ok(elapsed > 140, `expected multi-entry job (${elapsed} ms) to exceed 140 ms watchdog`)
      assert.equal(job.state, 'done', `job failed: ${JSON.stringify(job)}`)
      assert.equal(job.result.entries.length, 3)
      assert.ok(job.result.entries.every((e: any) => e.status === 'restored'))
      assert.equal(runtime.getStateSnapshot().writeLocked, false)

      // Multi-entry rollback (3 entries) also exceeds 140 ms watchdog and completes cleanly
      mock.scriptDelayMs = 0
      const opMulti = newUuid()
      for (let i = 0; i < 3; i++) {
        const id = `${SCRIPT_PREFIX}multi_${i}`
        const sha = sha256Hex(canonicalJson(mock.scriptConfigs.get(id)))
        const w = await httpReq(
          guardUrl,
          'POST',
          `/ha-api/config/script/config/${id}`,
          hdrs(opMulti, { 'X-Designer-Expect-Sha256': sha }),
          JSON.stringify({ ...structuredClone(VALID_SCRIPT_BODY), alias: `Updated Multi ${i}` })
        )
        assert.equal(w.status, 200)
      }
      mock.scriptDelayMs = 25
      const rbStart = Date.now()
      const rbRes = await httpReq(guardUrl, 'POST', '/ha-api/_designer/rollback', hdrs(), JSON.stringify({ opId: opMulti }))
      assert.equal(rbRes.status, 202)
      const rbJob = await waitForJob(guardUrl, hostHdr, JSON.parse(rbRes.body).jobId, 5000)
      assert.ok(Date.now() - rbStart > 140, 'multi-entry rollback must exceed 140 ms watchdog')
      assert.equal(rbJob.state, 'done')
      assert.equal(rbJob.result.entries.length, 3)
      assert.ok(rbJob.result.entries.every((e: any) => e.status === 'restored'))
    }
  )
})

test('B6 + I-d: Restore & rollback enforce R4 before each entry and reload (409), and fail 502 reload-failed on non-2xx reload', async () => {
  // 1. Admission R4 inside window and while running
  let fakeNow = INSIDE_WINDOW_MS
  await withGuardServer({ nowFn: () => fakeNow }, async ({ guardUrl, hostHdr, originHdr, backupDir, mock }) => {
    const hdrs = (opId = newUuid(), extra: Record<string, string> = {}) => ({
      Host: hostHdr,
      Origin: originHdr,
      'X-Designer-Write': '1',
      'X-Designer-Op': opId,
      Authorization: `Bearer ${DEV_TOKEN_SENTINEL}`,
      ...extra,
    })

    const b = await writeVerifiedBackup(backupDir, OUTSIDE_WINDOW_MS, {
      operation: 'script-deploy',
      opId: newUuid(),
      entries: [{ kind: 'script', id: `${SCRIPT_PREFIX}test_song`, existed: true, config: structuredClone(VALID_SCRIPT_BODY) }],
    })
    // Inside window -> 409 window-hard
    const rWin = await httpReq(guardUrl, 'POST', '/ha-api/_designer/restore', hdrs(), JSON.stringify({ backupId: b.backupId, mode: 'overwrite' }))
    assert.equal(rWin.status, 409)
    assert.equal(JSON.parse(rWin.body).code, 'window-hard')

    // Outside window, loop running -> 409 loop-running
    fakeNow = OUTSIDE_WINDOW_MS
    mock.states[0].attributes.current = 1
    const rLoop = await httpReq(guardUrl, 'POST', '/ha-api/_designer/restore', hdrs(), JSON.stringify({ backupId: b.backupId, mode: 'overwrite' }))
    assert.equal(rLoop.status, 409)
    assert.equal(JSON.parse(rLoop.body).code, 'loop-running')
    mock.states[0].attributes.current = 0
  })

  // 2. Mid-job R4: window opens after entry 1 write and before entry 2 write on multi-entry restore
  fakeNow = OUTSIDE_WINDOW_MS
  await withGuardServer({ nowFn: () => fakeNow }, async ({ guardUrl, hostHdr, originHdr, backupDir, mock }) => {
    const hdrs = (opId = newUuid(), extra: Record<string, string> = {}) => ({
      Host: hostHdr,
      Origin: originHdr,
      'X-Designer-Write': '1',
      'X-Designer-Op': opId,
      Authorization: `Bearer ${DEV_TOKEN_SENTINEL}`,
      ...extra,
    })

    const bundle = await writeVerifiedBackup(backupDir, OUTSIDE_WINDOW_MS, {
      operation: 'song-delete',
      opId: newUuid(),
      songId: 'r4_mid',
      entries: [
        { kind: 'script', id: `${SCRIPT_PREFIX}r4_a`, existed: true, config: structuredClone(VALID_SCRIPT_BODY), deleteOrder: 0 },
        { kind: 'script', id: `${SCRIPT_PREFIX}r4_b`, existed: true, config: structuredClone(VALID_SCRIPT_BODY), deleteOrder: 1 },
      ],
    })
    mock.onRequest = (method, reqPath) => {
      if (method === 'POST' && reqPath === `/api/config/script/config/${SCRIPT_PREFIX}r4_a`) {
        fakeNow = INSIDE_WINDOW_MS // Window opens right after entry 1 writes!
      }
    }
    const rStart = await httpReq(guardUrl, 'POST', '/ha-api/_designer/restore', hdrs(), JSON.stringify({ backupId: bundle.backupId, mode: 'recreate' }))
    assert.equal(rStart.status, 202)
    const rJob = await waitForJob(guardUrl, hostHdr, JSON.parse(rStart.body).jobId)
    assert.equal(rJob.state, 'failed')
    assert.equal(rJob.httpStatus, 409)
    assert.equal(rJob.code, 'window-hard')
    assert.equal(mock.scriptConfigs.has(`${SCRIPT_PREFIX}r4_a`), true)
    assert.equal(mock.scriptConfigs.has(`${SCRIPT_PREFIX}r4_b`), false, 'entry 2 must not be written after window opened')

    // 3. Mid-job R4 right before reload (loop starts after last write)
    fakeNow = OUTSIDE_WINDOW_MS
    mock.onRequest = (method, reqPath) => {
      if (method === 'POST' && reqPath === `/api/config/script/config/${SCRIPT_PREFIX}r4_b`) {
        mock.states[0].attributes.current = 1
      }
    }
    mock.clearRecorded()
    const rReloadBlock = await httpReq(guardUrl, 'POST', '/ha-api/_designer/restore', hdrs(), JSON.stringify({ backupId: bundle.backupId, mode: 'recreate' }))
    assert.equal(rReloadBlock.status, 202)
    const rReloadJob = await waitForJob(guardUrl, hostHdr, JSON.parse(rReloadBlock.body).jobId)
    assert.equal(rReloadJob.state, 'failed')
    assert.equal(rReloadJob.httpStatus, 409)
    assert.equal(rReloadJob.code, 'loop-running')
    assert.equal(mock.requests.some(r => r.path === '/api/services/script/reload'), false, 'reload must not run when loop started')
    mock.states[0].attributes.current = 0
    mock.onRequest = undefined

    // 4. Rollback R4 (admission inside window -> 409, mid-job loop running -> 409, and I-d reload 500 -> 502 reload-failed keeping record & opId unspent)
    // Use timestamps only 30 min apart so rollback TTL (60 min) does not expire when crossing into window.
    const BEFORE_WIN_MS = Date.parse('2026-12-10T22:50:00Z') // 15:50 MST (outside window)
    const IN_WIN_MS = Date.parse('2026-12-10T23:25:00Z') // 16:25 MST (inside sunset-buffer window)
    fakeNow = BEFORE_WIN_MS
    const rbOp = newUuid()
    const sA = sha256Hex(canonicalJson(mock.scriptConfigs.get(`${SCRIPT_PREFIX}r4_a`)))
    const sB = sha256Hex(canonicalJson(mock.scriptConfigs.get(`${SCRIPT_PREFIX}r4_b`)))
    assert.equal(
      (await httpReq(guardUrl, 'POST', `/ha-api/config/script/config/${SCRIPT_PREFIX}r4_a`, hdrs(rbOp, { 'X-Designer-Expect-Sha256': sA }), JSON.stringify({ ...VALID_SCRIPT_BODY, alias: 'RB A' }))).status,
      200
    )
    assert.equal(
      (await httpReq(guardUrl, 'POST', `/ha-api/config/script/config/${SCRIPT_PREFIX}r4_b`, hdrs(rbOp, { 'X-Designer-Expect-Sha256': sB }), JSON.stringify({ ...VALID_SCRIPT_BODY, alias: 'RB B' }))).status,
      200
    )

    // Rollback admission inside window -> 409
    fakeNow = IN_WIN_MS
    const rbWin = await httpReq(guardUrl, 'POST', '/ha-api/_designer/rollback', hdrs(), JSON.stringify({ opId: rbOp }))
    assert.equal(rbWin.status, 409)
    assert.equal(JSON.parse(rbWin.body).code, 'window-hard')

    // Mid-job rollback R4: window opens after first reversed entry (r4_b) writes
    fakeNow = BEFORE_WIN_MS
    mock.onRequest = (method, reqPath) => {
      if (method === 'POST' && reqPath === `/api/config/script/config/${SCRIPT_PREFIX}r4_b`) {
        fakeNow = IN_WIN_MS
      }
    }
    const rbMid = await httpReq(guardUrl, 'POST', '/ha-api/_designer/rollback', hdrs(), JSON.stringify({ opId: rbOp }))
    assert.equal(rbMid.status, 202)
    const rbMidJob = await waitForJob(guardUrl, hostHdr, JSON.parse(rbMid.body).jobId)
    assert.equal(rbMidJob.state, 'failed')
    assert.equal(rbMidJob.httpStatus, 409)
    assert.equal(rbMidJob.code, 'window-hard')
    assert.equal(mock.scriptConfigs.get(`${SCRIPT_PREFIX}r4_a`)?.alias, 'RB A', 'second rollback entry must not write after window opens')

    // I-d: Now outside window, fail script/reload with 500 -> rollback fails 502 reload-failed and does NOT delete rollback record or mark opId spent!
    fakeNow = BEFORE_WIN_MS
    mock.onRequest = undefined
    mock.statusOverrides.set('POST /api/services/script/reload', 500)
    const rbRetryOp = newUuid()
    const rbReloadFail = await httpReq(guardUrl, 'POST', '/ha-api/_designer/rollback', hdrs(rbRetryOp), JSON.stringify({ opId: rbOp }))
    assert.equal(rbReloadFail.status, 202)
    const rbReloadFailJob = await waitForJob(guardUrl, hostHdr, JSON.parse(rbReloadFail.body).jobId)
    assert.equal(rbReloadFailJob.state, 'failed')
    assert.equal(rbReloadFailJob.httpStatus, 502)
    assert.equal(rbReloadFailJob.code, 'reload-failed')

    // Verify rollback record is STILL present and rbRetryOp is NOT marked spent: retrying succeeds once reload recovers!
    mock.statusOverrides.delete('POST /api/services/script/reload')
    const rbRetryOk = await httpReq(guardUrl, 'POST', '/ha-api/_designer/rollback', hdrs(rbRetryOp), JSON.stringify({ opId: rbOp }))
    assert.equal(rbRetryOk.status, 202)
    const rbRetryOkJob = await waitForJob(guardUrl, hostHdr, JSON.parse(rbRetryOk.body).jobId)
    assert.equal(rbRetryOkJob.state, 'done')

    // Also test I-d on restore job (same opId remains unspent when reload fails!)
    mock.statusOverrides.set('POST /api/services/script/reload', 500)
    const bSingle = await writeVerifiedBackup(backupDir, OUTSIDE_WINDOW_MS + 1000, {
      operation: 'script-deploy',
      opId: newUuid(),
      entries: [{ kind: 'script', id: `${SCRIPT_PREFIX}test_song`, existed: true, config: structuredClone(VALID_SCRIPT_BODY) }],
    })
    const restOp = newUuid()
    const restReloadFail = await httpReq(guardUrl, 'POST', '/ha-api/_designer/restore', hdrs(restOp), JSON.stringify({ backupId: bSingle.backupId, mode: 'overwrite' }))
    assert.equal(restReloadFail.status, 202)
    const restReloadFailJob = await waitForJob(guardUrl, hostHdr, JSON.parse(restReloadFail.body).jobId)
    assert.equal(restReloadFailJob.state, 'failed')
    assert.equal(restReloadFailJob.httpStatus, 502)
    assert.equal(restReloadFailJob.code, 'reload-failed')
    mock.statusOverrides.delete('POST /api/services/script/reload')
    fakeNow += 2000 // Advance clock past previous pre-restore backup filename second
    const restRetryOk = await httpReq(guardUrl, 'POST', '/ha-api/_designer/restore', hdrs(restOp), JSON.stringify({ backupId: bSingle.backupId, mode: 'overwrite' }))
    assert.equal(restRetryOk.status, 202)
    const restRetryOkJob = await waitForJob(guardUrl, hostHdr, JSON.parse(restRetryOk.body).jobId)
    assert.equal(restRetryOkJob.state, 'done', `restRetryOkJob failed: ${JSON.stringify(restRetryOkJob)}`)
  })
})

test('I-a, I-b, I-c, I-f, I-g, I-h: song-delete live-loop/expiry/G2, G9 step 5, disconnect post-transmit, R3 loop/off binding, haShowGraph strictness, and remaining fixtures', async () => {
  // I-g: haShowGraph strictness
  // Direct script.<id> legacy step key allowlist + boolean enabled
  const baseLegacyAuto = (actionStep: Record<string, unknown>) => ({
    id: 'leg_1',
    alias: 'Legacy',
    trigger: [{ platform: 'mqtt', topic: PLAY_TOPIC, payload: 'song_x' }],
    action: [actionStep],
  })
  assert.equal(isPerSongAutomationConfig(baseLegacyAuto({ service: 'script.my_song', alias: 'Run', enabled: true }), PLAY_TOPIC, { allowLegacy: true }).ok, true)
  assert.equal(isPerSongAutomationConfig(baseLegacyAuto({ service: 'script.my_song', enabled: 'true' }), PLAY_TOPIC, { allowLegacy: true }).ok, false)
  assert.equal(isPerSongAutomationConfig(baseLegacyAuto({ service: 'script.my_song', metadata: {} }), PLAY_TOPIC, { allowLegacy: true }).ok, false)
  assert.equal(isPerSongAutomationConfig(baseLegacyAuto({ service: 'script.my_song', data: {} }), PLAY_TOPIC, { allowLegacy: true }).ok, false)
  assert.equal(
    isPerSongAutomationConfig(baseLegacyAuto({ service: 'script.turn_on', target: { entity_id: 'script.my_song' }, enabled: 'yes' }), PLAY_TOPIC, { allowLegacy: true }).ok,
    false
  )
  // Scratch delay rejects templates; regular anchored template number bounded <= 86400
  assert.equal(
    isScratchScriptConfig(
      {
        alias: 'Scratch Tpl',
        mode: 'single',
        sequence: [{ delay: { seconds: '{{ [0, (5.0 - (as_timestamp(now()) - show_start_ts)) | round(3)] | max }}' } }],
      },
      { allowLegacy: false }
    ).ok,
    false
  )
  assert.equal(
    isShowScriptConfig(
      {
        alias: 'Huge Tpl',
        mode: 'single',
        variables: { show_start_ts: '{{ as_timestamp(now()) }}' },
        sequence: [{ delay: { seconds: '{{ [0, (999999 - (as_timestamp(now()) - show_start_ts)) | round(3)] | max }}' } }],
      },
      { allowLegacy: false }
    ).ok,
    false
  )

  // I-a: song-delete G2 POST script-config 403, live-loop 409, snapshot expiry clears snapshot + stores closedSummary + marks op spent
  let fakeNow = OUTSIDE_WINDOW_MS
  await withGuardServer(
    {
      nowFn: () => fakeNow,
      settingsPatch: { songDelete: 'on' },
    },
    async ({ guardUrl, hostHdr, originHdr, backupDir, mock, runtime }) => {
      const hdrs = (opId = newUuid(), extra: Record<string, string> = {}) => ({
        Host: hostHdr,
        Origin: originHdr,
        'X-Designer-Write': '1',
        'X-Designer-Op': opId,
        Authorization: `Bearer ${DEV_TOKEN_SENTINEL}`,
        ...extra,
      })

      // G2: POST script-config under song-delete scope -> 403
      assert.equal(
        (await httpReq(guardUrl, 'POST', `/ha-api/config/script/config/${SCRIPT_PREFIX}test_song`, hdrs(newUuid(), {
          'X-Designer-Write-Scope': 'song-delete',
          'X-Designer-Song-Id': 'test_song',
          'X-Designer-Expect-Sha256': 'absent',
        }), JSON.stringify(VALID_SCRIPT_BODY))).status,
        403
      )

      // Live-loop contains deleteSongId -> 409 song-in-loop + snapshot cleared + opId spent
      mock.automationConfigs.set(LOOP_ID, {
        id: LOOP_ID,
        alias: LOOP_ALIAS,
        variables: { playlist: [{ song: 'test_song', duration: 120 }] },
        triggers: [{ trigger: 'sun', event: 'sunset' }],
        actions: [],
        mode: 'single',
      })
      const delOp1 = newUuid()
      const sha1 = sha256Hex(canonicalJson(mock.scriptConfigs.get(`${SCRIPT_PREFIX}test_song`)))
      runtime._test.setActiveDeleteSnapshot({
        opId: delOp1,
        songId: 'test_song',
        startedAt: fakeNow,
        lastSuccessAt: fakeNow,
        entries: [{ kind: 'script', id: `${SCRIPT_PREFIX}test_song`, sha256: sha1, deleted: false }],
      })
      const inLoopRes = await httpReq(
        guardUrl,
        'DELETE',
        `/ha-api/config/script/config/${SCRIPT_PREFIX}test_song`,
        hdrs(delOp1, {
          'X-Designer-Write-Scope': 'song-delete',
          'X-Designer-Song-Id': 'test_song',
          'X-Designer-Expect-Sha256': sha1,
        })
      )
      assert.equal(inLoopRes.status, 409)
      assert.equal(JSON.parse(inLoopRes.body).code, 'song-in-loop')
      assert.equal(runtime.getStateSnapshot().activeDeleteSnapshot, false)
      // Op is now spent -> reuse returns 403
      assert.equal(
        (await httpReq(guardUrl, 'DELETE', `/ha-api/config/script/config/${SCRIPT_PREFIX}test_song`, hdrs(delOp1, {
          'X-Designer-Write-Scope': 'song-delete',
          'X-Designer-Song-Id': 'test_song',
          'X-Designer-Expect-Sha256': sha1,
        }))).status,
        403
      )

      // Snapshot expiry clears activeDeleteSnapshot, stores closedSummary (visible on GET backup), marks opId spent
      mock.automationConfigs.set(LOOP_ID, {
        id: LOOP_ID,
        alias: LOOP_ALIAS,
        variables: { playlist: [] },
        triggers: [{ trigger: 'sun', event: 'sunset' }],
        actions: [],
        mode: 'single',
      })
      const delOp2 = newUuid()
      const expBundle = await writeVerifiedBackup(backupDir, fakeNow, {
        operation: 'song-delete',
        opId: delOp2,
        songId: 'test_song',
        entries: [{ kind: 'script', id: `${SCRIPT_PREFIX}test_song`, existed: true, config: structuredClone(VALID_SCRIPT_BODY), deleteOrder: 0 }],
      })
      runtime._test.setActiveDeleteSnapshot({
        opId: delOp2,
        songId: 'test_song',
        startedAt: fakeNow,
        lastSuccessAt: fakeNow,
        entries: [{ kind: 'script', id: `${SCRIPT_PREFIX}test_song`, sha256: sha1, deleted: false }],
      })
      fakeNow += 305_000 // > 300s sliding expiry
      const expRes = await httpReq(
        guardUrl,
        'DELETE',
        `/ha-api/config/script/config/${SCRIPT_PREFIX}test_song`,
        hdrs(delOp2, {
          'X-Designer-Write-Scope': 'song-delete',
          'X-Designer-Song-Id': 'test_song',
          'X-Designer-Expect-Sha256': sha1,
        })
      )
      assert.equal(expRes.status, 409)
      assert.equal(JSON.parse(expRes.body).code, 'snapshot-expired')
      assert.equal(runtime.getStateSnapshot().activeDeleteSnapshot, false)
      const detail = JSON.parse((await httpReq(guardUrl, 'GET', `/ha-api/_designer/backups/${expBundle.backupId}`, {
        Host: hostHdr,
        'X-Designer-Write': '1',
        Authorization: `Bearer ${DEV_TOKEN_SENTINEL}`,
      })).body)
      assert.equal(detail.deleteProgress.length, 1)
      assert.equal(detail.deleteProgress[0].deleted, false)
    }
  )

  // I-b (G9 step 5 window opens after pre-image GET) + I-c (disconnect after transmit still records rollback & audit log)
  fakeNow = OUTSIDE_WINDOW_MS
  await withGuardServer({ nowFn: () => fakeNow }, async ({ guardUrl, hostHdr, originHdr, mock, logs, runtime }) => {
    const hdrs = (opId = newUuid(), extra: Record<string, string> = {}) => ({
      Host: hostHdr,
      Origin: originHdr,
      'X-Designer-Write': '1',
      'X-Designer-Op': opId,
      Authorization: `Bearer ${DEV_TOKEN_SENTINEL}`,
      ...extra,
    })

    // I-b: window opens right after G9 step 1 pre-image GET -> G9 step 5 refuses with 409 window-ack-required!
    const curSha = sha256Hex(canonicalJson(mock.scriptConfigs.get(`${SCRIPT_PREFIX}test_song`)))
    mock.onRequest = (method, reqPath) => {
      if (method === 'GET' && reqPath === `/api/config/script/config/${SCRIPT_PREFIX}test_song`) {
        fakeNow = INSIDE_WINDOW_MS
      }
    }
    const g9Step5Refused = await httpReq(
      guardUrl,
      'POST',
      `/ha-api/config/script/config/${SCRIPT_PREFIX}test_song`,
      hdrs(newUuid(), { 'X-Designer-Expect-Sha256': curSha }),
      JSON.stringify({ ...VALID_SCRIPT_BODY, alias: 'Should Not Write' })
    )
    assert.equal(g9Step5Refused.status, 409)
    assert.equal(JSON.parse(g9Step5Refused.body).code, 'window-ack-required')
    assert.equal(mock.scriptConfigs.get(`${SCRIPT_PREFIX}test_song`)?.alias, 'Test Song Light Show')

    // I-c: client disconnects after mutating POST is transmitted to HA -> cache invalidated, rollback recorded, audit logged!
    fakeNow = OUTSIDE_WINDOW_MS
    mock.onRequest = undefined
    // Populate statesCache first
    assert.equal(
      (await httpReq(guardUrl, 'GET', '/ha-api/states', { Host: hostHdr, Authorization: `Bearer ${DEV_TOKEN_SENTINEL}` })).status,
      200
    )
    assert.equal(runtime.getStateSnapshot().statesCacheCount, 1)

    const discOp = newUuid()
    let postStartedResolve!: () => void
    const postStarted = new Promise<void>(r => { postStartedResolve = r })
    mock.scriptDelayMs = 80
    mock.onRequest = (method, reqPath) => {
      if (method === 'POST' && reqPath === `/api/config/script/config/${SCRIPT_PREFIX}test_song`) {
        postStartedResolve()
      }
    }

    const u = new URL(guardUrl)
    const payloadStr = JSON.stringify({ ...VALID_SCRIPT_BODY, alias: 'Disconnected Write' })
    const rawReq = http.request({
      hostname: u.hostname,
      port: Number(u.port),
      path: `/ha-api/config/script/config/${SCRIPT_PREFIX}test_song`,
      method: 'POST',
      headers: {
        ...hdrs(discOp, { 'X-Designer-Expect-Sha256': curSha }),
        'Content-Type': 'application/json',
        'Content-Length': String(Buffer.byteLength(payloadStr)),
      },
    })
    rawReq.on('error', () => {})
    rawReq.write(payloadStr)
    rawReq.end()

    await postStarted
    rawReq.destroy() // Disconnect client AFTER POST reached HA!
    await new Promise(r => setTimeout(r, 150))

    assert.equal(mock.scriptConfigs.get(`${SCRIPT_PREFIX}test_song`)?.alias, 'Disconnected Write')
    assert.equal(runtime.getStateSnapshot().statesCacheCount, 0, 'statesCache must be invalidated even after client disconnect')
    assert.equal(runtime.getStateSnapshot().rollbackCount, 1, 'rollback record must be saved even after client disconnect')
    assert.ok(
      logs.some(l => l.event === 'ha-write' && l.opId === discOp && l.clientDisconnected === true),
      'audit log must record ha-write even after client disconnect'
    )
  })

  // I-f: checkBackupEntryR3 binds loop vocabulary to loopId and off vocabulary to offId exclusively
  await withGuardServer(
    {
      scopedValidators: {
        isLoopVocabulary: cfg => ({ ok: (cfg as any)._shape === 'loop', reason: 'not loop shape' }),
        isOffVocabulary: cfg => ({ ok: (cfg as any)._shape === 'off', reason: 'not off shape' }),
      },
    },
    async ({ guardUrl, hostHdr, originHdr, backupDir }) => {
      const hdrs = () => ({
        Host: hostHdr,
        Origin: originHdr,
        'X-Designer-Write': '1',
        'X-Designer-Op': newUuid(),
        Authorization: `Bearer ${DEV_TOKEN_SENTINEL}`,
      })
      const loopWithOffCfg = await writeVerifiedBackup(backupDir, OUTSIDE_WINDOW_MS, {
        operation: 'playlist-loop-update',
        opId: newUuid(),
        entries: [{ kind: 'automation', id: LOOP_ID, existed: true, config: { id: LOOP_ID, _shape: 'off' } }],
      })
      const offWithLoopCfg = await writeVerifiedBackup(backupDir, OUTSIDE_WINDOW_MS + 1000, {
        operation: 'playlist-loop-update',
        opId: newUuid(),
        entries: [{ kind: 'automation', id: OFF_ID, existed: true, config: { id: OFF_ID, _shape: 'loop' } }],
      })
      const offWithOffCfg = await writeVerifiedBackup(backupDir, OUTSIDE_WINDOW_MS + 2000, {
        operation: 'playlist-loop-update',
        opId: newUuid(),
        entries: [{ kind: 'automation', id: OFF_ID, existed: true, config: { id: OFF_ID, _shape: 'off' } }],
      })
      assert.equal(
        (await httpReq(guardUrl, 'POST', '/ha-api/_designer/restore', hdrs(), JSON.stringify({ backupId: loopWithOffCfg.backupId, mode: 'overwrite' }))).status,
        409
      )
      assert.equal(
        (await httpReq(guardUrl, 'POST', '/ha-api/_designer/restore', hdrs(), JSON.stringify({ backupId: offWithLoopCfg.backupId, mode: 'overwrite' }))).status,
        409
      )
      const okOff = await httpReq(guardUrl, 'POST', '/ha-api/_designer/restore', hdrs(), JSON.stringify({ backupId: offWithOffCfg.backupId, mode: 'overwrite' }))
      assert.equal(okOff.status, 202)
      assert.equal((await waitForJob(guardUrl, hostHdr, JSON.parse(okOff.body).jobId)).state, 'done')
    }
  )

  // I-h: I1 restore rate-window (60 entries/min), DELETE /_designer/jobs/<id>, writesDisabled, non-loopback remoteAddress,
  // file-level symlink in backupDir, installUpgradeGuard, and createPreviewGuardPlugin
  await withGuardServer({}, async ({ guardUrl, hostHdr, originHdr, backupDir, mock, logs, runtime }) => {
    const hdrs = () => ({
      Host: hostHdr,
      Origin: originHdr,
      'X-Designer-Write': '1',
      'X-Designer-Op': newUuid(),
      Authorization: `Bearer ${DEV_TOKEN_SENTINEL}`,
    })

    // I1 restore rate-window: 2 x 35-entry bundle -> 1st succeeds (35 <= 60), 2nd gets 429 rate-limit (35 + 35 = 70 > 60)
    const bundle35 = await writeVerifiedBackup(backupDir, OUTSIDE_WINDOW_MS, {
      operation: 'song-delete',
      opId: newUuid(),
      songId: 'rate_test',
      entries: Array.from({ length: 35 }, (_, i) => ({
        kind: 'script' as const,
        id: `${SCRIPT_PREFIX}rate_${i}`,
        existed: true,
        config: structuredClone(VALID_SCRIPT_BODY),
        deleteOrder: i,
      })),
    })
    const first35 = await httpReq(guardUrl, 'POST', '/ha-api/_designer/restore', hdrs(), JSON.stringify({ backupId: bundle35.backupId, mode: 'recreate' }))
    assert.equal(first35.status, 202)
    assert.equal((await waitForJob(guardUrl, hostHdr, JSON.parse(first35.body).jobId)).state, 'done')
    const second35 = await httpReq(guardUrl, 'POST', '/ha-api/_designer/restore', hdrs(), JSON.stringify({ backupId: bundle35.backupId, mode: 'recreate' }))
    assert.equal(second35.status, 429)
    assert.equal(JSON.parse(second35.body).code, 'rate-limit')

    // DELETE /_designer/jobs/<id>: cancels slow active plan job, rejects body (400), 404 unknown job
    mock.automationDelayMs = 200
    const slowPlan = await httpReq(guardUrl, 'POST', '/ha-api/_designer/jobs', hdrs(), JSON.stringify({ kind: 'plan', songKey: 'test_song' }))
    assert.equal(slowPlan.status, 202)
    const slowJobId = JSON.parse(slowPlan.body).jobId as string
    const badDel = await httpReq(guardUrl, 'DELETE', `/ha-api/_designer/jobs/${slowJobId}`, hdrs(), '{"bad":1}')
    assert.equal(badDel.status, 400)
    const cancelRes = await httpReq(guardUrl, 'DELETE', `/ha-api/_designer/jobs/${slowJobId}`, hdrs())
    assert.equal(cancelRes.status, 200)
    assert.equal(JSON.parse(cancelRes.body).cancelling, true)
    const cancelledJob = await waitForJob(guardUrl, hostHdr, slowJobId)
    assert.equal(cancelledJob.state, 'cancelled')
    mock.automationDelayMs = 0
    assert.equal((await httpReq(guardUrl, 'DELETE', `/ha-api/_designer/jobs/${newUuid()}`, hdrs())).status, 404)

    // Non-loopback remoteAddress -> 403
    let nonLoopStatus = 0
    runtime.middleware(
      {
        url: '/ha-api/states',
        method: 'GET',
        headers: { host: hostHdr, authorization: `Bearer ${DEV_TOKEN_SENTINEL}` },
        rawHeaders: ['Host', hostHdr, 'Authorization', `Bearer ${DEV_TOKEN_SENTINEL}`],
        socket: { remoteAddress: '192.168.0.50' },
      } as unknown as http.IncomingMessage,
      {
        destroyed: false,
        headersSent: false,
        writeHead: (code: number) => { nonLoopStatus = code },
        end: () => {},
      } as unknown as http.ServerResponse,
      () => { nonLoopStatus = 200 }
    )
    assert.equal(nonLoopStatus, 403, 'non-loopback remoteAddress must be rejected with 403')

    // File-level symlink inside real backupDir
    const decoyDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ha-file-sym-'))
    try {
      const realDoc = await writeVerifiedBackup(decoyDir, OUTSIDE_WINDOW_MS + 5000, {
        operation: 'script-deploy',
        opId: newUuid(),
        entries: [{ kind: 'script', id: 'light_show_sym', existed: true, config: structuredClone(VALID_SCRIPT_BODY) }],
      })
      const linkTarget = path.join(decoyDir, realDoc.fileName)
      const linkPath = path.join(backupDir, realDoc.fileName)
      let createdFileSymlink = false
      try {
        fs.symlinkSync(linkTarget, linkPath, 'file')
        createdFileSymlink = true
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== 'EPERM') throw err
      }
      if (createdFileSymlink) {
        assert.equal((await readVerifiedBackup(backupDir, realDoc.fileName)).ok, false, 'file-level symlink in backupDir must fail')
      }
    } finally {
      fs.rmSync(decoyDir, { recursive: true, force: true })
    }
  })

  // writesDisabled: true rejects POST/DELETE with 403 while authenticated GET works
  await withGuardServer({ writesDisabled: true }, async ({ guardUrl, hostHdr, originHdr }) => {
    assert.equal(
      (await httpReq(guardUrl, 'GET', '/ha-api/states', { Host: hostHdr, Authorization: `Bearer ${DEV_TOKEN_SENTINEL}` })).status,
      200
    )
    assert.equal(
      (await httpReq(guardUrl, 'POST', '/ha-api/services/script/reload', {
        Host: hostHdr,
        Origin: originHdr,
        'X-Designer-Write': '1',
        'X-Designer-Op': newUuid(),
        Authorization: `Bearer ${DEV_TOKEN_SENTINEL}`,
      }, '{}')).status,
      403
    )
  })

  // installUpgradeGuard cross-site WS -> 403, same-origin WS -> allowed
  const wsServer = http.createServer()
  let upgraded = false
  wsServer.on('upgrade', (_req, socket) => {
    upgraded = true
    socket.end('HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\n')
    socket.destroy()
  })
  await new Promise<void>(resolve => wsServer.listen(0, '127.0.0.1', () => resolve()))
  const wsPort = (wsServer.address() as { port: number }).port
  installUpgradeGuard({ ws: {}, httpServer: wsServer, config: { server: { port: wsPort } } } as any)
  try {
    const evilWs = await rawSocketReq(
      wsPort,
      `GET / HTTP/1.1\r\nHost: 127.0.0.1:${wsPort}\r\nOrigin: http://evil.example.com\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n`
    )
    assert.equal(evilWs.status, 403)
    assert.equal(upgraded, false)

    const crossSiteWs = await rawSocketReq(
      wsPort,
      `GET / HTTP/1.1\r\nHost: 127.0.0.1:${wsPort}\r\nSec-Fetch-Site: cross-site\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n`
    )
    assert.equal(crossSiteWs.status, 403)
    assert.equal(upgraded, false)

    const okWs = await rawSocketReq(
      wsPort,
      `GET / HTTP/1.1\r\nHost: 127.0.0.1:${wsPort}\r\nOrigin: http://127.0.0.1:${wsPort}\r\nSec-Fetch-Site: same-origin\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n`
    )
    assert.equal(okWs.status, 101)
    assert.equal(upgraded, true)
  } finally {
    await new Promise<void>(resolve => wsServer.close(() => resolve()))
  }

  // createPreviewGuardPlugin checks
  const prevPlugin = createPreviewGuardPlugin()
  let previewMw!: (req: http.IncomingMessage, res: http.ServerResponse, next: () => void) => void
  const prevServer = http.createServer((req, res) => {
    previewMw(req, res, () => {
      res.writeHead(200, { 'Content-Type': 'text/plain' })
      res.end('PREVIEW_OK')
    })
  })
  await new Promise<void>(resolve => prevServer.listen(0, '127.0.0.1', () => resolve()))
  const prevPort = (prevServer.address() as { port: number }).port
  ;(prevPlugin.configurePreviewServer as (srv: any) => void)({
    httpServer: prevServer,
    config: { preview: { port: prevPort } },
    middlewares: { use: (fn: typeof previewMw) => { previewMw = fn } },
  })
  const prevUrl = `http://127.0.0.1:${prevPort}`
  const prevHost = `127.0.0.1:${prevPort}`
  try {
    assert.equal((await httpReq(prevUrl, 'GET', '/', { Host: prevHost })).status, 200)
    assert.equal((await httpReq(prevUrl, 'GET', '/', { Host: 'evil.example.com' })).status, 403)
    assert.equal((await httpReq(prevUrl, 'GET', '/ENV~1.LOC', { Host: prevHost })).status, 403)
    assert.equal((await httpReq(prevUrl, 'GET', '/%252eenv.local', { Host: prevHost })).status, 403)
    assert.equal((await httpReq(prevUrl, 'POST', '/player-api/x', { Host: prevHost, Origin: `http://${prevHost}` })).status, 405)
    assert.equal((await httpReq(prevUrl, 'OPTIONS', '/api/health', { Host: prevHost, Origin: `http://${prevHost}` })).status, 405)
    assert.equal((await httpReq(prevUrl, 'GET', '/ha-api/states', { Host: prevHost })).status, 404)
  } finally {
    await new Promise<void>(resolve => prevServer.close(() => resolve()))
  }
})

// =================================================================================================
// Runner
// =================================================================================================

let passed = 0
const failures: string[] = []
for (const t of tests) {
  try {
    await t.fn()
    passed++
  } catch (err) {
    const raw = (err as Error).stack?.replace(/data:text\/javascript;base64,[A-Za-z0-9+/=]+/g, '<bundle>') ?? String(err)
    failures.push(`${t.name}\n    ${raw.split('\n').slice(0, 6).join('\n    ')}`)
  }
}

if (failures.length > 0) {
  console.error(`write-guard checks: ${passed} passed, ${failures.length} failed:\n  - ${failures.join('\n  - ')}`)
  process.exit(1)
}
console.log(`write-guard checks: ${passed} passed, 0 failed`)

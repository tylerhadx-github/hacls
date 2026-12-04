/**
 * Loopback-only Mock Home Assistant HTTP server for Slice 2A fixture checks and attack probes.
 * Never touches real Home Assistant or reads `.env.local`; stores only in-memory test state.
 */
import http from 'node:http'

export interface RecordedRequest {
  method: string
  path: string
  headers: http.IncomingHttpHeaders
  bodyText: string
  at: number
}

export interface MockHaOptions {
  expectedToken?: string
  timeZone?: string
  states?: Array<{ entity_id: string; state: string; attributes: Record<string, unknown> }>
  scriptConfigs?: Record<string, Record<string, unknown>>
  automationConfigs?: Record<string, Record<string, unknown>>
  scriptDelayMs?: number
  automationDelayMs?: number
  hangIds?: Set<string>
  failStatesStatus?: number
  failConfigStatus?: number
  statusOverrides?: Map<string, number>
  onRequest?: (method: string, path: string) => void
}

export class MockHaServer {
  private server: http.Server | null = null
  readonly requests: RecordedRequest[] = []
  inFlightConfig = 0
  maxConcurrencyConfig = 0
  private readonly inflightOrder: string[] = []
  readonly completedConfigIds: string[] = []

  expectedToken: string
  timeZone: string
  states: Array<{ entity_id: string; state: string; attributes: Record<string, unknown> }>
  scriptConfigs = new Map<string, Record<string, unknown>>()
  automationConfigs = new Map<string, Record<string, unknown>>()
  scriptDelayMs: number
  automationDelayMs: number
  hangIds: Set<string>
  failStatesStatus = 0
  failConfigStatus = 0
  statusOverrides: Map<string, number>
  onRequest?: (method: string, path: string) => void

  constructor(opts: MockHaOptions = {}) {
    this.expectedToken = opts.expectedToken ?? 'mock-ha-token'
    this.timeZone = opts.timeZone ?? 'America/Denver'
    this.states = opts.states ? structuredClone(opts.states) : []
    for (const [k, v] of Object.entries(opts.scriptConfigs ?? {})) {
      this.scriptConfigs.set(k, structuredClone(v))
    }
    for (const [k, v] of Object.entries(opts.automationConfigs ?? {})) {
      this.automationConfigs.set(k, structuredClone(v))
    }
    this.scriptDelayMs = opts.scriptDelayMs ?? 0
    this.automationDelayMs = opts.automationDelayMs ?? 0
    this.hangIds = opts.hangIds ? new Set(opts.hangIds) : new Set()
    this.failStatesStatus = opts.failStatesStatus ?? 0
    this.failConfigStatus = opts.failConfigStatus ?? 0
    this.statusOverrides = opts.statusOverrides ?? new Map()
    this.onRequest = opts.onRequest
  }

  clearRecorded() {
    this.requests.length = 0
    this.completedConfigIds.length = 0
    this.inflightOrder.length = 0
    this.maxConcurrencyConfig = 0
  }

  configReadCount(kind?: 'script' | 'automation'): number {
    return this.requests.filter(r => {
      if (r.method !== 'GET') return false
      if (kind === 'script') return r.path.startsWith('/api/config/script/config/')
      if (kind === 'automation') return r.path.startsWith('/api/config/automation/config/')
      return r.path.startsWith('/api/config/')
    }).length
  }

  async start(port = 0): Promise<{ port: number; origin: string }> {
    this.server = http.createServer((req, res) => {
      const chunks: Buffer[] = []
      req.on('data', (c: Buffer) => chunks.push(c))
      req.on('end', () => {
        const bodyText = Buffer.concat(chunks).toString('utf8')
        const urlPath = (req.url ?? '/').split('?')[0]
        this.requests.push({
          method: req.method ?? 'GET',
          path: urlPath,
          headers: { ...req.headers },
          bodyText,
          at: Date.now(),
        })
        void this.handle(req, res, urlPath, bodyText)
      })
    })

    await new Promise<void>(resolve => {
      this.server!.listen(port, '127.0.0.1', () => resolve())
    })
    const addr = this.server.address() as { port: number }
    return { port: addr.port, origin: `http://127.0.0.1:${addr.port}` }
  }

  async close(): Promise<void> {
    if (!this.server) return
    const srv = this.server
    this.server = null
    await new Promise<void>(resolve => srv.close(() => resolve()))
  }

  private async handle(req: http.IncomingMessage, res: http.ServerResponse, path: string, bodyText: string) {
    const method = req.method ?? 'GET'
    this.onRequest?.(method, path)
    if (this.expectedToken && req.headers.authorization !== `Bearer ${this.expectedToken}`) {
      res.writeHead(401, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ message: 'Invalid auth' }))
      return
    }

    const override = this.statusOverrides.get(`${method} ${path}`)
    if (override !== undefined) {
      res.writeHead(override, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ message: `Override ${override}` }))
      return
    }

    if (method === 'GET' && path === '/api/') {
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ message: 'API running.' }))
      return
    }

    if (method === 'GET' && path === '/api/config') {
      if (this.failConfigStatus) {
        res.writeHead(this.failConfigStatus, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ message: 'Config error' }))
        return
      }
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ time_zone: this.timeZone, unit_system: {} }))
      return
    }

    if (method === 'GET' && path === '/api/states') {
      if (this.failStatesStatus) {
        res.writeHead(this.failStatesStatus, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ message: 'States error' }))
        return
      }
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify(this.states))
      return
    }

    if (method === 'GET' && path.startsWith('/api/states/')) {
      const entityId = path.slice('/api/states/'.length)
      const found = this.states.find(s => s.entity_id === entityId)
      if (!found) {
        res.writeHead(404, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ message: 'Entity not found' }))
        return
      }
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify(found))
      return
    }

    if (path.startsWith('/api/config/script/config/') || path.startsWith('/api/config/automation/config/')) {
      const isScript = path.startsWith('/api/config/script/config/')
      const id = path.slice(
        (isScript ? '/api/config/script/config/' : '/api/config/automation/config/').length
      )
      this.inFlightConfig += 1
      if (this.inFlightConfig > this.maxConcurrencyConfig) this.maxConcurrencyConfig = this.inFlightConfig
      this.inflightOrder.push(`${isScript ? 'script' : 'automation'}:${id}`)

      let closed = false
      const release = () => {
        if (!closed) {
          closed = true
          this.inFlightConfig = Math.max(0, this.inFlightConfig - 1)
        }
      }
      req.on('close', () => {
        // Keep simulated upstream busy until timeout/completion if hanging; do not decrement early if actively serving
      })

      try {
        if (this.hangIds.has(id)) {
          await new Promise<void>(resolve => {
            req.on('close', resolve)
            res.on('close', resolve)
          })
          return
        }
        const delay = isScript ? this.scriptDelayMs : this.automationDelayMs
        if (delay > 0) await new Promise(r => setTimeout(r, delay))

        if (method === 'GET') {
          const map = isScript ? this.scriptConfigs : this.automationConfigs
          const cfg = map.get(id)
          this.completedConfigIds.push(`${isScript ? 'script' : 'automation'}:${id}`)
          if (!cfg) {
            res.writeHead(404, { 'Content-Type': 'application/json' })
            res.end(JSON.stringify({ message: 'Resource not found' }))
            return
          }
          res.writeHead(200, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify(cfg))
          return
        }

        if (method === 'POST') {
          const map = isScript ? this.scriptConfigs : this.automationConfigs
          const parsed = JSON.parse(bodyText) as Record<string, unknown>
          map.set(id, parsed)
          if (isScript) {
            const entityId = `script.${id}`
            const idx = this.states.findIndex(s => s.entity_id === entityId)
            const entry = {
              entity_id: entityId,
              state: 'off',
              attributes: { friendly_name: String(parsed.alias ?? id), current: 0 },
            }
            if (idx === -1) this.states.push(entry)
            else this.states[idx] = entry
          } else {
            const existing = this.states.find(
              s => s.entity_id.startsWith('automation.') && String(s.attributes?.id ?? '') === id
            )
            if (!existing) {
              this.states.push({
                entity_id: `automation.${id.toLowerCase()}`,
                state: 'on',
                attributes: { id, friendly_name: String(parsed.alias ?? id), current: 0 },
              })
            }
          }
          this.completedConfigIds.push(`write:${isScript ? 'script' : 'automation'}:${id}`)
          res.writeHead(200, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify({ result: 'ok' }))
          return
        }

        if (method === 'DELETE') {
          const map = isScript ? this.scriptConfigs : this.automationConfigs
          const existed = map.delete(id)
          if (isScript) {
            this.states = this.states.filter(s => s.entity_id !== `script.${id}`)
          } else {
            this.states = this.states.filter(
              s => !(s.entity_id.startsWith('automation.') && String(s.attributes?.id ?? '') === id)
            )
          }
          res.writeHead(existed ? 200 : 404, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify(existed ? { result: 'ok' } : { message: 'Resource not found' }))
          return
        }
      } finally {
        release()
      }
    }

    if (method === 'POST' && (path === '/api/services/script/reload' || path === '/api/services/automation/reload')) {
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify([]))
      return
    }

    if (method === 'POST' && path === '/api/services/script/turn_on') {
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify([]))
      return
    }

    res.writeHead(404, { 'Content-Type': 'application/json' })
    res.end(JSON.stringify({ message: 'Not found' }))
  }
}

// Allow standalone launch for local dev/probe verification: `node scripts/check-installation.mjs scripts/mock-ha.ts --serve`
if (process.argv.includes('--serve')) {
  const fs = await import('node:fs')
  const path = await import('node:path')
  const instPath = path.join(process.cwd(), 'installation.example.json')
  const inst = JSON.parse(fs.readFileSync(instPath, 'utf8')) as {
    mqtt: { playTopic: string }
    playlistLoop: { id: string; alias: string }
    offAutomation?: { id: string; alias: string }
    scriptPrefix: string
  }
  const loopId = inst.playlistLoop.id || 'mock_loop_id'
  const loopAlias = inst.playlistLoop.alias || 'Mock Playlist Loop'
  const offId = inst.offAutomation?.id || 'mock_off_id'
  const playTopic = inst.mqtt.playTopic
  const prefix = inst.scriptPrefix

  const portArgIdx = process.argv.indexOf('--port')
  const port = portArgIdx !== -1 ? Number(process.argv[portArgIdx + 1]) : 18123
  const tzArgIdx = process.argv.indexOf('--tz')
  const timeZone = tzArgIdx !== -1 ? process.argv[tzArgIdx + 1] : 'America/Denver'
  const sunArgIdx = process.argv.indexOf('--sun')
  const sunNextSetting = sunArgIdx !== -1 ? process.argv[sunArgIdx + 1] : undefined
  const loopRunning = process.argv.includes('--loop-running')

  const mock = new MockHaServer({
    expectedToken: process.env.MOCK_HA_TOKEN ?? 'mock-ha-token',
    timeZone,
    states: [
      {
        entity_id: 'automation.playlist_loop',
        state: 'on',
        attributes: { id: loopId, friendly_name: loopAlias, current: loopRunning ? 1 : 0 },
      },
      {
        entity_id: 'automation.playlist_off',
        state: 'on',
        attributes: { id: offId, friendly_name: inst.offAutomation?.alias || 'Playlist Off', current: 0 },
      },
      ...(sunNextSetting
        ? [{ entity_id: 'sun.sun', state: 'below_horizon', attributes: { next_setting: sunNextSetting } }]
        : []),
      {
        entity_id: 'automation.play_test_song',
        state: 'on',
        attributes: { id: 'auto_test_song', friendly_name: 'Play Test Song', current: 0 },
      },
      {
        entity_id: `script.${prefix}test_song`,
        state: 'off',
        attributes: { friendly_name: 'Test Song Light Show', current: 0 },
      },
      {
        entity_id: 'script.personal_kitchen_lamp',
        state: 'off',
        attributes: { friendly_name: 'Kitchen Lamp', current: 0 },
      },
    ],
    automationConfigs: {
      [loopId]: {
        id: loopId,
        alias: loopAlias,
        triggers: [{ trigger: 'sun', event: 'sunset' }],
        actions: [],
        mode: 'single',
      },
      auto_test_song: {
        id: 'auto_test_song',
        alias: 'Play Test Song',
        description: '',
        mode: 'single',
        triggers: [{ trigger: 'mqtt', topic: playTopic, payload: 'test_song' }],
        conditions: [],
        actions: [{ action: 'script.turn_on', target: { entity_id: `script.${prefix}test_song` } }],
      },
    },
    scriptConfigs: {
      [`${prefix}test_song`]: {
        alias: 'Test Song Light Show',
        mode: 'single',
        variables: { show_start_ts: '{{ as_timestamp(now()) }}' },
        sequence: [
          { action: 'light.turn_on', target: { entity_id: 'light.tree' }, data: { brightness: 200 } },
          { delay: { seconds: 1 } },
          { action: 'light.turn_off', target: { entity_id: 'light.tree' } },
        ],
      },
      personal_kitchen_lamp: {
        alias: 'Kitchen Lamp',
        mode: 'single',
        sequence: [{ action: 'notify.mobile_app', data: { message: 'hi' } }],
      },
    },
  })

  mock.start(port).then(info => {
    console.log(`MOCK_HA_READY origin=${info.origin} port=${info.port}`)
  })
}

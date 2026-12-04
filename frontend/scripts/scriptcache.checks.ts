/**
 * Headless checks for the Home Assistant script config cache (`src/services/scriptConfigCache.ts`). Run with
 * `yarn check:scriptcache`. No browser, no network, no Home Assistant: the cache logic runs over an in-memory store, and the
 * IndexedDB adapter runs over a small IDBFactory-shaped stub defined here.
 *
 * Not covered here: `fetchGroupedShow` itself (it needs Pinia and the read policy, both of which import Vue). The loop
 * below, `loadShow`, has the same shape (plan, cache hit or read, save at once, stop when cancelled); the real function is
 * checked in the browser against the mock Home Assistant.
 */
import {
  MAX_ENTRY_CHARS, MAX_SCRIPTS, MAX_TOTAL_CHARS, SCRIPT_CACHE_DB_NAME, SCRIPT_CACHE_STORE,
  checkConfig, createScriptConfigCache, formatAge, invalidateCachedScript, loadThroughCache, openIndexedDbStore,
  scriptConfigCache, updateCachedScript,
  type ScriptConfigCache, type ScriptConfigStore, type StoredRow,
} from '../src/services/scriptConfigCache'

let passed = 0
let failed = 0
const check = (name: string, ok: boolean, detail = '') => {
  if (ok) passed++
  else {
    failed++
    console.error(`FAIL ${name}${detail ? `: ${detail}` : ''}`)
  }
}

const cfg = (n: number, extra: Record<string, unknown> = {}) => ({
  alias: `Script ${n}`,
  mode: 'single',
  sequence: [{ action: 'light.turn_on', target: { entity_id: `light.l${n}` }, data: { brightness: 100 + n } }, { delay: { seconds: 1 } }],
  ...extra,
})
const ids = (n: number, from = 1) => Array.from({ length: n }, (_, i) => `script.show_${from + i}`)

// ---------- stubs ----------
/** Injected store: a Map with the failure switches the checks need. */
class MemoryStore implements ScriptConfigStore {
  rows = new Map<string | number, unknown>()
  failPut = false
  failAll = false
  puts = 0
  async getAll() {
    if (this.failAll) throw new Error('read failed')
    return [...this.rows.values()].map(v => structuredClone(v))
  }
  async put(row: StoredRow) {
    if (this.failPut) throw new Error('QuotaExceededError')
    this.puts++
    this.rows.set(row.id, structuredClone(row))
  }
  async delete(idList: Array<string | number>) { for (const id of idList) this.rows.delete(id) }
  async clear() { this.rows.clear() }
}
const cacheOver = (store: ScriptConfigStore) => createScriptConfigCache(async () => store)

/** Just enough of IDBFactory for the adapter: open with upgrade, one store with a keyPath, transactions that commit or abort. */
class FakeIdb {
  dbs = new Map<string, Map<string, Map<unknown, unknown>>>()
  opened: string[] = []
  maxRows = Infinity
  failPuts = false
  open(name: string, _version?: number) {
    this.opened.push(name)
    const request: any = { result: undefined, error: null }
    setTimeout(() => {
      let stores = this.dbs.get(name)
      const fresh = !stores
      if (!stores) { stores = new Map(); this.dbs.set(name, stores) }
      const db: any = {
        objectStoreNames: { contains: (n: string) => stores!.has(n) },
        createObjectStore: (n: string) => { stores!.set(n, new Map()) },
        close() {},
        transaction: (n: string) => this.transaction(stores!.get(n)!),
      }
      request.result = db
      if (fresh) request.onupgradeneeded?.()
      request.onsuccess?.()
    }, 0)
    return request
  }
  private transaction(real: Map<unknown, unknown>) {
    const staged = new Map(real)
    const tx: any = { error: null, aborted: false }
    const abort = (name: string) => {
      tx.aborted = true
      tx.error = { name }
      setTimeout(() => tx.onabort?.(), 0)
    }
    const req = (result: unknown) => ({ result })
    tx.objectStore = () => ({
      put: (row: StoredRow) => {
        if (this.failPuts || (!staged.has(row.id) && staged.size >= this.maxRows)) { abort('QuotaExceededError'); return req(undefined) }
        staged.set(row.id, structuredClone(row))
        return req(row.id)
      },
      getAll: () => req([...staged.values()].map(v => structuredClone(v))),
      delete: (id: unknown) => { staged.delete(id); return req(undefined) },
      clear: () => { staged.clear(); return req(undefined) },
    })
    setTimeout(() => {
      if (tx.aborted) return
      real.clear()
      for (const [k, v] of staged) real.set(k, v)
      tx.oncomplete?.()
    }, 0)
    return tx
  }
  rowsOf(name = SCRIPT_CACHE_DB_NAME) { return [...(this.dbs.get(name)?.get(SCRIPT_CACHE_STORE)?.values() ?? [])] as StoredRow[] }
  raw(name = SCRIPT_CACHE_DB_NAME) { return this.dbs.get(name)!.get(SCRIPT_CACHE_STORE)! }
}
const cacheOverIdb = (idb: FakeIdb) => createScriptConfigCache(() => openIndexedDbStore(idb as unknown as IDBFactory))

/** The shape of `fetchGroupedShow`'s loop over the cache: sequential, hit or read, saved at once, stops when cancelled. */
const loadShow = async (cache: ScriptConfigCache, members: string[], read: (id: string) => Promise<unknown>, signal?: AbortSignal, force = false) => {
  await cache.refresh()
  const keep = new Set(members)
  let hits = 0
  let reads = 0
  for (const id of members) {
    if (signal?.aborted) break
    const result = await loadThroughCache(cache, id, () => { reads++; return read(id) }, { force, keep })
    if (result.source === 'cache') hits++
  }
  return { hits, reads }
}

const main = async () => {
  // ---------- validation ----------
  check('valid config is accepted', checkConfig(cfg(1)) !== null)
  check('hash is stable for key order', checkConfig({ sequence: [1], a: 1, b: 2 })!.hash === checkConfig({ b: 2, a: 1, sequence: [1] })!.hash)
  check('hash changes with content', checkConfig(cfg(1))!.hash !== checkConfig(cfg(2))!.hash)
  check('empty sequence refused', checkConfig({ alias: 'x', sequence: [] }) === null)
  check('missing sequence refused', checkConfig({ alias: 'x' }) === null)
  check('non-object refused', checkConfig(null) === null && checkConfig('x') === null && checkConfig([{ sequence: [1] }]) === null)
  check('own __proto__ key refused', checkConfig(JSON.parse('{"sequence":[1],"__proto__":{"admin":true}}')) === null)
  check('nested constructor key refused', checkConfig(JSON.parse('{"sequence":[{"constructor":{"prototype":{}}}]}')) === null)
  check('prototype key refused', checkConfig({ sequence: [1], data: { prototype: 1 } }) === null)
  check('function value refused', checkConfig({ sequence: [() => 1] }) === null)
  check('NaN / Infinity refused', checkConfig({ sequence: [NaN] }) === null && checkConfig({ sequence: [Infinity] }) === null)
  check('undefined value refused', checkConfig({ sequence: [undefined] }) === null)
  check('class instance refused', checkConfig({ sequence: [new Date()] }) === null && checkConfig({ sequence: [new Map()] }) === null)
  check('getter refused', checkConfig({ sequence: [1], get x() { return 1 } }) === null)
  check('sparse array refused', checkConfig({ sequence: [1, , 3] }) === null) // eslint-disable-line no-sparse-arrays
  let deep: unknown = 1
  for (let i = 0; i < 100; i++) deep = { n: deep }
  check('absurd depth refused', checkConfig({ sequence: [deep] }) === null)
  check('oversize config refused', checkConfig({ sequence: ['x'.repeat(MAX_ENTRY_CHARS)] }) === null)

  // ---------- hit / miss, copies ----------
  {
    const cache = cacheOver(new MemoryStore())
    await cache.ready()
    check('miss before put', !cache.has('script.show_1') && cache.get('script.show_1') === undefined)
    const put = await cache.put('script.show_1', cfg(1), { now: 1000 })
    check('put stores', put.stored === true && put.changed === false)
    const hit = cache.get('script.show_1')!
    check('hit returns the config as read', JSON.stringify(hit.config) === JSON.stringify(cfg(1)) && hit.fetchedAt === 1000)
    hit.config.alias = 'changed by caller'
    check('callers get a copy', (cache.get('script.show_1')!.config as any).alias === 'Script 1')
    const again = await cache.put('script.show_1', cfg(1), { now: 2000 })
    check('same content: changed false', again.stored && again.changed === false)
    const edited = await cache.put('script.show_1', cfg(1, { alias: 'Edited' }), { now: 3000 })
    check('different content: changed true', edited.stored && edited.changed === true && cache.peek('script.show_1')!.fetchedAt === 3000)
    check('bad id refused', (await cache.put('light.tree', cfg(1))).reason === 'invalid-id' && (await cache.put('script.__proto__', cfg(1))).stored === false && (await cache.put('script.a b', cfg(1))).stored === false)
    check('empty sequence not cached', (await cache.put('script.empty', { alias: 'e', sequence: [] })).reason === 'invalid-config' && !cache.has('script.empty'))
  }

  // ---------- read through, errors, force ----------
  {
    const cache = cacheOver(new MemoryStore())
    let reads = 0
    const reader = (c: unknown) => async () => { reads++; return c }
    const first = await loadThroughCache(cache, 'script.show_1', reader(cfg(1)))
    const second = await loadThroughCache(cache, 'script.show_1', reader(cfg(1)))
    check('first call reads, second hits', first.source === 'ha' && second.source === 'cache' && reads === 1)
    const forced = await loadThroughCache(cache, 'script.show_1', reader(cfg(1, { alias: 'New' })), { force: true })
    check('force reads again and replaces', forced.source === 'ha' && reads === 2 && (cache.get('script.show_1')!.config as any).alias === 'New')

    class ScriptConfigReadError extends Error { constructor(m: string, readonly kind: string) { super(m) } }
    for (const kind of ['missing', 'empty', 'auth', 'timeout', 'failed']) {
      const id = `script.err_${kind}`
      let thrown: unknown
      try { await loadThroughCache(cache, id, async () => { throw new ScriptConfigReadError(kind, kind) }) } catch (e) { thrown = e }
      check(`ScriptConfigReadError(${kind}) is rethrown and not cached`, thrown instanceof ScriptConfigReadError && !cache.has(id))
    }
    const empty = await loadThroughCache(cache, 'script.empty_cfg', async () => ({ alias: 'x', sequence: [] }))
    check('an empty config is returned to the caller but not cached', empty.source === 'ha' && !cache.has('script.empty_cfg'))
    let failedForce = false
    try { await loadThroughCache(cache, 'script.show_1', async () => { throw new Error('x') }, { force: true }) } catch { failedForce = true }
    check('a failed forced read keeps the old cached copy', failedForce && (cache.get('script.show_1')!.config as any).alias === 'New')
  }

  // ---------- partial resume after cancel, member id set change ----------
  {
    const cache = cacheOver(new MemoryStore())
    const members = ids(11)
    const read = async (id: string) => cfg(Number(id.split('_')[1]))
    const controller = new AbortController()
    let count = 0
    const cancelAfterFour = async (id: string) => { count++; if (count === 4) controller.abort(); return read(id) }
    const run1 = await loadShow(cache, members, cancelAfterFour, controller.signal)
    check('cancel mid-way: 4 reads happened and were kept', run1.reads === 4 && cache.statusFor(members).cached === 4, JSON.stringify(run1))
    const run2 = await loadShow(cache, members, read)
    check('resume reads only the 7 missing', run2.reads === 7 && run2.hits === 4, JSON.stringify(run2))
    const run3 = await loadShow(cache, members, async () => { throw new Error('should not be read') })
    check('fully cached show needs no reads', run3.reads === 0 && run3.hits === 11)
    const changedList = [...members.slice(1), 'script.show_99']
    check('member set change: only the overlap counts as cached', cache.statusFor(changedList).cached === 10 && cache.statusFor(changedList).total === 11)
    const run4 = await loadShow(cache, changedList, read)
    check('member set change re-reads only the new member', run4.reads === 1 && run4.hits === 10)
    const forced = await loadShow(cache, members, read, undefined, true)
    check('force re-reads every member of that show only', forced.reads === 11 && cache.has('script.show_99'))
    const status = cache.statusFor(members)
    check('status has oldest/newest read times', status.oldestAt !== undefined && status.newestAt !== undefined && status.oldestAt <= status.newestAt)
  }

  // ---------- bounds ----------
  {
    const store = new MemoryStore()
    const cache = cacheOver(store)
    for (let i = 1; i <= MAX_SCRIPTS + 10; i++) await cache.put(`script.b_${i}`, cfg(i), { now: 1_000_000 + i })
    check(`count bound: ${MAX_SCRIPTS} kept`, cache.size === MAX_SCRIPTS && store.rows.size === MAX_SCRIPTS, `${cache.size}/${store.rows.size}`)
    check('oldest evicted, newest kept', !cache.has('script.b_1') && !cache.has('script.b_10') && cache.has('script.b_11') && cache.has(`script.b_${MAX_SCRIPTS + 10}`))
    check('evicted rows are deleted from storage too', !store.rows.has('script.b_1') && store.rows.has('script.b_11'))
    const kept = await cache.put('script.b_new', cfg(1), { now: 1_000_000 + 500, keep: new Set(['script.b_11', 'script.b_12']) })
    check('keep protects the show being loaded from eviction', kept.stored && cache.has('script.b_11') && cache.has('script.b_12') && !cache.has('script.b_13') && cache.size === MAX_SCRIPTS)

    const big = cacheOver(new MemoryStore())
    const bigConfig = (n: number) => ({ alias: `big ${n}`, sequence: ['x'.repeat(700_000)] })
    for (let i = 1; i <= 45; i++) await big.put(`script.big_${i}`, bigConfig(i), { now: 5000 + i })
    const maxFit = Math.floor(MAX_TOTAL_CHARS / (700_000 + 30))
    check('size bound evicts the oldest', big.size <= maxFit && big.size >= maxFit - 1 && !big.has('script.big_1') && big.has('script.big_45'), `size ${big.size}, max ${maxFit}`)
  }

  // ---------- corrupted / hostile rows ----------
  {
    const store = new MemoryStore()
    const good = checkConfig(cfg(1))!
    const goodRow = (id: string, extra: Record<string, unknown> = {}) => ({ id, config: cfg(1), fetchedAt: Date.now() - 5000, hash: good.hash, ...extra })
    store.rows.set('script.ok', goodRow('script.ok'))
    store.rows.set('script.wrong_hash', goodRow('script.wrong_hash', { hash: 'deadbeef' }))
    store.rows.set('script.edited', goodRow('script.edited', { config: cfg(2) }))
    store.rows.set('script.no_hash', { id: 'script.no_hash', config: cfg(1), fetchedAt: Date.now() })
    store.rows.set('script.bad_time', goodRow('script.bad_time', { fetchedAt: 'yesterday' }))
    store.rows.set('script.neg_time', goodRow('script.neg_time', { fetchedAt: -5 }))
    store.rows.set('script.future', goodRow('script.future', { fetchedAt: Date.now() + 7 * 24 * 3600 * 1000 }))
    store.rows.set('script.empty_seq', goodRow('script.empty_seq', { config: { sequence: [] } }))
    store.rows.set('script.string_cfg', goodRow('script.string_cfg', { config: 'oops' }))
    const hostile = JSON.parse('{"id":"script.proto","config":{"sequence":[1],"__proto__":{"x":1}},"fetchedAt":5,"hash":"x"}')
    store.rows.set('script.proto', hostile)
    store.rows.set('light.not_a_script', goodRow('light.not_a_script'))
    store.rows.set('str', 'just a string')
    store.rows.set(7, { id: 7, config: cfg(1), fetchedAt: 5, hash: 'x' })
    const cache = cacheOver(store)
    await cache.ready()
    check('only the valid row survives', cache.size === 1 && cache.has('script.ok'), `size ${cache.size}`)
    check('bad rows with a usable key are deleted from storage', ![...store.rows.keys()].some(k => ['script.wrong_hash', 'script.edited', 'script.no_hash', 'script.bad_time', 'script.neg_time', 'script.future', 'script.empty_seq', 'script.string_cfg', 'script.proto', 'light.not_a_script', 7].includes(k as string)))
    const broken = new MemoryStore()
    broken.failAll = true
    const brokenCache = cacheOver(broken)
    await brokenCache.ready()
    check('a store that cannot be read acts as an empty cache with a note', brokenCache.size === 0 && brokenCache.note !== '')
    const junk = cacheOver({ ...new MemoryStore(), getAll: async () => 'not an array' as unknown as unknown[], put: async () => {}, delete: async () => {}, clear: async () => {} })
    await junk.ready()
    check('a non-array result is treated as no rows', junk.size === 0)
  }

  // ---------- no secrets stored ----------
  {
    const store = new MemoryStore()
    const cache = cacheOver(store)
    const TOKEN = 'eyJ-TEST-TOKEN-should-never-be-stored'
    const URL_ = 'http://192.168.0.99:8123'
    // The token and URL exist in the caller's world (the HA service); the cache API cannot receive them except inside a config.
    const holder = { token: TOKEN, url: URL_ }
    await loadThroughCache(cache, 'script.show_1', async () => { void holder; return cfg(1) })
    const stored = [...store.rows.values()]
    const text = JSON.stringify(stored)
    check('stored text has no token or URL', !text.includes(TOKEN) && !text.includes(URL_) && !/authorization|bearer/i.test(text))
    check('a row has exactly id, config, fetchedAt, hash', stored.every(r => Object.keys(r as object).sort().join() === 'config,fetchedAt,hash,id'))
  }

  // ---------- IndexedDB adapter ----------
  {
    const idb = new FakeIdb()
    const a = cacheOverIdb(idb)
    await a.put('script.show_1', cfg(1), { now: 10_000 })
    await a.put('script.show_2', cfg(2), { now: 11_000 })
    check('rows are written to the cache database only', idb.opened.every(n => n === SCRIPT_CACHE_DB_NAME) && idb.rowsOf().length === 2 && !idb.dbs.has('audioanalyzer_library'))
    check('stored row has the config as read', JSON.stringify(idb.rowsOf()[0].config) === JSON.stringify(cfg(1)) && idb.rowsOf()[0].hash === checkConfig(cfg(1))!.hash)
    const afterRefresh = cacheOverIdb(idb)
    await afterRefresh.ready()
    check('a new page (new cache) sees the saved scripts', afterRefresh.size === 2 && afterRefresh.peek('script.show_2')!.fetchedAt === 11_000)
    await afterRefresh.invalidate('script.show_1')
    check('invalidate removes from memory and storage', !afterRefresh.has('script.show_1') && idb.rowsOf().length === 1)

    // two tabs
    const tabA = cacheOverIdb(idb)
    const tabB = cacheOverIdb(idb)
    await tabA.ready()
    await tabB.ready()
    await tabA.put('script.tab_a', cfg(3))
    await tabB.put('script.tab_b', cfg(4))
    check('two tabs writing different scripts do not overwrite each other', idb.rowsOf().some(r => r.id === 'script.tab_a') && idb.rowsOf().some(r => r.id === 'script.tab_b'))
    check('tab B does not see tab A until it refreshes', !tabB.has('script.tab_a'))
    await tabB.refresh()
    check('refresh picks up the other tab\'s write', tabB.has('script.tab_a') && tabB.has('script.tab_b'))
    await tabA.clear()
    await tabB.refresh()
    check('refresh picks up the other tab\'s clear', tabB.size === 0 && idb.rowsOf().length === 0)

    // quota
    const q = new FakeIdb()
    q.maxRows = 8
    const qc = cacheOverIdb(q)
    for (let i = 1; i <= 8; i++) await qc.put(`script.q_${i}`, cfg(i), { now: 100 + i })
    const full = await qc.put('script.q_9', cfg(9), { now: 200 })
    check('quota error: oldest quarter dropped, retry succeeds, nothing lost for the new one', full.stored && !full.memoryOnly && qc.has('script.q_9') && !qc.has('script.q_1') && q.rowsOf().some(r => r.id === 'script.q_9') && qc.note === '', JSON.stringify(full))
    const q2 = new FakeIdb()
    q2.failPuts = true
    const qc2 = cacheOverIdb(q2)
    const memOnly = await qc2.put('script.m_1', cfg(1))
    check('writes always failing: kept in memory, one-line note, no throw', memOnly.stored && memOnly.memoryOnly === true && qc2.has('script.m_1') && qc2.note !== '' && !qc2.persistent)
    await qc2.refresh()
    check('memory-only rows survive a refresh', qc2.has('script.m_1'))
    q2.failPuts = false
    await qc2.put('script.m_2', cfg(2))
    check('storage recovering clears the failed state for new writes', q2.rowsOf().some(r => r.id === 'script.m_2'))

    // no IndexedDB at all (private mode / old browser)
    const none = createScriptConfigCache(() => openIndexedDbStore(undefined))
    await none.ready()
    const mem = await none.put('script.n_1', cfg(1))
    check('IndexedDB unavailable: works in memory, says so once, never throws', mem.stored && mem.memoryOnly === true && none.has('script.n_1') && none.note.includes('refresh the page') && !none.persistent)
    const throws = createScriptConfigCache(() => { throw new Error('SecurityError') })
    let threw = false
    try { await throws.ready(); await throws.put('script.n_2', cfg(2)); await throws.refresh() } catch { threw = true }
    check('a factory that throws synchronously is survived', !threw && throws.has('script.n_2'))
    await throws.clear()
    const opening = createScriptConfigCache(() => Promise.reject(new Error('blocked')))
    await opening.ready()
    check('an open that rejects is survived', opening.size === 0 && opening.note !== '')
  }

  // ---------- invalidate / update API for later writes ----------
  {
    await scriptConfigCache.ready()
    const put = await updateCachedScript('script.api_1', cfg(1))
    check('updateCachedScript caches a written config', put.stored && scriptConfigCache.has('script.api_1'))
    await invalidateCachedScript('script.api_1')
    check('invalidateCachedScript forgets it', !scriptConfigCache.has('script.api_1'))
    check('updateCachedScript refuses an uncacheable config', (await updateCachedScript('script.api_2', { sequence: [] })).stored === false)
    await scriptConfigCache.clear()
  }

  // ---------- subscribe ----------
  {
    const cache = cacheOver(new MemoryStore())
    let calls = 0
    const stop = cache.subscribe(() => { calls++ })
    await cache.put('script.s_1', cfg(1))
    const afterPut = calls
    stop()
    await cache.put('script.s_2', cfg(2))
    check('subscribers are told about changes and can unsubscribe', afterPut > 0 && calls === afterPut && cache.revision > afterPut - 1)
  }

  // ---------- age text ----------
  check('formatAge', formatAge(0) === 'just now' && formatAge(5 * 60_000) === '5 min ago' && formatAge(2 * 3600_000) === '2 h ago' && formatAge(72 * 3600_000) === '3 days ago' && formatAge(-5) === 'just now')

  console.log(`${passed} checks passed, ${failed} failed`)
  if (failed > 0) process.exit(1)
}

await main()

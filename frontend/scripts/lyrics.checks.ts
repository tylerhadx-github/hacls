/**
 * Headless checks for lyrics import + color-word cue generation.
 * Run: yarn check:installation scripts/lyrics.checks.ts  (or node via check-installation.mjs)
 */
import assert from 'node:assert/strict'
import { parseLyricsJson, parseLrcText, sanitizeLyricWords } from '../src/services/lyricsImport'
import { applyColorWordCues, matchColorWords } from '../src/services/colorWordCues'
import { LightType, type Light } from '../src/types/models'

const light = (id: string, type: LightType = LightType.LifxBulb): Light => ({
  id,
  name: id,
  entityId: `light.${id}`,
  type,
  position: { x: 0, y: 0 },
  transportType: 'local_lan'
})

{
  const result = parseLyricsJson(JSON.stringify({
    version: 1,
    words: [
      { t: 1.5, d: 0.4, w: 'Red' },
      { t: 2.0, w: 'tree' },
      { t: 2.5, d: 0.3, w: 'green!' }
    ]
  }))
  assert.equal(result.ok, true)
  if (result.ok) {
    assert.equal(result.words.length, 3)
    assert.equal(result.format, 'json')
  }
}

{
  const result = parseLrcText('[00:01.00]<00:01.00>red <00:01.40>green\n[00:02.00]blue sky')
  assert.equal(result.ok, true)
  if (result.ok) {
    assert.ok(result.words.some(w => w.w.toLowerCase().includes('red')))
    assert.ok(result.words.length >= 3)
  }
}

{
  const hits = matchColorWords([
    { t: 1, w: 'Red' },
    { t: 2, w: 'christmas' },
    { t: 3, d: 0.5, w: 'GOLD' }
  ])
  assert.equal(hits.length, 2)
  assert.deepEqual(hits.map(h => h.word).sort(), ['gold', 'red'])
}

{
  const lights = [light('a'), light('b', LightType.GeenioSocket)]
  const result = applyColorWordCues([], {
    words: [{ t: 1, d: 0.4, w: 'blue' }],
    lights,
    newId: (() => { let n = 0; return () => `e${++n}` })()
  })
  assert.equal(result.report.cues, 1) // socket skipped
  assert.equal(result.effects.length, 1)
  assert.equal(result.effects[0].parameters.colorWord, true)
  assert.equal(result.effects[0].parameters.color?.b, 255)
}

{
  assert.equal(sanitizeLyricWords([{ t: -1, w: 'red' }, { t: 1, w: '' }, { t: 2, w: 'ok' }]).length, 1)
}

console.log('lyrics checks: ok')

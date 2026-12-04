/**
 * Pure Home Assistant show-graph discovery, per-show closure and config validation (ADR-007 sections 2, 2.1, 4.3, 5).
 *
 * Pure module: no Vue, no browser globals, no Node imports. Both `haWriteGuard.ts` (Node) and browser
 * callers import this so there is one definition of show scripts, per-song automations and set A(show).
 */
import {
  PATTERNS,
  SCRATCH_PREFIX,
  type AutomationRef,
  type InstallationSettings,
} from './installationSettings'
import { isRunningState, type HaStateLike } from './showWindow'

// ---------------------------------------------------------------------------------------------
// Helpers & Canonical JSON
// ---------------------------------------------------------------------------------------------

const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype'])
const ENTITY_ID_STRICT = /^[a-z0-9_]+\.[a-z0-9_]+$/
const ANCHORED_DELAY_TEMPLATE =
  /^\{\{ \[0, \((\d+(?:\.\d{1,3})?) - \(as_timestamp\(now\(\)\) - show_start_ts\)\) \| round\(3\)\] \| max \}\}$/
const SHOW_START_TEMPLATE = '{{ as_timestamp(now()) }}'
const HMS_DELAY = /^\d{1,3}:[0-5]\d:[0-5]\d$/
// eslint-disable-next-line no-control-regex
const CTRL_OR_BRACE = /[\u0000-\u001f\u007f{}]/
const LIFX_PULSE_MODES = new Set(['blink', 'breathe', 'ping', 'strobe', 'solid'])

const own = (obj: object, key: string): boolean => Object.prototype.hasOwnProperty.call(obj, key)

export const isPlainObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

export const isScratchId = (id: string): boolean =>
  id.startsWith(SCRATCH_PREFIX) && id.length > SCRATCH_PREFIX.length && PATTERNS.scriptObjectId.test(id)

export const isPrefixId = (id: string, scriptPrefix: string): boolean =>
  id.startsWith(scriptPrefix) && id.length > scriptPrefix.length && PATTERNS.scriptObjectId.test(id)

/** Check an object tree has no forbidden prototype keys anywhere (own properties only). */
export const hasForbiddenKeys = (value: unknown, depth = 0): boolean => {
  if (depth > 32) return true
  if (Array.isArray(value)) return value.some(item => hasForbiddenKeys(item, depth + 1))
  if (!isPlainObject(value)) return false
  for (const key of Object.keys(value)) {
    if (FORBIDDEN_KEYS.has(key)) return true
    if (hasForbiddenKeys(value[key], depth + 1)) return true
  }
  return false
}

/**
 * Deterministic UTF-8 canonical JSON: recursive sorted own keys, no whitespace, `JSON.stringify` numbers/strings.
 * `undefined` properties in objects are omitted; `undefined` items in arrays serialize as `null`.
 */
export const canonicalJson = (value: unknown): string => {
  if (value === null || typeof value !== 'object') {
    return JSON.stringify(value) ?? 'null'
  }
  if (Array.isArray(value)) {
    return `[${value.map(item => (item === undefined ? 'null' : canonicalJson(item))).join(',')}]`
  }
  const obj = value as Record<string, unknown>
  const keys = Object.keys(obj)
    .filter(k => !FORBIDDEN_KEYS.has(k) && obj[k] !== undefined)
    .sort()
  return `{${keys.map(k => `${JSON.stringify(k)}:${canonicalJson(obj[k])}`).join(',')}}`
}

const isBraceAndCtrlFree = (value: unknown): value is string =>
  typeof value === 'string' && !CTRL_OR_BRACE.test(value)

const isFiniteInRange = (value: unknown, min: number, max: number): value is number =>
  typeof value === 'number' && Number.isFinite(value) && value >= min && value <= max

const isIntInRange = (value: unknown, min: number, max: number): value is number =>
  typeof value === 'number' && Number.isInteger(value) && value >= min && value <= max

const isRgbColor = (value: unknown): boolean =>
  Array.isArray(value) &&
  value.length === 3 &&
  value.every(channel => isIntInRange(channel, 0, 255))

const assertCleanKeyNames = (obj: Record<string, unknown>, allowAllowedTemplateString = false): boolean => {
  for (const key of Object.keys(obj)) {
    if (FORBIDDEN_KEYS.has(key) || CTRL_OR_BRACE.test(key)) return false
    if (!allowAllowedTemplateString && typeof obj[key] === 'string' && CTRL_OR_BRACE.test(obj[key] as string)) {
      return false
    }
  }
  return true
}

// ---------------------------------------------------------------------------------------------
// Show-script validation (ADR-007 section 2.1, section 4.3 R3, section 5 G6a)
// ---------------------------------------------------------------------------------------------

export type ConfigValidationResult =
  | { ok: true }
  | { ok: false; reason: string }

const fail = (reason: string): ConfigValidationResult => ({ ok: false, reason })

const MAX_SCRIPT_STEPS = 5000
const MAX_SCRIPT_DEPTH = 4

const REJECTED_STEP_KEYS = new Set([
  'device_id',
  'event',
  'scene',
  'repeat',
  'choose',
  'if',
  'wait_template',
  'wait_for_trigger',
  'stop',
  'condition',
  'service_template',
  'data_template',
  'entity_id',
])

const ALLOWED_LIGHT_SERVICES = new Set([
  'light.turn_on',
  'light.turn_off',
  'lifx.effect_pulse',
  'lifx.effect_colorloop',
  'lifx.effect_morph',
  'lifx.effect_flame',
  'lifx.effect_stop',
])

const ALLOWED_SWITCH_SERVICES = new Set(['switch.turn_on', 'switch.turn_off'])

const isValidAnchoredDelayTemplate = (value: string, maxSeconds: number): boolean => {
  const m = ANCHORED_DELAY_TEMPLATE.exec(value)
  if (!m) return false
  const num = Number(m[1])
  return Number.isFinite(num) && num >= 0 && num <= maxSeconds
}

const validateDelayValue = (
  delay: unknown,
  allowLegacy: boolean,
  maxSeconds = 86400,
  allowTemplates = true
): ConfigValidationResult => {
  if (typeof delay === 'number') {
    if (!allowLegacy) return fail('delay must be an object { seconds } in deploy bodies')
    return isFiniteInRange(delay, 0, maxSeconds) ? { ok: true } : fail('numeric delay out of range')
  }
  if (typeof delay === 'string') {
    if (!allowLegacy) return fail('string delay is only allowed in legacy pre-images')
    if (!allowTemplates) return fail('scratch script delay must be strictly numeric 0..60')
    if (!HMS_DELAY.test(delay)) return fail('string delay must match HH:MM:SS')
    const [h, m, s] = delay.split(':').map(Number)
    return h * 3600 + m * 60 + s <= maxSeconds ? { ok: true } : fail('string delay exceeds limit')
  }
  if (!isPlainObject(delay)) return fail('delay must be an object')
  if (!assertCleanKeyNames(delay, allowTemplates)) return fail('delay has forbidden characters in keys')
  const keys = Object.keys(delay)
  if (keys.length === 0) return fail('delay object must not be empty')

  if (!allowLegacy) {
    if (keys.length !== 1 || keys[0] !== 'seconds') {
      return fail('delay must contain only "seconds"')
    }
    const sec = delay.seconds
    if (typeof sec === 'string') {
      if (!allowTemplates) return fail('scratch script delay must be strictly numeric 0..60')
      return isValidAnchoredDelayTemplate(sec, maxSeconds)
        ? { ok: true }
        : fail('delay.seconds template does not match the anchored delay format or exceeds limit')
    }
    return isFiniteInRange(sec, 0, maxSeconds) ? { ok: true } : fail('delay.seconds out of range')
  }

  const allowedParts = new Set(['hours', 'minutes', 'seconds', 'milliseconds'])
  let totalSeconds = 0
  let hasTemplate = false
  for (const key of keys) {
    if (!allowedParts.has(key)) return fail(`disallowed delay key "${key}"`)
    const val = delay[key]
    if (key === 'seconds' && typeof val === 'string') {
      if (!allowTemplates) return fail('scratch script delay must be strictly numeric 0..60')
      if (!isValidAnchoredDelayTemplate(val, maxSeconds)) {
        return fail('delay.seconds template does not match the anchored delay format or exceeds limit')
      }
      hasTemplate = true
      continue
    }
    const limit = key === 'milliseconds' ? maxSeconds * 1000 : key === 'minutes' ? maxSeconds / 60 : key === 'hours' ? maxSeconds / 3600 : maxSeconds
    if (!isFiniteInRange(val, 0, limit)) return fail(`delay.${key} out of range`)
    totalSeconds +=
      key === 'milliseconds' ? val / 1000 : key === 'minutes' ? val * 60 : key === 'hours' ? val * 3600 : val
  }
  if (!hasTemplate && totalSeconds > maxSeconds) return fail('delay total exceeds limit')
  return { ok: true }
}

const validateServiceData = (
  service: string,
  data: unknown
): ConfigValidationResult => {
  if (data === undefined) return { ok: true }
  if (!isPlainObject(data)) return fail('service data must be an object')
  if (own(data, 'entity_id')) return fail('entity_id is not allowed inside service data')
  if (!assertCleanKeyNames(data, false)) return fail('service data contains forbidden keys, braces, or control characters')

  const keys = Object.keys(data)
  if (
    service === 'switch.turn_on' ||
    service === 'switch.turn_off' ||
    service === 'lifx.effect_stop' ||
    service === 'script.turn_on'
  ) {
    if (keys.length > 0) {
      return fail(`${service} does not accept data`)
    }
    return { ok: true }
  }

  switch (service) {
    case 'light.turn_on': {
      for (const k of keys) {
        const v = data[k]
        if (k === 'brightness') {
          if (!isIntInRange(v, 0, 255)) return fail('light.turn_on brightness must be an integer 0-255')
        } else if (k === 'rgb_color') {
          if (!isRgbColor(v)) return fail('light.turn_on rgb_color must be three integers 0-255')
        } else if (k === 'transition') {
          if (!isFiniteInRange(v, 0, 300)) return fail('light.turn_on transition must be 0-300')
        } else if (k === 'effect') {
          if (!isBraceAndCtrlFree(v) || v.length === 0) return fail('light.turn_on effect must be a clean string')
        } else {
          return fail(`disallowed light.turn_on data key "${k}"`)
        }
      }
      return { ok: true }
    }
    case 'light.turn_off': {
      for (const k of keys) {
        if (k === 'transition') {
          if (!isFiniteInRange(data[k], 0, 300)) return fail('light.turn_off transition must be 0-300')
        } else {
          return fail(`disallowed light.turn_off data key "${k}"`)
        }
      }
      return { ok: true }
    }
    case 'lifx.effect_pulse': {
      for (const k of keys) {
        const v = data[k]
        if (k === 'mode') {
          if (typeof v !== 'string' || !LIFX_PULSE_MODES.has(v)) return fail('invalid lifx.effect_pulse mode')
        } else if (k === 'period') {
          if (!isFiniteInRange(v, 0, 86400)) return fail('lifx.effect_pulse period out of range')
        } else if (k === 'cycles') {
          if (!isFiniteInRange(v, 0, 86400)) return fail('lifx.effect_pulse cycles out of range')
        } else if (k === 'rgb_color') {
          if (!isRgbColor(v)) return fail('lifx.effect_pulse rgb_color must be three integers 0-255')
        } else if (k === 'brightness') {
          if (!isIntInRange(v, 0, 255)) return fail('lifx.effect_pulse brightness must be an integer 0-255')
        } else {
          return fail(`disallowed lifx.effect_pulse data key "${k}"`)
        }
      }
      return { ok: true }
    }
    case 'lifx.effect_colorloop': {
      for (const k of keys) {
        const v = data[k]
        if (k === 'period' || k === 'change') {
          if (!isFiniteInRange(v, 0, 86400)) return fail(`lifx.effect_colorloop ${k} out of range`)
        } else if (k === 'brightness') {
          // yamlGenerator.ts emits brightness (0-255) on lifx.effect_colorloop when set on the cue.
          if (!isIntInRange(v, 0, 255)) return fail('lifx.effect_colorloop brightness must be an integer 0-255')
        } else {
          return fail(`disallowed lifx.effect_colorloop data key "${k}"`)
        }
      }
      return { ok: true }
    }
    case 'lifx.effect_morph':
    case 'lifx.effect_flame': {
      for (const k of keys) {
        if (k === 'speed') {
          if (!isFiniteInRange(data[k], 0, 86400)) return fail(`${service} speed out of range`)
        } else {
          return fail(`disallowed ${service} data key "${k}"`)
        }
      }
      return { ok: true }
    }
    case 'select.select_option': {
      for (const k of keys) {
        if (k === 'option') {
          if (!isBraceAndCtrlFree(data[k])) return fail('select.select_option option must be a clean string')
        } else {
          return fail(`disallowed select.select_option data key "${k}"`)
        }
      }
      return { ok: true }
    }
    default:
      return fail(`service "${service}" is not allowed`)
  }
}

const validateServiceStep = (
  step: Record<string, unknown>,
  allowLegacy: boolean,
  scratchOnly: boolean
): ConfigValidationResult => {
  const hasAction = own(step, 'action')
  const hasService = own(step, 'service')
  if (hasAction && hasService) return fail('step cannot have both action and service')
  if (hasService && !allowLegacy) return fail('step must use "action", not "service"')

  const allowedStepKeys = allowLegacy ? ['action', 'service', 'target', 'data'] : ['action', 'target', 'data']
  for (const key of Object.keys(step)) {
    if (!allowedStepKeys.includes(key)) return fail(`disallowed step key "${key}"`)
  }

  const rawService = hasAction ? step.action : step.service
  if (!isBraceAndCtrlFree(rawService) || !rawService.includes('.')) {
    return fail('step action must be a valid domain.service string')
  }

  if (scratchOnly && rawService !== 'script.turn_on') {
    return fail(`scratch scripts cannot call "${rawService}"`)
  }

  if (!isPlainObject(step.target)) return fail('step target must be an object')
  if (!assertCleanKeyNames(step.target, false)) return fail('target has forbidden keys or characters')
  const targetKeys = Object.keys(step.target)
  if (targetKeys.length !== 1 || targetKeys[0] !== 'entity_id') {
    return fail('target must contain only "entity_id"')
  }
  const entityId = step.target.entity_id
  if (typeof entityId !== 'string' || !ENTITY_ID_STRICT.test(entityId)) {
    return fail('target.entity_id must be a single lowercase domain.object string')
  }

  const [targetDomain, targetObj] = entityId.split('.')
  if (ALLOWED_LIGHT_SERVICES.has(rawService)) {
    if (targetDomain !== 'light') return fail(`${rawService} requires a light.* target`)
  } else if (ALLOWED_SWITCH_SERVICES.has(rawService)) {
    if (targetDomain !== 'switch') return fail(`${rawService} requires a switch.* target`)
  } else if (rawService === 'select.select_option') {
    if (targetDomain !== 'select') return fail('select.select_option requires a select.* target')
  } else if (rawService === 'script.turn_on') {
    if (targetDomain !== 'script' || !PATTERNS.scriptObjectId.test(targetObj)) {
      return fail('script.turn_on requires a valid script.<id> target')
    }
    if (scratchOnly && !isScratchId(targetObj)) {
      return fail('scratch script may only call tmp_designer_* scripts')
    }
  } else {
    return fail(`service "${rawService}" is not allowed`)
  }

  return validateServiceData(rawService, step.data)
}

const validateShowSequence = (
  steps: unknown,
  allowLegacy: boolean,
  scratchOnly: boolean
): ConfigValidationResult => {
  if (!Array.isArray(steps)) return fail('sequence must be an array')
  let totalSteps = 0

  const walk = (list: unknown[], depth: number): ConfigValidationResult => {
    for (const item of list) {
      totalSteps += 1
      if (totalSteps > MAX_SCRIPT_STEPS) return fail(`script exceeds ${MAX_SCRIPT_STEPS} steps`)
      if (!isPlainObject(item)) return fail('every step must be an object')
      if (hasForbiddenKeys(item, 1)) return fail('step contains forbidden prototype keys')

      for (const k of Object.keys(item)) {
        if (FORBIDDEN_KEYS.has(k) || CTRL_OR_BRACE.test(k)) return fail(`invalid step key "${k}"`)
        if (REJECTED_STEP_KEYS.has(k)) return fail(`disallowed step key "${k}"`)
      }

      const keys = Object.keys(item)
      if (own(item, 'delay')) {
        if (keys.length !== 1) return fail('delay step must have only the "delay" key')
        const dRes = validateDelayValue(item.delay, allowLegacy, scratchOnly ? 60 : 86400, !scratchOnly)
        if (!dRes.ok) return dRes
        continue
      }
      if (own(item, 'parallel')) {
        if (keys.length !== 1) return fail('parallel step must have only the "parallel" key')
        if (!Array.isArray(item.parallel)) return fail('parallel must be an array')
        if (depth + 1 > MAX_SCRIPT_DEPTH) return fail(`nesting depth exceeds ${MAX_SCRIPT_DEPTH}`)
        const pRes = walk(item.parallel, depth + 1)
        if (!pRes.ok) return pRes
        continue
      }
      if (own(item, 'sequence')) {
        if (keys.length !== 1) return fail('sequence step must have only the "sequence" key')
        if (!Array.isArray(item.sequence)) return fail('sequence must be an array')
        if (depth + 1 > MAX_SCRIPT_DEPTH) return fail(`nesting depth exceeds ${MAX_SCRIPT_DEPTH}`)
        const sRes = walk(item.sequence, depth + 1)
        if (!sRes.ok) return sRes
        continue
      }
      if (own(item, 'action') || own(item, 'service')) {
        const svcRes = validateServiceStep(item, allowLegacy, scratchOnly)
        if (!svcRes.ok) return svcRes
        continue
      }
      return fail('step is not an allowed delay, parallel, sequence, or service call')
    }
    return { ok: true }
  }

  return walk(steps, 0)
}

const validateScriptCommon = (
  config: unknown,
  options: { allowLegacy: boolean },
  scratchOnly: boolean
): ConfigValidationResult => {
  if (!isPlainObject(config)) return fail('script config must be an object')
  if (hasForbiddenKeys(config)) return fail('script config contains forbidden keys')

  const allowedTop = options.allowLegacy
    ? ['alias', 'description', 'icon', 'mode', 'variables', 'sequence']
    : ['alias', 'description', 'mode', 'variables', 'sequence']

  for (const key of Object.keys(config)) {
    if (CTRL_OR_BRACE.test(key)) return fail(`invalid top-level key "${key}"`)
    if (!allowedTop.includes(key)) return fail(`disallowed top-level key "${key}"`)
  }

  if (!options.allowLegacy && !own(config, 'alias')) return fail('alias is required')
  if (own(config, 'alias') && !isBraceAndCtrlFree(config.alias)) return fail('alias must be a clean string')
  if (own(config, 'description') && !isBraceAndCtrlFree(config.description)) {
    return fail('description must be a clean string')
  }
  if (own(config, 'icon') && !isBraceAndCtrlFree(config.icon)) return fail('icon must be a clean string')

  if (own(config, 'mode')) {
    if (config.mode !== 'single' && config.mode !== 'restart') {
      return fail('mode must be "single" or "restart"')
    }
  } else if (!options.allowLegacy) {
    return fail('mode is required')
  }

  if (own(config, 'variables')) {
    if (!isPlainObject(config.variables)) return fail('variables must be an object')
    const vKeys = Object.keys(config.variables)
    for (const vk of vKeys) {
      if (vk !== 'show_start_ts') return fail(`disallowed variable "${vk}"`)
      if (config.variables.show_start_ts !== SHOW_START_TEMPLATE) {
        return fail('variables.show_start_ts must be "{{ as_timestamp(now()) }}"')
      }
    }
    if (!options.allowLegacy && !scratchOnly && vKeys.length === 0) {
      return fail('variables.show_start_ts is required')
    }
  } else if (!options.allowLegacy && !scratchOnly) {
    return fail('variables is required')
  }

  if (!own(config, 'sequence')) return fail('sequence is required')
  return validateShowSequence(config.sequence, options.allowLegacy, scratchOnly)
}

/**
 * Single definition of "this stored or submitted script only does show things" (ADR-007 section 2.1).
 * `allowLegacy: true` permits stored legacy configs (`service:` steps, optional mode/variables/description/icon,
 * numeric/HMS/object delays); `allowLegacy: false` enforces deploy G6a rules (`action:` only, anchored template/seconds).
 */
export const isShowScriptConfig = (
  config: unknown,
  options: { allowLegacy: boolean }
): ConfigValidationResult => validateScriptCommon(config, options, false)

/**
 * Validation for `tmp_designer_*` scratch scripts (ADR-007 R3 & G6a): only delay (<=60s), parallel,
 * nested sequence, and `script.turn_on` targeting `script.tmp_designer_*`. Never a light action.
 */
export const isScratchScriptConfig = (
  config: unknown,
  options: { allowLegacy: boolean }
): ConfigValidationResult => validateScriptCommon(config, options, true)

// ---------------------------------------------------------------------------------------------
// Per-song automation classification & validation (ADR-007 sections 2, 4.3 R3, 5 G6a)
// ---------------------------------------------------------------------------------------------

export type PerSongAutomationResult =
  | { ok: true; songKey: string; scriptIds: string[] }
  | { ok: false; reason: string }

const extractSingleScriptCall = (
  step: unknown,
  allowLegacy: boolean
): { ok: true; scriptId: string } | { ok: false; reason: string } => {
  if (!isPlainObject(step)) return { ok: false, reason: 'action step must be an object' }
  if (hasForbiddenKeys(step, 1)) return { ok: false, reason: 'action step has forbidden keys' }
  const hasAction = own(step, 'action')
  const hasService = own(step, 'service')
  if (hasAction && hasService) return { ok: false, reason: 'action step has both action and service' }
  if (hasService && !allowLegacy) return { ok: false, reason: 'automation action must use "action", not "service"' }
  const rawAction = hasAction ? step.action : step.service
  if (!isBraceAndCtrlFree(rawAction)) return { ok: false, reason: 'action name missing or contains braces/control chars' }

  if (!allowLegacy) {
    if (rawAction !== 'script.turn_on') return { ok: false, reason: 'automation action must be script.turn_on' }
    for (const k of Object.keys(step)) {
      if (k !== 'action' && k !== 'target') return { ok: false, reason: `disallowed action key "${k}"` }
    }
    if (!isPlainObject(step.target)) return { ok: false, reason: 'action target must be an object' }
    const tKeys = Object.keys(step.target)
    if (tKeys.length !== 1 || tKeys[0] !== 'entity_id') {
      return { ok: false, reason: 'action target must have only entity_id' }
    }
    const entity = step.target.entity_id
    if (typeof entity !== 'string' || !entity.startsWith('script.')) {
      return { ok: false, reason: 'action target.entity_id must be a script.* string' }
    }
    const id = entity.slice('script.'.length)
    if (!PATTERNS.scriptObjectId.test(id)) return { ok: false, reason: 'invalid target script object id' }
    return { ok: true, scriptId: id }
  }

  // Legacy-tolerant check: only plain script calls (script.turn_on with single script.* target, or direct script.<id>)
  const disallowedLegacyKeys = new Set([
    'choose', 'if', 'repeat', 'wait_template', 'wait_for_trigger', 'stop', 'condition',
    'delay', 'device_id', 'event', 'scene', 'service_template', 'data_template',
  ])
  for (const k of Object.keys(step)) {
    if (CTRL_OR_BRACE.test(k) || disallowedLegacyKeys.has(k)) {
      return { ok: false, reason: `disallowed automation action key "${k}"` }
    }
  }
  if (rawAction === 'script.turn_on') {
    for (const k of Object.keys(step)) {
      if (!['action', 'service', 'target', 'data', 'entity_id', 'alias', 'enabled'].includes(k)) {
        return { ok: false, reason: `disallowed script.turn_on key "${k}"` }
      }
      if (k === 'alias' && !isBraceAndCtrlFree(step.alias)) return { ok: false, reason: 'invalid action alias' }
      if (k === 'enabled' && typeof step.enabled !== 'boolean') {
        return { ok: false, reason: 'action enabled must be boolean' }
      }
    }
    const candidates: unknown[] = []
    if (isPlainObject(step.target)) {
      for (const tk of Object.keys(step.target)) {
        if (tk !== 'entity_id') return { ok: false, reason: `disallowed target key "${tk}"` }
      }
      if (own(step.target, 'entity_id')) candidates.push(step.target.entity_id)
    } else if (own(step, 'target')) {
      return { ok: false, reason: 'target must be an object' }
    }
    if (isPlainObject(step.data)) {
      for (const dk of Object.keys(step.data)) {
        if (dk !== 'entity_id') return { ok: false, reason: `disallowed data key "${dk}"` }
      }
      if (own(step.data, 'entity_id')) candidates.push(step.data.entity_id)
    } else if (own(step, 'data')) {
      return { ok: false, reason: 'data must be an object' }
    }
    if (own(step, 'entity_id')) candidates.push(step.entity_id)

    if (candidates.length !== 1 || typeof candidates[0] !== 'string') {
      return { ok: false, reason: 'script.turn_on must name one single script.* entity_id string' }
    }
    const entity = candidates[0]
    if (!entity.startsWith('script.')) return { ok: false, reason: 'target must be script.*' }
    const id = entity.slice('script.'.length)
    if (!PATTERNS.scriptObjectId.test(id)) return { ok: false, reason: 'invalid script object id' }
    return { ok: true, scriptId: id }
  }

  if (rawAction.startsWith('script.')) {
    const id = rawAction.slice('script.'.length)
    if (id === 'turn_off' || id === 'toggle' || id === 'reload') {
      return { ok: false, reason: `${rawAction} is not a script execution call` }
    }
    if (!PATTERNS.scriptObjectId.test(id)) return { ok: false, reason: 'invalid direct script call id' }
    for (const k of Object.keys(step)) {
      if (!['action', 'service', 'alias', 'enabled'].includes(k)) {
        return { ok: false, reason: `disallowed direct script call key "${k}"` }
      }
      if (k === 'alias' && !isBraceAndCtrlFree(step.alias)) return { ok: false, reason: 'invalid action alias' }
      if (k === 'enabled' && typeof step.enabled !== 'boolean') {
        return { ok: false, reason: 'action enabled must be boolean' }
      }
    }
    return { ok: true, scriptId: id }
  }

  return { ok: false, reason: `action "${rawAction}" is not a plain script call` }
}

/**
 * Check whether an automation config is a valid per-song MQTT automation.
 * When `allowLegacy: false` (deploy G6a), requires the exact modern JSON schema.
 * When `allowLegacy: true` (discovery & R3 restore/rollback), accepts HA legacy singular keys (`trigger`/`condition`/`action`, `platform: mqtt`).
 */
export const isPerSongAutomationConfig = (
  config: unknown,
  playTopic: string,
  options: { allowLegacy: boolean; requireScratch?: boolean; expectedId?: string }
): PerSongAutomationResult => {
  if (!isPlainObject(config)) return { ok: false, reason: 'automation config must be an object' }
  if (hasForbiddenKeys(config)) return { ok: false, reason: 'automation config has forbidden keys' }

  const { allowLegacy, requireScratch = false, expectedId } = options
  const allowedKeys = allowLegacy
    ? ['id', 'alias', 'description', 'mode', 'triggers', 'trigger', 'conditions', 'condition', 'actions', 'action']
    : ['id', 'alias', 'description', 'mode', 'triggers', 'conditions', 'actions']

  for (const key of Object.keys(config)) {
    if (CTRL_OR_BRACE.test(key)) return { ok: false, reason: `invalid key "${key}"` }
    if (!allowedKeys.includes(key)) return { ok: false, reason: `disallowed automation key "${key}"` }
  }

  if (allowLegacy) {
    if (own(config, 'triggers') && own(config, 'trigger')) return { ok: false, reason: 'cannot have both triggers and trigger' }
    if (own(config, 'conditions') && own(config, 'condition')) return { ok: false, reason: 'cannot have both conditions and condition' }
    if (own(config, 'actions') && own(config, 'action')) return { ok: false, reason: 'cannot have both actions and action' }
  } else {
    for (const req of allowedKeys) {
      if (!own(config, req)) return { ok: false, reason: `missing required key "${req}"` }
    }
  }

  if (own(config, 'id')) {
    if (typeof config.id !== 'string' || !PATTERNS.automationConfigId.test(config.id)) {
      return { ok: false, reason: 'invalid automation id' }
    }
    if (expectedId !== undefined && config.id !== expectedId) {
      return { ok: false, reason: 'automation body id must equal target id' }
    }
  } else if (!allowLegacy) {
    return { ok: false, reason: 'automation id is required' }
  }

  if (own(config, 'alias') && !isBraceAndCtrlFree(config.alias)) return { ok: false, reason: 'invalid alias' }
  if (own(config, 'description') && !isBraceAndCtrlFree(config.description)) {
    return { ok: false, reason: 'invalid description' }
  }
  if (own(config, 'mode')) {
    if (config.mode !== 'single') return { ok: false, reason: 'automation mode must be "single"' }
  } else if (!allowLegacy) {
    return { ok: false, reason: 'mode is required' }
  }

  // Conditions must be absent or empty
  const rawConditions = own(config, 'conditions') ? config.conditions : config.condition
  if (rawConditions !== undefined) {
    if (!Array.isArray(rawConditions) || rawConditions.length > 0) {
      return { ok: false, reason: 'per-song automation must have no conditions' }
    }
  }

  // Triggers: exactly one mqtt trigger on playTopic with songId payload
  const rawTriggers = own(config, 'triggers') ? config.triggers : config.trigger
  if (!Array.isArray(rawTriggers) || rawTriggers.length !== 1) {
    return { ok: false, reason: 'per-song automation must have exactly one trigger' }
  }
  const trig = rawTriggers[0]
  if (!isPlainObject(trig)) return { ok: false, reason: 'trigger must be an object' }
  if (hasForbiddenKeys(trig, 1)) return { ok: false, reason: 'trigger has forbidden keys' }

  const trigAllowed = allowLegacy ? ['trigger', 'platform', 'topic', 'payload', 'id', 'alias'] : ['trigger', 'topic', 'payload']
  for (const tk of Object.keys(trig)) {
    if (CTRL_OR_BRACE.test(tk) || !trigAllowed.includes(tk)) {
      return { ok: false, reason: `disallowed trigger key "${tk}"` }
    }
  }
  if (own(trig, 'trigger') && own(trig, 'platform')) {
    return { ok: false, reason: 'trigger cannot have both trigger and platform' }
  }
  const trigType = own(trig, 'trigger') ? trig.trigger : trig.platform
  if (trigType !== 'mqtt') return { ok: false, reason: 'trigger must be mqtt' }
  if (trig.topic !== playTopic) return { ok: false, reason: 'trigger topic does not match settings playTopic' }
  if (typeof trig.payload !== 'string' || !PATTERNS.songId.test(trig.payload)) {
    return { ok: false, reason: 'trigger payload must be a valid songId' }
  }
  if (requireScratch && !trig.payload.startsWith(SCRATCH_PREFIX)) {
    return { ok: false, reason: 'scratch automation payload must start with tmp_designer_' }
  }
  if (own(trig, 'id') && !isBraceAndCtrlFree(trig.id)) return { ok: false, reason: 'invalid trigger id' }
  if (own(trig, 'alias') && !isBraceAndCtrlFree(trig.alias)) return { ok: false, reason: 'invalid trigger alias' }

  // Actions: script calls only (exactly 1 in deploy bodies)
  const rawActions = own(config, 'actions') ? config.actions : config.action
  if (!Array.isArray(rawActions) || rawActions.length === 0) {
    return { ok: false, reason: 'per-song automation must have at least one action' }
  }
  if (!allowLegacy && rawActions.length !== 1) {
    return { ok: false, reason: 'deploy automation must have exactly one script.turn_on action' }
  }

  const scriptIds: string[] = []
  for (const step of rawActions) {
    const res = extractSingleScriptCall(step, allowLegacy)
    if (!res.ok) return res
    if (requireScratch && !isScratchId(res.scriptId)) {
      return { ok: false, reason: 'scratch automation may only call tmp_designer_* scripts' }
    }
    scriptIds.push(res.scriptId)
  }

  return { ok: true, songKey: trig.payload, scriptIds }
}

// ---------------------------------------------------------------------------------------------
// Exclusion resolution & child extraction (ADR-007 section 2, ADR-008 0.3)
// ---------------------------------------------------------------------------------------------

export interface ResolvedAutomationMatch {
  resolved: true
  entityId: string
  configId: string
  alias: string
  running: boolean
}

export interface UnresolvedAutomationMatch {
  resolved: false
  reason: string
  candidates: string[]
}

export type AutomationResolveResult = ResolvedAutomationMatch | UnresolvedAutomationMatch

export const resolveAutomationRef = (
  states: readonly HaStateLike[],
  ref: AutomationRef
): AutomationResolveResult => {
  const automations = states.filter(s => s.entity_id.startsWith('automation.'))
  let matches: HaStateLike[]
  if (ref.id !== '') {
    matches = automations.filter(s => String(s.attributes?.id ?? '') === ref.id)
  } else {
    matches = automations.filter(s => String(s.attributes?.friendly_name ?? '') === ref.alias)
  }

  if (matches.length === 0) {
    return {
      resolved: false,
      reason: ref.id !== '' ? `no automation with config id "${ref.id}"` : `no automation with alias "${ref.alias}"`,
      candidates: [],
    }
  }
  if (matches.length > 1) {
    return {
      resolved: false,
      reason: `multiple automations match (${matches.length})`,
      candidates: matches.map(m => m.entity_id),
    }
  }

  const match = matches[0]
  const configId = typeof match.attributes?.id === 'string' ? match.attributes.id : String(match.attributes?.id ?? '')
  if (!PATTERNS.automationConfigId.test(configId)) {
    return {
      resolved: false,
      reason: `matched automation ${match.entity_id} has invalid or missing attributes.id`,
      candidates: [match.entity_id],
    }
  }
  const alias = typeof match.attributes?.friendly_name === 'string' ? match.attributes.friendly_name : match.entity_id
  return {
    resolved: true,
    entityId: match.entity_id,
    configId,
    alias,
    running: isRunningState(match),
  }
}

export interface ResolvedExclusions {
  loop: AutomationResolveResult
  off: { configured: false } | ({ configured: true } & AutomationResolveResult)
}

export const resolveShowExclusions = (
  states: readonly HaStateLike[],
  settings: InstallationSettings
): ResolvedExclusions => ({
  loop: resolveAutomationRef(states, settings.playlistLoop),
  off: settings.offAutomation
    ? { configured: true, ...resolveAutomationRef(states, settings.offAutomation) }
    : { configured: false },
})

export interface ExtractedScriptRefs {
  scriptIds: string[]
  templatedRefs: string[]
}

/**
 * Walk a script `sequence` (into `parallel` and `sequence` blocks, in both `action` and legacy `service`
 * forms) to collect called `script.<id>` object ids and flag any templated `script.*` targets.
 */
export const extractChildScriptIds = (sequence: unknown): ExtractedScriptRefs => {
  const scriptIds: string[] = []
  const seen = new Set<string>()
  const templatedRefs: string[] = []

  const addId = (id: string) => {
    if (!seen.has(id)) {
      seen.add(id)
      scriptIds.push(id)
    }
  }

  const inspectEntitySpec = (raw: unknown) => {
    if (typeof raw === 'string') {
      if (raw.includes('{{') || raw.includes('{%')) {
        if (raw.toLowerCase().includes('script.')) templatedRefs.push(raw)
        return
      }
      for (const part of raw.split(',').map(p => p.trim()).filter(Boolean)) {
        if (part.startsWith('script.')) {
          const id = part.slice('script.'.length)
          if (PATTERNS.scriptObjectId.test(id)) addId(id)
        }
      }
    } else if (Array.isArray(raw)) {
      for (const item of raw) inspectEntitySpec(item)
    }
  }

  const walk = (nodes: unknown, depth: number) => {
    if (depth > 16 || !Array.isArray(nodes)) return
    for (const node of nodes) {
      if (!isPlainObject(node)) continue
      if (Array.isArray(node.parallel)) walk(node.parallel, depth + 1)
      if (Array.isArray(node.sequence)) walk(node.sequence, depth + 1)

      const rawAction = typeof node.action === 'string'
        ? node.action
        : typeof node.service === 'string'
          ? node.service
          : ''
      if (!rawAction) continue
      if (rawAction.includes('{{') || rawAction.includes('{%')) {
        if (rawAction.toLowerCase().includes('script.')) templatedRefs.push(rawAction)
        continue
      }
      if (rawAction === 'script.turn_on') {
        const target = isPlainObject(node.target) ? node.target : {}
        const data = isPlainObject(node.data) ? node.data : {}
        inspectEntitySpec(target.entity_id)
        inspectEntitySpec(data.entity_id)
        inspectEntitySpec(node.entity_id)
      } else if (rawAction.startsWith('script.')) {
        const id = rawAction.slice('script.'.length)
        if (id !== 'turn_off' && id !== 'toggle' && id !== 'reload' && PATTERNS.scriptObjectId.test(id)) {
          addId(id)
        }
      }
    }
  }

  walk(sequence, 0)
  return { scriptIds, templatedRefs }
}

// ---------------------------------------------------------------------------------------------
// Discovery & per-show plan closure (ADR-007 section 2 steps 1-6)
// ---------------------------------------------------------------------------------------------

export interface UnscannedAutomation {
  entityId: string
  alias: string
  configId?: string
  reason: string
}

export interface DiscoveredPerSongAutomation {
  configId: string
  entityId: string
  alias: string
  songKey: string
  scriptIds: string[]
  config: Record<string, unknown>
  sha256: string
}

export interface DiscoveryResult {
  loop: ResolvedAutomationMatch
  off: { configured: false } | ({ configured: true } & ResolvedAutomationMatch)
  perSongAutomations: DiscoveredPerSongAutomation[]
  unscannedAutomations: UnscannedAutomation[]
  /** Any non-loop/non-off automation that was read cleanly but did not classify as per-song. */
  nonSongCount: number
  requestsMade: number
  scriptPrefix?: string
}

export interface ConfigFetchResult {
  status: number // 200 or 404; any other failure throws
  config?: Record<string, unknown>
}

export interface DiscoveryCallbacks {
  readStates: () => Promise<HaStateLike[]>
  readAutomationConfig: (id: string) => Promise<ConfigFetchResult>
  hashCanonical: (canonical: string) => string
  onProgress?: (done: number, total: number, currentId?: string) => void
  shouldCancel?: () => boolean
}

export class GraphUnavailableError extends Error {
  constructor(message: string, readonly code = 'graph-unavailable') {
    super(message)
    this.name = 'GraphUnavailableError'
  }
}

export const discoverPerSongAutomations = async (
  settings: InstallationSettings,
  cb: DiscoveryCallbacks
): Promise<DiscoveryResult> => {
  const states = await cb.readStates()
  const exclusions = resolveShowExclusions(states, settings)
  if (!exclusions.loop.resolved) {
    throw new GraphUnavailableError(`playlistLoop unresolved: ${exclusions.loop.reason}`, 'loop-unresolved')
  }
  if (exclusions.off.configured && !exclusions.off.resolved) {
    throw new GraphUnavailableError(`offAutomation unresolved: ${exclusions.off.reason}`, 'off-unresolved')
  }

  const excludedEntityIds = new Set<string>([exclusions.loop.entityId])
  const excludedConfigIds = new Set<string>([exclusions.loop.configId])
  if (exclusions.off.configured && exclusions.off.resolved) {
    excludedEntityIds.add(exclusions.off.entityId)
    excludedConfigIds.add(exclusions.off.configId)
  }

  const candidates = states.filter(
    s => s.entity_id.startsWith('automation.') && !excludedEntityIds.has(s.entity_id)
  )

  const unscannedAutomations: UnscannedAutomation[] = []
  const perSongAutomations: DiscoveredPerSongAutomation[] = []
  let nonSongCount = 0
  let requestsMade = 0

  for (let i = 0; i < candidates.length; i++) {
    if (cb.shouldCancel?.()) throw new GraphUnavailableError('cancelled', 'cancelled')
    const state = candidates[i]
    const alias = typeof state.attributes?.friendly_name === 'string'
      ? state.attributes.friendly_name
      : state.entity_id
    const rawId = state.attributes?.id
    const configId = typeof rawId === 'string' ? rawId : typeof rawId === 'number' ? String(rawId) : ''

    if (!configId || !PATTERNS.automationConfigId.test(configId)) {
      unscannedAutomations.push({
        entityId: state.entity_id,
        alias,
        reason: configId ? 'automation id outside allowed character class' : 'no attributes.id',
      })
      continue
    }
    if (excludedConfigIds.has(configId)) continue

    cb.onProgress?.(i, candidates.length, `automation.${configId}`)
    requestsMade += 1
    const res = await cb.readAutomationConfig(configId)
    if (res.status === 404) {
      unscannedAutomations.push({
        entityId: state.entity_id,
        alias,
        configId,
        reason: 'config not found (404)',
      })
      continue
    }
    if (res.status !== 200 || !isPlainObject(res.config)) {
      throw new GraphUnavailableError(`automation config ${configId} returned ${res.status}`)
    }

    const cls = isPerSongAutomationConfig(res.config, settings.mqtt.playTopic, { allowLegacy: true })
    if (cls.ok) {
      perSongAutomations.push({
        configId,
        entityId: state.entity_id,
        alias,
        songKey: cls.songKey,
        scriptIds: cls.scriptIds,
        config: res.config,
        sha256: cb.hashCanonical(canonicalJson(res.config)),
      })
    } else {
      nonSongCount += 1
    }
  }

  return {
    loop: exclusions.loop,
    off: exclusions.off,
    perSongAutomations,
    unscannedAutomations,
    nonSongCount,
    requestsMade,
    scriptPrefix: settings.scriptPrefix,
  }
}

export interface PlanPreImage {
  kind: 'script' | 'automation'
  id: string
  config: Record<string, unknown>
  sha256: string
}

export interface RefusedScriptInfo {
  id: string
  reason: string
}

export interface ShowPlanResult {
  songKey: string
  matchedAutomation: {
    configId: string
    entityId: string
    alias: string
    sha256: string
  } | null
  rootId: string | null
  childIds: string[]
  allowedScriptIds: string[]
  allowedAutomationIds: string[]
  refusedScripts: RefusedScriptInfo[]
  danglingIds: string[]
  sharedIds: string[]
  grandchildWarnings: string[]
  templatedRefs: string[]
  unscannedAutomations: UnscannedAutomation[]
  sharingChecked: boolean
  sharingNote: string
  coordinatorUnitValid: boolean
  preImages: Record<string, PlanPreImage>
  existingPayloads: string[]
  requestsMade: number
}

export interface PlanCallbacks {
  readScriptConfig: (id: string) => Promise<ConfigFetchResult>
  hashCanonical: (canonical: string) => string
  /** Optional map of ALL scripts from a fresh evidence export, used only to remove shared children. */
  exportScripts?: ReadonlyMap<string, Record<string, unknown>>
  /** Script prefix for enforcing prefix-tier automation root restrictions (falls back to discovery.scriptPrefix). */
  scriptPrefix?: string
  /** Optional explicit allowlist of non-prefix script ids accepted as roots/children. */
  allowedRootIds?: ReadonlySet<string>
  onProgress?: (done: number, total: number, currentId?: string) => void
  shouldCancel?: () => boolean
}

export const filterSharedChildren = (
  childIds: readonly string[],
  matchedSongKey: string,
  rootId: string,
  discovery: DiscoveryResult,
  exportScripts: ReadonlyMap<string, Record<string, unknown>>
): { kept: string[]; shared: string[] } => {
  const childSet = new Set(childIds)
  const sharedSet = new Set<string>()

  // Any OTHER per-song automation referencing one of these children directly
  for (const auto of discovery.perSongAutomations) {
    if (auto.songKey === matchedSongKey) continue
    for (const sid of auto.scriptIds) {
      if (childSet.has(sid)) sharedSet.add(sid)
    }
  }

  // Any script in the export that is NOT our root and NOT one of these children referencing a child
  for (const [otherId, cfg] of exportScripts.entries()) {
    if (otherId === rootId || childSet.has(otherId)) continue
    const refs = extractChildScriptIds(cfg.sequence)
    for (const refId of refs.scriptIds) {
      if (childSet.has(refId)) sharedSet.add(refId)
    }
  }

  return {
    kept: childIds.filter(id => !sharedSet.has(id)),
    shared: childIds.filter(id => sharedSet.has(id)),
  }
}

export const computeShowPlan = async (
  songKey: string,
  discovery: DiscoveryResult,
  cb: PlanCallbacks
): Promise<ShowPlanResult> => {
  if (!PATTERNS.songId.test(songKey)) {
    throw new GraphUnavailableError('invalid songKey', 'invalid-song-key')
  }

  const matches = discovery.perSongAutomations.filter(a => a.songKey === songKey)
  if (matches.length > 1) {
    throw new GraphUnavailableError(
      `multiple per-song automations match "${songKey}" (${matches.map(m => m.configId).join(', ')})`,
      'ambiguous-show'
    )
  }

  const existingPayloads = [...new Set(discovery.perSongAutomations.map(a => a.songKey))]
  const preImages: Record<string, PlanPreImage> = {}
  let requestsMade = 0

  if (matches.length === 0) {
    return {
      songKey,
      matchedAutomation: null,
      rootId: null,
      childIds: [],
      allowedScriptIds: [],
      allowedAutomationIds: [],
      refusedScripts: [],
      danglingIds: [],
      sharedIds: [],
      grandchildWarnings: [],
      templatedRefs: [],
      unscannedAutomations: discovery.unscannedAutomations,
      sharingChecked: false,
      sharingNote: 'new show (no existing scripts to check)',
      coordinatorUnitValid: true,
      preImages,
      existingPayloads,
      requestsMade,
    }
  }

  const auto = matches[0]
  preImages[`automation:${auto.configId}`] = {
    kind: 'automation',
    id: auto.configId,
    config: auto.config,
    sha256: auto.sha256,
  }

  if (auto.scriptIds.length !== 1) {
    throw new GraphUnavailableError(
      `per-song automation ${auto.configId} calls ${auto.scriptIds.length} scripts; expected 1`,
      'ambiguous-show'
    )
  }

  const rootId = auto.scriptIds[0]
  if (cb.shouldCancel?.()) throw new GraphUnavailableError('cancelled', 'cancelled')

  // B2: Close escalation where a prefix-id or scratch-id automation pointing at a personal script
  // becomes a plan root (or pulls non-prefix children into A(show)).
  const effectivePrefix = cb.scriptPrefix ?? discovery.scriptPrefix
  const autoIsScratch = isScratchId(auto.configId)
  const autoIsPrefix = effectivePrefix !== undefined && isPrefixId(auto.configId, effectivePrefix)
  const isAllowedScriptForAuto = (id: string): boolean => {
    if (autoIsScratch) return isScratchId(id)
    if (autoIsPrefix) {
      return isPrefixId(id, effectivePrefix!) || isScratchId(id) || (cb.allowedRootIds?.has(id) ?? false)
    }
    if (cb.allowedRootIds !== undefined) {
      return (
        isScratchId(id) ||
        (effectivePrefix !== undefined && isPrefixId(id, effectivePrefix)) ||
        cb.allowedRootIds.has(id)
      )
    }
    return true
  }

  if (!isAllowedScriptForAuto(rootId)) {
    return {
      songKey,
      matchedAutomation: {
        configId: auto.configId,
        entityId: auto.entityId,
        alias: auto.alias,
        sha256: auto.sha256,
      },
      rootId,
      childIds: [],
      allowedScriptIds: [],
      allowedAutomationIds: [auto.configId],
      refusedScripts: [
        {
          id: rootId,
          reason: autoIsScratch
            ? 'scratch automation root must be a tmp_designer_* script'
            : 'automation root must be a prefix, allowlisted, or scratch script',
        },
      ],
      danglingIds: [],
      sharedIds: [],
      grandchildWarnings: [],
      templatedRefs: [],
      unscannedAutomations: discovery.unscannedAutomations,
      sharingChecked: cb.exportScripts !== undefined,
      sharingNote:
        cb.exportScripts !== undefined ? 'checked against evidence export' : 'sharing with other shows was not checked',
      coordinatorUnitValid: false,
      preImages,
      existingPayloads,
      requestsMade,
    }
  }

  cb.onProgress?.(0, 1, `script.${rootId}`)
  requestsMade += 1
  const rootRes = await cb.readScriptConfig(rootId)
  if (rootRes.status === 404) {
    return {
      songKey,
      matchedAutomation: {
        configId: auto.configId,
        entityId: auto.entityId,
        alias: auto.alias,
        sha256: auto.sha256,
      },
      rootId,
      childIds: [],
      allowedScriptIds: [],
      allowedAutomationIds: [auto.configId],
      refusedScripts: [],
      danglingIds: [rootId],
      sharedIds: [],
      grandchildWarnings: [],
      templatedRefs: [],
      unscannedAutomations: discovery.unscannedAutomations,
      sharingChecked: false,
      sharingNote: 'sharing with other shows was not checked',
      coordinatorUnitValid: false,
      preImages,
      existingPayloads,
      requestsMade,
    }
  }
  if (rootRes.status !== 200 || !isPlainObject(rootRes.config)) {
    throw new GraphUnavailableError(`script config ${rootId} returned ${rootRes.status}`)
  }

  const rootConfig = rootRes.config
  const rootSha = cb.hashCanonical(canonicalJson(rootConfig))
  preImages[`script:${rootId}`] = { kind: 'script', id: rootId, config: rootConfig, sha256: rootSha }

  const refusedScripts: RefusedScriptInfo[] = []
  const allowedScriptIds: string[] = []
  const rootCheck = isShowScriptConfig(rootConfig, { allowLegacy: true })
  if (rootCheck.ok) {
    allowedScriptIds.push(rootId)
  } else {
    refusedScripts.push({ id: rootId, reason: rootCheck.reason })
  }

  const extracted = extractChildScriptIds(rootConfig.sequence)
  const rawChildren = extracted.scriptIds.filter(id => id !== rootId)

  // Step 6: sharing check only when a fresh export is supplied
  let childrenToRead = rawChildren
  let sharedIds: string[] = []
  const sharingChecked = cb.exportScripts !== undefined
  if (cb.exportScripts) {
    const filtered = filterSharedChildren(rawChildren, songKey, rootId, discovery, cb.exportScripts)
    childrenToRead = filtered.kept
    sharedIds = filtered.shared
  }

  const danglingIds: string[] = []
  const grandchildWarnings: string[] = []
  const existingChildren: string[] = []

  for (let i = 0; i < childrenToRead.length; i++) {
    if (cb.shouldCancel?.()) throw new GraphUnavailableError('cancelled', 'cancelled')
    const childId = childrenToRead[i]
    if (!isAllowedScriptForAuto(childId)) {
      refusedScripts.push({
        id: childId,
        reason: autoIsScratch
          ? 'scratch automation child must be a tmp_designer_* script'
          : 'child script must be a prefix, allowlisted, or scratch script',
      })
      continue
    }
    cb.onProgress?.(i + 1, childrenToRead.length + 1, `script.${childId}`)
    requestsMade += 1
    const childRes = await cb.readScriptConfig(childId)
    if (childRes.status === 404) {
      danglingIds.push(childId)
      continue
    }
    if (childRes.status !== 200 || !isPlainObject(childRes.config)) {
      throw new GraphUnavailableError(`child script config ${childId} returned ${childRes.status}`)
    }
    const childCfg = childRes.config
    const childSha = cb.hashCanonical(canonicalJson(childCfg))
    preImages[`script:${childId}`] = { kind: 'script', id: childId, config: childCfg, sha256: childSha }
    existingChildren.push(childId)

    const childRefs = extractChildScriptIds(childCfg.sequence)
    if (childRefs.scriptIds.length > 0 || childRefs.templatedRefs.length > 0) {
      grandchildWarnings.push(
        `child ${childId} references further scripts (${[...childRefs.scriptIds, ...childRefs.templatedRefs].join(', ')})`
      )
    }

    const childCheck = isShowScriptConfig(childCfg, { allowLegacy: true })
    if (childCheck.ok) {
      allowedScriptIds.push(childId)
    } else {
      refusedScripts.push({ id: childId, reason: childCheck.reason })
    }
  }

  const coordinatorUnitValid = rootCheck.ok && refusedScripts.length === 0 && sharedIds.length === 0

  return {
    songKey,
    matchedAutomation: {
      configId: auto.configId,
      entityId: auto.entityId,
      alias: auto.alias,
      sha256: auto.sha256,
    },
    rootId,
    childIds: existingChildren,
    allowedScriptIds,
    allowedAutomationIds: [auto.configId],
    refusedScripts,
    danglingIds,
    sharedIds,
    grandchildWarnings,
    templatedRefs: extracted.templatedRefs,
    unscannedAutomations: discovery.unscannedAutomations,
    sharingChecked,
    sharingNote: sharingChecked ? 'checked against evidence export' : 'sharing with other shows was not checked',
    coordinatorUnitValid,
    preImages,
    existingPayloads,
    requestsMade,
  }
}

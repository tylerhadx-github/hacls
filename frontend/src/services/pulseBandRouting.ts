/**
 * Per-light band routing for Pulse Lock (see "Per-band routing" in docs/delivery/pulse-lock.md).
 *
 * Without routing, Pulse Lock follows ONE band for the whole show (`PulseLockSettings.band`): every light flashes on
 * the same pulse. With routing, each pulsing light follows the pulse of its own band: big lights follow the bass
 * (kick, bass notes), medium lights follow the mids (bells, melody), small accent lights follow the highs (hi-hat,
 * chimes), so the rig reads the music in layers instead of flashing in unison. Pure: no Vue, no stores, no clock.
 *
 * Modes (`BandRoutingMode`, saved with the Pulse Lock settings):
 *  - `off` (default): nothing here runs; the show is exactly what it was before routing existed.
 *  - `auto`: every pulsing light gets a band from the rule below; a light's own `pulseBand` overrides it.
 *  - `manual`: only lights with an explicit `pulseBand` are routed; every other light follows the global band.
 *
 * THE AUTO RULE (`autoPulseBand`), applied to the light's metadata in this order. The first row that matches wins:
 *
 *   1. A strip (`LightType.GoveeStrip` or `GoveeStripWhite`, or a fixture drawn as a `strip`):
 *        3D length known and under `SHORT_STRIP_METRES` (1 m)  -> mid   (a short strip is a medium light)
 *        otherwise (1 m or longer, or length unknown)          -> bass  (large / long)
 *   2. Fixture `tree` or `bush` (the plants zone: big, low-frequency "body" of the yard) -> bass
 *   3. Fixture `sconce` or `window` (small accent lights)                                -> high
 *   4. Any other fixture (`lamp_post`, `flood`, `deer`, `snowman`) or none (bulbs, lamps) -> mid
 *   5. Latency class: a slow light (`getLatencyClass` = slow: LIFX over the LAN, any non-Govee-LAN light) is never
 *      auto-routed to `high`: its calls are >= 1.5 s apart (or one firmware `lifx.effect_pulse`), so it cannot follow
 *      an eighth-note stream; a slow light that rule 3 sent to `high` gets `mid` instead.
 *
 * The fixture type and the strip length come from the same placement the 3D view uses (`resolveLightPlacements`:
 * the light's own `fixtureMeshType` / `anchorId` / `stripPoints3d` first, else the inferred default anchor). A light
 * hidden from the 3D scene (`anchorId = 'none'`, on the light or in its placement) has no usable fixture, so it is
 * judged by its type alone: its own `fixtureMeshType` and `stripPoints3d` are ignored too. The
 * light's layout order (`classifyLights().order`) is NOT used: it changes whenever a fixture is moved, and the band a
 * light follows should not. Integration matters only through the latency class (rule 5).
 *
 * Fallback (`pulseLock.ts`, per section): a light follows its own band's pulse when a repeating pattern was locked
 * there; otherwise the 'all' pulse; otherwise the existing global-band pulse. A locked pattern beats a beat-grid
 * fallback anywhere along that chain. A light with no usable pulse sits the section out, as before.
 */
import type { Light } from '../types/models';
import { LightType, getLatencyClass } from '../types/models';
import { HIDDEN_ANCHOR_ID, resolveLightPlacements, type ResolvedPlacement } from './houseAnchors3d';
import type { PulseBand } from './pulseExtractor';

export type BandRoutingMode = 'off' | 'auto' | 'manual';
export const BAND_ROUTING_MODES: readonly BandRoutingMode[] = ['off', 'auto', 'manual'];
export const LIGHT_PULSE_BANDS: readonly PulseBand[] = ['all', 'bass', 'mid', 'high'];

/** Strips shorter than this (metres, polyline length of `stripPoints3d`) count as medium lights, not large ones. */
export const SHORT_STRIP_METRES = 1;

/**
 * True when the analysis carries per-band strengths (an onset with all three finite). Without them every band is the
 * broadband pulse, so routing has nothing to separate and is bypassed (`applyPulseLock`); the Step 3 control uses the
 * same test to decide whether a routing mode can be chosen.
 */
export const onsetsHaveBandStrengths = (
  onsets: ReadonlyArray<{ bassStrength?: number; midStrength?: number; highStrength?: number }> | undefined | null
): boolean =>
  !!onsets && onsets.some(o => !!o && Number.isFinite(o.bassStrength) && Number.isFinite(o.midStrength) && Number.isFinite(o.highStrength));

export type BandRouteSource = 'manual' | 'auto';

export interface BandRoute {
  lightId: string;
  band: PulseBand;
  source: BandRouteSource;
}

/** Only one of the four known bands survives; anything else is "no override". */
export const sanitizePulseBand = (value: unknown): PulseBand | undefined =>
  typeof value === 'string' && (LIGHT_PULSE_BANDS as readonly string[]).includes(value) ? (value as PulseBand) : undefined;

/** A copy of a light whose `pulseBand` is valid or absent (storage, show files, imports, edits). */
export function sanitizeLightPulseBand<T extends Partial<Pick<Light, 'pulseBand'>>>(light: T): T {
  const next = { ...light };
  const band = sanitizePulseBand(next.pulseBand);
  if (band === undefined) delete next.pulseBand;
  else next.pulseBand = band;
  return next;
}

const polylineLength = (points: ReadonlyArray<{ x: number; y: number; z: number }> | undefined): number | undefined => {
  if (!points || points.length < 2) return undefined;
  let total = 0;
  for (let i = 1; i < points.length; i++) {
    total += Math.hypot(points[i].x - points[i - 1].x, points[i].y - points[i - 1].y, points[i].z - points[i - 1].z);
  }
  return Number.isFinite(total) ? total : undefined;
};

/** The automatic band of one light (see the rule above). `placement` is the light's resolved 3D placement, if any. */
export function autoPulseBand(light: Light, placement?: Pick<ResolvedPlacement, 'anchorId' | 'fixtureMeshType' | 'stripPoints3d'>): PulseBand {
  // A light hidden from the 3D scene (on the light itself or in its placement) has no fixture and no drawn strip:
  // its stale `fixtureMeshType` / `stripPoints3d` must not count, so it is judged by its LightType alone.
  const hidden = light.anchorId === HIDDEN_ANCHOR_ID || placement?.anchorId === HIDDEN_ANCHOR_ID;
  const placed = hidden ? undefined : placement;
  const mesh = hidden ? undefined : (placed?.fixtureMeshType ?? light.fixtureMeshType);
  const isStrip = light.type === LightType.GoveeStrip || light.type === LightType.GoveeStripWhite || mesh === 'strip';
  let band: PulseBand;
  if (isStrip) {
    const length = hidden ? undefined : polylineLength(placed?.stripPoints3d ?? light.stripPoints3d);
    band = length !== undefined && length < SHORT_STRIP_METRES ? 'mid' : 'bass';
  } else if (mesh === 'tree' || mesh === 'bush') {
    band = 'bass';
  } else if (mesh === 'sconce' || mesh === 'window') {
    band = 'high';
  } else {
    band = 'mid';
  }
  if (band === 'high' && getLatencyClass(light) === 'slow') band = 'mid';
  return band;
}

/**
 * The band each light follows for the given mode, for `lights` (normally the pulse participants). `allLights` is the
 * whole rig, because the 3D placement of one light depends on which anchors the others took. Returns null when routing
 * does nothing (mode off, or manual with no override), so the caller keeps the old code path.
 */
export function resolveBandRoutes(
  lights: readonly Light[],
  mode: BandRoutingMode | undefined,
  allLights: readonly Light[] = lights
): Map<string, BandRoute> | null {
  if (mode !== 'auto' && mode !== 'manual') return null;
  const placements = mode === 'auto' ? new Map(resolveLightPlacements([...allLights]).map(p => [p.lightId, p] as const)) : null;
  const routes = new Map<string, BandRoute>();
  for (const light of lights) {
    const manual = sanitizePulseBand(light.pulseBand);
    if (manual !== undefined) {
      routes.set(light.id, { lightId: light.id, band: manual, source: 'manual' });
    } else if (mode === 'auto') {
      routes.set(light.id, { lightId: light.id, band: autoPulseBand(light, placements?.get(light.id)), source: 'auto' });
    }
  }
  return routes.size > 0 ? routes : null;
}

export const BAND_ROUTING_LABELS: Record<BandRoutingMode, string> = {
  off: 'Off (all lights follow one band)',
  auto: 'Auto by light size',
  manual: 'Manual (only lights with a band set)'
};

export const BAND_ROUTING_HINT =
  'Auto: long strips and trees follow the bass, medium lights the mids, small accent lights the highs (a light you set by hand wins). Needs the per-band onsets; takes effect the next time you generate.';

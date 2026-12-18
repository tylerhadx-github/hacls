import { COLOR_THEMES } from '../types/models';
import { fetchAssistantStatus, postAssistantSuggestion, SESSION_MODE } from './haSessionApi';
export interface ShowSuggestion { version: 1; proposal: {themeName: string; density: 'sparse'|'normal'|'dense'; variation: number}; explanation: string }
export interface ShowContext {duration:number; bpm:number; sectionCount:number; lightCount:number; current:{themeName:string; density:string; variation:number}}
/** Playback motion does not change the show being discussed. Content/settings edits do. */
export function showContentSignature(analysis: unknown, audioUrl: unknown, lights: unknown, state: object): string {
  const transient = new Set(['currentTime', 'isPlaying', 'sectionPreview', 'undoDepth', 'redoDepth']);
  const content = Object.fromEntries(Object.entries(state).filter(([key]) => !transient.has(key)));
  return JSON.stringify([analysis, audioUrl, lights, content], (_key, value) => value instanceof Map ? [...value.entries()] : value);
}
const themes = COLOR_THEMES.filter(t => t.colors.length > 0 && !['All Off','Holiday Scenes','Music Visualizer','Scene Choreography'].includes(t.name)).map(t => t.name);
const record = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
const keys = (v: Record<string,unknown>, expected: string[]) => Object.keys(v).sort().join() === expected.sort().join();
export function validateShowSuggestion(v: unknown): ShowSuggestion {
  if (!record(v) || !keys(v,['version','proposal','explanation']) || v.version !== 1 || !record(v.proposal)) throw Error('Invalid suggestion');
  const p = v.proposal;
  if (!keys(p,['themeName','density','variation']) || typeof p.themeName !== 'string' || !themes.includes(p.themeName) || !['sparse','normal','dense'].includes(p.density as string) || !Number.isInteger(p.variation) || ![1,2,3].includes(p.variation as number) || typeof v.explanation !== 'string' || !v.explanation.trim() || v.explanation.length > 1000) throw Error('Invalid suggestion');
  return v as unknown as ShowSuggestion;
}
export async function requestShowSuggestion(prompt:string, context:ShowContext, signal:AbortSignal):Promise<ShowSuggestion> {
  if (!Number.isFinite(context.duration) || context.duration <= 0 || context.duration > (SESSION_MODE ? 900 : 300)) throw Error('Unsupported song duration');
  const parent = window.parent.document.querySelector('home-assistant') as unknown as {hass?:{callWS?:(message:unknown)=>Promise<unknown>}} | null;
  const call = parent?.hass?.callWS;
  if (!call) throw Error('Home Assistant AI preferences unavailable');
  const prefs = await call.call(parent!.hass,{type:'ai_task/preferences/get'});
  if (!record(prefs) || typeof prefs.gen_data_entity_id !== 'string' || !/^ai_task\.[a-z0-9_]+$/.test(prefs.gen_data_entity_id)) throw Error('Select an Ollama AI Task');
  if (signal.aborted) throw Error('Cancelled');
  const entityId = prefs.gen_data_entity_id;
  const status = await fetchAssistantStatus(entityId, signal);
  if (!record(status) || status.available !== true) throw Error('Ollama unavailable');
  return validateShowSuggestion(await postAssistantSuggestion({version:1,entityId,prompt,context,themeNames:themes},signal));
}

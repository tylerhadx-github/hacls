import axios, { AxiosInstance } from 'axios';
import { LightType, getDefaultTransportType, type TransportType } from '../types/models';
import { installation } from './installation';
import { SESSION_MODE, fetchSessionEntities, fetchSessionHealth, fetchSessionScripts, fetchSessionScriptConfig } from './haSessionApi';

export interface EntityCapabilities {
  entity_id: string;
  friendly_name: string;
  effect_list: string[];
  music_mode_entity_id?: string;
  music_mode_options: string[];
  inferred_type: LightType;
  transport_type: TransportType;
}

export interface HomeAssistantConfig {
  url: string;
  token: string;
  /** HACLS session mode: same-origin authenticated views, no pasted token. Compiled in only for the HACLS build. */
  session?: boolean;
}

export interface HomeAssistantScript {
  entity_id: string;
  state: string;
  attributes: {
    alias?: string;
    friendly_name?: string;
    last_triggered?: string;
    mode?: string;
  };
}

export interface HomeAssistantScriptConfig {
  alias?: string;
  sequence: any[];
  mode?: string;
  [key: string]: unknown;
}

export interface GroupedShow {
  key: string;
  title: string;
  coordinator?: HomeAssistantScript;
  partScripts: HomeAssistantScript[];
  singleScript?: HomeAssistantScript;
}

const COORDINATOR_ALIAS = /^(.+?)\s+Light Show\s*\(Coordinator\)\s*$/i;
const SINGLE_ALIAS = /^(.+?)\s+Light Show\s*$/i;
const PART_ALIAS = /^(.+?)\s+-\s+(.+)$/;

const scriptAlias = (script: HomeAssistantScript): string =>
  (script.attributes.alias || script.attributes.friendly_name || script.entity_id).trim();

const showKey = (title: string): string =>
  title.toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_|_$/g, '');

/** Pure grouping of HA script states into shows (exported for reuse). */
export const groupShowScripts = (scripts: HomeAssistantScript[]): GroupedShow[] => {
  const groups = new Map<string, GroupedShow>();
  const ensure = (title: string): GroupedShow => {
    const key = showKey(title);
    let group = groups.get(key);
    if (!group) {
      group = { key, title, partScripts: [] };
      groups.set(key, group);
    }
    return group;
  };

  const leftovers: HomeAssistantScript[] = [];
  for (const script of scripts) {
    const alias = scriptAlias(script);
    const coordinator = alias.match(COORDINATOR_ALIAS);
    if (coordinator) {
      ensure(coordinator[1].trim()).coordinator = script;
      continue;
    }
    const single = alias.match(SINGLE_ALIAS);
    if (single) {
      ensure(single[1].trim()).singleScript = script;
      continue;
    }
    leftovers.push(script);
  }

  // Parts join a known show; orphan parts form a show only when at least two share a song title.
  const orphanParts = new Map<string, { title: string; scripts: HomeAssistantScript[] }>();
  for (const script of leftovers) {
    const part = scriptAlias(script).match(PART_ALIAS);
    if (!part) continue;
    const title = part[1].trim();
    const known = groups.get(showKey(title));
    if (known) {
      known.partScripts.push(script);
      continue;
    }
    const key = showKey(title);
    const bucket = orphanParts.get(key) ?? { title, scripts: [] };
    bucket.scripts.push(script);
    orphanParts.set(key, bucket);
  }
  for (const { title, scripts: parts } of orphanParts.values()) {
    if (parts.length >= 2) ensure(title).partScripts.push(...parts);
  }

  return [...groups.values()]
    .map(group => ({ ...group, partScripts: [...group.partScripts].sort((a, b) => scriptAlias(a).localeCompare(scriptAlias(b))) }))
    .sort((a, b) => a.title.localeCompare(b.title));
};

export interface HomeAssistantState {
  entity_id: string;
  state: string;
  attributes: Record<string, any>;
  last_changed: string;
  last_updated: string;
}

/** Placeholder token; the Vite dev proxy swaps it for HA_TOKEN from frontend/.env.local. */
export const DEV_ENV_TOKEN = 'dev-env-token';

const isLanUrl = (value: string): boolean => {
  try {
    const host = new URL(value).hostname.toLowerCase();
    return (
      host === 'localhost' ||
      host.endsWith('.local') ||
      /^(127\.|10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/.test(host)
    );
  } catch {
    return false;
  }
};

/**
 * Optional limit for a read-only GET. There is deliberately no abort signal: a script read that is given up on
 * keeps running on Home Assistant, so nothing may abort one (see `scriptReadPolicy.ts`).
 */
export interface ReadOptions {
  timeout?: number;
}

/**
 * Govee bridges (govee2mqtt) expose per-strip settings as `switch.*` entities
 * alongside the actual `light.*` — e.g. `switch.under_glow_lights_music_auto_color`
 * and a `*_gradient` switch. They are settings for a strip, not fixtures, so
 * they must not show up as addable lights/plugs. Real plugs
 * (`switch.plug_1`, `switch.tree_lights`, `switch.christmas_light_switch`)
 * do not end in these suffixes and stay visible.
 * A trailing `_<n>` covers Home Assistant's de-duplication suffix.
 */
const GOVEE_ACCESSORY_SWITCH_SUFFIX = /(_music_auto_colou?r|_music_gradient|_color_gradient|_gradient|_music_mode|_music)(_\d+)?$/;
export const isGoveeAccessorySwitch = (entityId: string): boolean =>
  entityId.startsWith('switch.') && GOVEE_ACCESSORY_SWITCH_SUFFIX.test(entityId.toLowerCase());

/**
 * Why a script config could not be read. `missing` (404) and `empty` (no sequence) are about that one script;
 * `timeout`, `auth` and `failed` (network, server error) say Home Assistant itself is not answering properly.
 */
export class ScriptConfigReadError extends Error {
  constructor(message: string, readonly kind: 'missing' | 'empty' | 'auth' | 'timeout' | 'failed') {
    super(message);
    this.name = 'ScriptConfigReadError';
  }
}

const assertDesignerWritesEnabled = () => {
  if (!(import.meta.env.DEV && __DESIGNER_WRITES__)) {
    throw new Error('Home Assistant writes are disabled outside the Vite dev server.');
  }
};

const newDesignerOpId = (): string => {
  if (typeof globalThis.crypto?.randomUUID === 'function') {
    return globalThis.crypto.randomUUID().toLowerCase();
  }
  throw new Error('Secure randomUUID is unavailable');
};

class HomeAssistantService {
  private config: HomeAssistantConfig | null = null;
  private api: AxiosInstance | null = null;

  /**
   * Initialize the service with Home Assistant connection details
   */
  /**
   * Session mode (compiled in only for the HACLS build): use the integration's authenticated views, which
   * carry the user's own Home Assistant login. `url` and `token` are ignored, so nothing is stored.
   */
  initializeSession() {
    this.config = { url: '', token: '', session: true };
    this.api = axios.create({ baseURL: '', headers: { 'Content-Type': 'application/json' } });
  }

  /** True when this instance talks to the integration's session views instead of REST with a token. */
  private get isSession(): boolean {
    return this.config?.session === true;
  }

  initialize(config: HomeAssistantConfig) {
    if (config.session) {
      this.initializeSession();
      return;
    }
    this.config = config;

    // Use proxy in development to avoid CORS issues
    // In production, you'd need to configure CORS in Home Assistant
    const isDevelopment = import.meta.env.DEV;
    const haUrl = config.url.replace(/\/+$/, '');
    const baseURL = isDevelopment 
      ? '/ha-api'  // Use Vite proxy in development
      : `${haUrl}/api`;  // Direct connection in production

    const headers: Record<string, string> = {
      'Authorization': `Bearer ${config.token}`,
      'Content-Type': 'application/json'
    };
    // The Vite dev server proxies /ha-api to this URL, so a changed HA URL works without a restart.
    // The .env.local address uses the static proxy target, so only a different address needs the header.
    if (isDevelopment && !(__HA_DEV_TOKEN_SET__ && haUrl === __HA_DEV_URL__)) headers['X-HA-URL'] = haUrl;

    this.api = axios.create({ baseURL, headers });
  }

  isInitialized(): boolean {
    return this.api !== null && this.config !== null;
  }

  /**
   * Read effect_list and wez/govee2mqtt music-mode selects for every light.* and switch.* entity.
   * Govee accessory switches (music auto colour, gradient, …) are excluded: they
   * are per-strip settings, not fixtures. See `isGoveeAccessorySwitch`.
   */
  async discoverEntityCapabilities(): Promise<EntityCapabilities[]> {
    if (!this.api) {
      throw new Error('Service not initialized');
    }

    if (this.isSession) {
      try {
        const entities = await fetchSessionEntities();
        return entities.map((entity) => {
          // No select.* rows come through the session view, so no music-mode selects here.
          const inferredType = inferLightType(entity.entity_id, entity.effects, false);
          return {
            entity_id: entity.entity_id,
            friendly_name: entity.name,
            effect_list: entity.effects,
            music_mode_options: [] as string[],
            inferred_type: inferredType,
            transport_type: getDefaultTransportType(inferredType),
          };
        });
      } catch (error: any) {
        if (error.response?.status === 401) {
          throw new Error('Home Assistant did not accept this browser session. Open the Designer inside Home Assistant.');
        }
        throw new Error(`Failed to fetch entity states: ${error.message}`);
      }
    }

    let states: HomeAssistantState[];
    try {
      const response = await this.api.get<HomeAssistantState[]>('/states');
      states = Array.isArray(response.data) ? response.data : [];
    } catch (error: any) {
      if (error.response?.status === 401) {
        throw new Error('Authentication failed. Check your access token.');
      }
      throw new Error(`Failed to fetch entity states: ${error.message}`);
    }

    const musicSelects = states.filter(s =>
      s.entity_id.startsWith('select.') && s.entity_id.toLowerCase().includes('music')
    );

    return states
      .filter(s => (s.entity_id.startsWith('light.') || s.entity_id.startsWith('switch.')) && !isGoveeAccessorySwitch(s.entity_id))
      .map(state => {
        const attributes = state.attributes || {};
        const friendlyName = typeof attributes.friendly_name === 'string'
          ? attributes.friendly_name
          : state.entity_id;
        const effectList = toStringArray(attributes.effect_list);
        const musicSelect = state.entity_id.startsWith('light.')
          ? findMusicSelect(state.entity_id, friendlyName, musicSelects)
          : undefined;
        const musicOptions = musicSelect ? toStringArray(musicSelect.attributes?.options) : [];
        const inferredType = inferLightType(state.entity_id, effectList, !!musicSelect);

        return {
          entity_id: state.entity_id,
          friendly_name: friendlyName,
          effect_list: effectList,
          music_mode_entity_id: musicSelect?.entity_id,
          music_mode_options: musicOptions,
          inferred_type: inferredType,
          transport_type: getDefaultTransportType(inferredType)
        };
      });
  }

  /**
   * Fetch every entity state (used by the 3D house kiosk to mirror live light state).
   */
  async getAllStates(): Promise<HomeAssistantState[]> {
    if (!this.api) {
      throw new Error('Service not initialized');
    }
    if (this.isSession) {
      try {
        const entities = await fetchSessionEntities();
        return entities.map((entity) => ({
          entity_id: entity.entity_id,
          state: entity.state,
          attributes: {
            friendly_name: entity.name,
            ...(entity.brightness !== null ? { brightness: entity.brightness } : {}),
            ...(entity.rgb_color ? { rgb_color: entity.rgb_color } : {}),
          },
          last_changed: entity.last_changed,
          last_updated: entity.last_changed,
        }));
      } catch (error: any) {
        if (error.response?.status === 401) {
          throw new Error('Home Assistant did not accept this browser session. Open the Designer inside Home Assistant.');
        }
        throw new Error(`Failed to fetch entity states: ${error.message}`);
      }
    }
    try {
      const response = await this.api.get<HomeAssistantState[]>('/states');
      return Array.isArray(response.data) ? response.data : [];
    } catch (error: any) {
      if (error.response?.status === 401) {
        throw new Error('Authentication failed. Check your access token.');
      }
      throw new Error(`Failed to fetch entity states: ${error.message}`);
    }
  }

  /**
   * Test connection to Home Assistant
   */
  async testConnection(): Promise<{ success: boolean; message: string; version?: string }> {
    if (!this.api) {
      return { success: false, message: 'Not initialized. Please configure connection first.' };
    }

    if (this.isSession) {
      try {
        await fetchSessionHealth();
        return { success: true, message: 'Connected via your Home Assistant login' };
      } catch (error: any) {
        if (error.response?.status === 401) {
          return { success: false, message: 'Home Assistant did not accept this browser session. Open the Designer inside Home Assistant.' };
        }
        return { success: false, message: `Connection error: ${error.message}` };
      }
    }

    try {
      const response = await this.api.get('/');
      return {
        success: true,
        message: 'Connected successfully',
        version: response.data?.message || 'Unknown version'
      };
    } catch (error: any) {
      if (error.response?.status === 401) {
        return { success: false, message: 'Authentication failed. Check your access token.' };
      } else if (error.response?.status === 404) {
        return { success: false, message: 'Home Assistant API not found. Check the URL.' };
      } else if (error.code === 'ECONNREFUSED' || error.code === 'ENOTFOUND') {
        return { success: false, message: 'Cannot connect to Home Assistant. Check the URL and network.' };
      }
      return { success: false, message: `Connection error: ${error.message}` };
    }
  }

  /**
   * Get all scripts from Home Assistant
   */
  async getScripts(options: ReadOptions = {}): Promise<HomeAssistantScript[]> {
    if (!this.api) {
      throw new Error('Service not initialized');
    }

    if (this.isSession) {
      try {
        return await fetchSessionScripts();
      } catch (error: any) {
        throw new Error(`Failed to fetch scripts: ${error.message}`);
      }
    }

    try {
      const response = await this.api.get<HomeAssistantState[]>('/states', { timeout: options.timeout });
      const scripts = response.data
        .filter(state => state.entity_id.startsWith('script.'))
        .map(state => ({
          entity_id: state.entity_id,
          state: state.state,
          attributes: state.attributes || {}
        }));

      return scripts;
    } catch (error: any) {
      throw new Error(`Failed to fetch scripts: ${error.message}`);
    }
  }

  /**
   * Get a specific script's state
   */
  async getScript(entityId: string): Promise<HomeAssistantScript | null> {
    if (!this.api) {
      throw new Error('Service not initialized');
    }

    if (this.isSession) {
      try {
        const scripts = await fetchSessionScripts();
        return scripts.find((script) => script.entity_id === entityId) ?? null;
      } catch (error: any) {
        throw new Error(`Failed to fetch script: ${error.message}`);
      }
    }

    try {
      const response = await this.api.get<HomeAssistantState>(`/states/${entityId}`);
      return {
        entity_id: response.data.entity_id,
        state: response.data.state,
        attributes: response.data.attributes || {}
      };
    } catch (error: any) {
      if (error.response?.status === 404) {
        return null;
      }
      throw new Error(`Failed to fetch script: ${error.message}`);
    }
  }

  /**
   * Fetch a script's stored config (`alias`, `sequence`, `mode`) from HA's config API.
   * Works for scripts in scripts.yaml (UI-managed); needs an admin token. Read-only.
   */
  async getScriptConfig(entityId: string, options: ReadOptions = {}): Promise<HomeAssistantScriptConfig> {
    if (!this.api) {
      throw new Error('Service not initialized');
    }
    const objectId = entityId.replace(/^script\./, '');
    if (this.isSession) {
      try {
        const data = await fetchSessionScriptConfig(objectId);
        if (!data || !Array.isArray(data.sequence)) {
          throw new ScriptConfigReadError(`Home Assistant returned no sequence for ${entityId}.`, 'empty');
        }
        return data;
      } catch (error: any) {
        if (error instanceof ScriptConfigReadError) throw error;
        const status = error.response?.status;
        if (status === 401) throw new ScriptConfigReadError('Home Assistant did not accept this browser session. Open the Designer inside Home Assistant.', 'auth');
        if (status === 404) {
          throw new ScriptConfigReadError(
            `Script "${entityId}" has no stored config in HA (only scripts.yaml scripts can be read). Paste its YAML instead.`,
            'missing'
          );
        }
        throw new ScriptConfigReadError(`Failed to fetch script config for ${entityId}: ${error.message}.`, 'failed');
      }
    }
    try {
      const response = await this.api.get<HomeAssistantScriptConfig>(
        `/config/script/config/${encodeURIComponent(objectId)}`,
        { timeout: options.timeout }
      );
      const data = response.data;
      if (!data || !Array.isArray(data.sequence)) {
        throw new ScriptConfigReadError(`Home Assistant returned no sequence for ${entityId}.`, 'empty');
      }
      return data;
    } catch (error: any) {
      if (error instanceof ScriptConfigReadError) throw error;
      const status = error.response?.status;
      if (status === 401) throw new ScriptConfigReadError('Home Assistant rejected the token. Check your access token in the connection settings.', 'auth');
      if (status === 404) {
        throw new ScriptConfigReadError(
          `Script "${entityId}" has no stored config in HA (only scripts.yaml scripts can be read). Paste its YAML instead.`,
          'missing'
        );
      }
      if (error.code === 'ECONNABORTED' || error.code === 'ETIMEDOUT') {
        const seconds = options.timeout ? ` within ${options.timeout / 1000} s` : ' in time';
        throw new ScriptConfigReadError(
          `Home Assistant did not answer${seconds} while reading "${entityId}". It is slow at reading scripts (about 9 s each, one at a time), so it may still be busy. Wait a minute and try again.`,
          'timeout'
        );
      }
      throw new ScriptConfigReadError(`Failed to fetch script config for ${entityId}: ${error.message}. Home Assistant may be busy (it reads scripts slowly); wait a minute and try again.`, 'failed');
    }
  }

  /**
   * Group show scripts by song: `<Song> Light Show (Coordinator)` + `<Song> - <Light>` parts,
   * or a single `<Song> Light Show` script.
   */
  async listGroupedShows(): Promise<GroupedShow[]> {
    return groupShowScripts(await this.getScripts());
  }

  /**
   * Trigger a script
   */
  async triggerScript(entityId: string): Promise<void> {
    if (!this.api) {
      throw new Error('Service not initialized');
    }

    try {
      const headers = import.meta.env.DEV
        ? { 'X-Designer-Write': '1', 'X-Designer-Op': newDesignerOpId() }
        : undefined;
      await this.api.post(`/services/script/turn_on`, {
        entity_id: entityId
      }, headers ? { headers } : undefined);
    } catch (error: any) {
      throw new Error(`Failed to trigger script: ${error.message}`);
    }
  }

  /**
   * Reload scripts (after making changes)
   */
  async reloadScripts(): Promise<void> {
    assertDesignerWritesEnabled();
    if (!this.api) {
      throw new Error('Service not initialized');
    }

    try {
      await this.api.post('/services/script/reload', {}, {
        headers: { 'X-Designer-Write': '1', 'X-Designer-Op': newDesignerOpId() }
      });
    } catch (error: any) {
      throw new Error(`Failed to reload scripts: ${error.message}`);
    }
  }

  /**
   * Get Home Assistant configuration
   */
  async getConfig(): Promise<any> {
    if (!this.api) {
      throw new Error('Service not initialized');
    }

    if (this.isSession) {
      // No REST /config without a token. Nothing reads this in session mode.
      throw new Error('Config reads are not available without a Home Assistant token.');
    }

    try {
      const response = await this.api.get('/config');
      return response.data;
    } catch (error: any) {
      throw new Error(`Failed to fetch config: ${error.message}`);
    }
  }

  /**
   * Save configuration to localStorage
   */
  saveConfigToStorage(config: HomeAssistantConfig) {
    try {
      localStorage.setItem('homeassistant_config', JSON.stringify(config));
    } catch (error) {
      console.error('Failed to save Home Assistant config:', error);
    }
  }

  /**
   * Load configuration from localStorage
   */
  loadConfigFromStorage(): HomeAssistantConfig | null {
    // HACLS build: the integration's own views carry the browser's HA login, so there is no URL
    // or token to store — and a previously pasted token in localStorage is never used here.
    if (SESSION_MODE) return { url: '', token: '', session: true };
    try {
      const stored = localStorage.getItem('homeassistant_config');
      if (stored) {
        const parsed = JSON.parse(stored) as HomeAssistantConfig;
        // In dev the proxy only reaches LAN hosts, so a saved public address would always 403.
        const staleSentinel = parsed?.token === DEV_ENV_TOKEN && !(import.meta.env.DEV && __HA_DEV_TOKEN_SET__);
        const usable =
          parsed?.url && parsed?.token && !staleSentinel &&
          !(import.meta.env.DEV && __HA_DEV_TOKEN_SET__ && !isLanUrl(parsed.url));
        if (usable) return parsed;
      }
    } catch (error) {
      console.error('Failed to load Home Assistant config:', error);
    }
    // Dev only: frontend/.env.local supplies the URL and token (the token stays on the dev server).
    if (import.meta.env.DEV && __HA_DEV_TOKEN_SET__) {
      return { url: __HA_DEV_URL__, token: DEV_ENV_TOKEN };
    }
    return null;
  }

  /**
   * Create or update a script in Home Assistant
   * Note: Home Assistant REST API doesn't support direct script creation
   * This uses the Config API which may require file system access
   */
  async createOrUpdateScript(scriptYaml: string, scriptName: string): Promise<{ success: boolean; entityId?: string; message: string }> {
    assertDesignerWritesEnabled();
    if (!this.api) {
      throw new Error('Service not initialized');
    }

    try {
      // Try to use the Config API to update scripts.yaml
      // This requires the script to be formatted correctly
      const scriptId = this.sanitizeScriptName(scriptName);
      
      // Parse the YAML to extract the script content
      // Home Assistant expects scripts in a specific format
      const scriptConfig = {
        [scriptId]: this.parseScriptYamlToConfig(scriptYaml)
      };

      // Try to update via Config API
      // Note: This may not work if Config API doesn't support script updates
      try {
        await this.api.post('/config/config_entries', {
          domain: 'script',
          data: scriptConfig
        });
        
        // Wait a moment for HA to process
        await new Promise(resolve => setTimeout(resolve, 1000));
        
        // Try to find the script entity_id
        const scripts = await this.getScripts();
        const foundScript = scripts.find(s => 
          s.attributes.alias?.toLowerCase().includes(scriptName.toLowerCase()) ||
          s.entity_id.includes(scriptId)
        );

        if (foundScript) {
          return {
            success: true,
            entityId: foundScript.entity_id,
            message: `Script created/updated: ${foundScript.entity_id}`
          };
        }

        return {
          success: false,
          message: 'Script may have been created, but entity_id not found. Please check Home Assistant.'
        };
      } catch (configError: any) {
        // Config API may not support this - fall back to manual method
        return {
          success: false,
          message: 'Direct script creation via API not supported. Please create script manually and we will update the IDs.'
        };
      }
    } catch (error: any) {
      throw new Error(`Failed to create script: ${error.message}`);
    }
  }

  /**
   * Parse script YAML into Home Assistant config format
   */
  private parseScriptYamlToConfig(yaml: string): any {
    // This is a simplified parser - in production you'd want a proper YAML parser
    const lines = yaml.split('\n');
    const config: any = {};
    let inSequence = false;
    let sequence: any[] = [];

    for (const line of lines) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith('#')) continue;

      if (trimmed.startsWith('alias:')) {
        config.alias = trimmed.replace('alias:', '').trim().replace(/['"]/g, '');
      } else if (trimmed === 'sequence:' || trimmed.startsWith('sequence:')) {
        inSequence = true;
      } else if (inSequence && trimmed.startsWith('- ')) {
        // Parse sequence items
        // This is simplified - would need full YAML parsing for production
        sequence.push(trimmed);
      }
    }

    if (sequence.length > 0) {
      config.sequence = sequence;
    }

    return config;
  }

  /**
   * Find script by alias or expected name
   */
  async findScriptByName(alias: string, expectedId?: string): Promise<HomeAssistantScript | null> {
    if (!this.api) {
      throw new Error('Service not initialized');
    }

    try {
      const scripts = await this.getScripts();
      
      // Try exact match first
      if (expectedId) {
        const exactMatch = scripts.find(s => s.entity_id === `script.${expectedId}`);
        if (exactMatch) return exactMatch;
      }

      // Try alias match
      const aliasMatch = scripts.find(s => 
        s.attributes.alias?.toLowerCase() === alias.toLowerCase() ||
        s.attributes.friendly_name?.toLowerCase() === alias.toLowerCase()
      );
      if (aliasMatch) return aliasMatch;

      // Try partial match
      const partialMatch = scripts.find(s => 
        s.attributes.alias?.toLowerCase().includes(alias.toLowerCase()) ||
        s.entity_id.toLowerCase().includes(alias.toLowerCase().replace(/\s+/g, '_'))
      );
      if (partialMatch) return partialMatch;

      return null;
    } catch (error: any) {
      throw new Error(`Failed to find script: ${error.message}`);
    }
  }

  /**
   * Update automation with correct script entity_id
   */
  async updateAutomation(automationYaml: string, scriptEntityId: string): Promise<string> {
    assertDesignerWritesEnabled();
    // Replace the entity_id in the automation YAML with the actual one
    const updatedYaml = automationYaml.replace(
      // the prefix is validated to [a-z0-9_] (settings.scriptPrefix), so it is safe inside a pattern
      new RegExp(`entity_id:\\s*script\\.${installation.scriptPrefix}[^\\s\\n]+`, 'g'),
      `entity_id: ${scriptEntityId}`
    );
    return updatedYaml;
  }

  /**
   * Sanitize script name for entity_id
   */
  private sanitizeScriptName(name: string): string {
    return name
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '_')
      .replace(/^_|_$/g, '');
  }
}

const toStringArray = (value: unknown): string[] =>
  Array.isArray(value) ? value.filter((v): v is string => typeof v === 'string') : [];

const normalizeDeviceKey = (value: string): string =>
  value
    .toLowerCase()
    .replace(/^[a-z_]+\./, '')
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/_(music_mode|music|mode|light|lamp_light)$/g, '')
    .replace(/^_|_$/g, '');

/**
 * Match a light to the wez/govee2mqtt `select.<device>_music_mode` entity that shares its device prefix.
 */
const findMusicSelect = (
  lightEntityId: string,
  friendlyName: string,
  selects: HomeAssistantState[]
): HomeAssistantState | undefined => {
  const lightKey = normalizeDeviceKey(lightEntityId);
  const nameKey = normalizeDeviceKey(friendlyName);
  if (!lightKey) return undefined;

  let best: { select: HomeAssistantState; score: number; count: number } | undefined;
  for (const select of selects) {
    const selectKey = normalizeDeviceKey(select.entity_id);
    const selectName = typeof select.attributes?.friendly_name === 'string'
      ? normalizeDeviceKey(select.attributes.friendly_name)
      : '';
    let score = 0;
    if (selectKey === lightKey) score = 3;
    else if (selectKey.startsWith(`${lightKey}_`) || lightKey.startsWith(`${selectKey}_`)) score = 2;
    else if (nameKey && (selectName === nameKey || selectName.startsWith(`${nameKey}_`))) score = 1;
    // "Underglow" vs "Under Glow Lights": compare again with the word breaks removed
    else if (nameKey && nameKey.replace(/_/g, '').length >= 4 && selectName.replace(/_/g, '').startsWith(nameKey.replace(/_/g, ''))) score = 1;
    if (score > 0 && (!best || score > best.score)) {
      best = { select, score, count: 1 };
    } else if (score > 0 && best && score === best.score) {
      best.count++;
    }
  }
  // An exact match wins; a looser match is used only when it is the single best candidate (ties are ambiguous).
  if (!best) return undefined;
  return best.score === 3 || best.count === 1 ? best.select : undefined;
};

const LIFX_EFFECT_HINTS = ['effect_colorloop', 'effect_pulse', 'effect_morph', 'effect_flame', 'effect_move'];

const inferLightType = (entityId: string, effectList: string[], hasMusicSelect: boolean): LightType => {
  const id = entityId.toLowerCase();
  if (id.startsWith('switch.')) return LightType.GeenioSocket;
  if (id.includes('lifx') || effectList.some(e => LIFX_EFFECT_HINTS.includes(e.toLowerCase()))) {
    return LightType.LifxBulb;
  }
  if (id.includes('strip') || /h61[0-9]{2}/.test(id) || /h70[0-9]{2}/.test(id)) return LightType.GoveeStrip;
  if (id.includes('h6008') || id.includes('govee') || hasMusicSelect) return LightType.GoveeBulb;
  return LightType.LifxBulb;
};

export const homeAssistantService = new HomeAssistantService();


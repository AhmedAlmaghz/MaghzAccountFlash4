/**
 * JEV configuration — single source of truth for TypeSafe AI / JEV settings.
 *
 * Keys live in the `settings` table (category `ai`) alongside the existing
 * Gemini/OpenAI provider keys. This allows per-company JEV enablement without
 * env var sprawl.
 *
 * Storage:
 *  - apiKey   → `ai.jev_api_key`  (enc:v1: envelope via keyVault when browser mode)
 *  - enabled  → `ai.jev_enabled`  (boolean string)
 *  - router   → `ai.jev_router_enabled` (boolean string)
 *  - guard    → `ai.jev_guard_enabled` (boolean string)
 *  - model    → `ai.jev_model` (default jev-latest)
 *
 * Fallback: env `TYPESAFE_API_KEY` / `TYPESAFE_BASE_URL` / `TYPESAFE_DEFAULT_MODEL`
 * is honoured when no DB key exists — useful for local dev without company context.
 */

import { getDbAdapter, isElectronPg } from '@/core/database/adapters';
import { getRuntimeContext, isManaged } from '@/core/runtime/appMode';
import { getRelayToken } from '@/core/database/relayClient';

export const JEV_DEFAULT_MODEL = 'jev-latest';
export const JEV_DEFAULT_BASE_URL = 'https://api.typesafe.ai';

export const JEV_SETTINGS_KEYS = {
  enabled: 'ai.jev_enabled',
  apiKey: 'ai.jev_api_key',
  routerEnabled: 'ai.jev_router_enabled',
  guardEnabled: 'ai.jev_guard_enabled',
  model: 'ai.jev_model',
  baseUrl: 'ai.jev_base_url',
} as const;

/**
 * Master kill-switches honored by JEV too (Phase-27): the audit found JEV
 * bypassing BOTH `ai.enabled` and `ai.browser_disabled` while chat was
 * blocked — JEV calls kept leaving the machine. They are read from the
 * same settings rows (browser bridge is the enforcer in web mode; the
 * main-process proxy additionally checks ai.enabled server-side).
 */
export const AI_MASTER_SWITCH_KEYS = {
  enabled: 'ai.enabled',
  browserDisabled: 'ai.browser_disabled',
} as const;

export interface JevConfig {
  enabled: boolean;
  apiKey: string | null; // plaintext after decrypt, null if not configured
  routerEnabled: boolean;
  guardEnabled: boolean;
  model: string;
  baseUrl: string;
}

const BOOL_TRUE = new Set(['true', '1', 'yes', 'on']);

function parseBool(value: string | null | undefined, fallback: boolean): boolean {
  if (value == null) return fallback;
  return BOOL_TRUE.has(String(value).trim().toLowerCase());
}

/**
 * Read raw JEV settings for a company. Returns null map when companyId is empty
 * or DB is unavailable (degraded — caller treats as disabled).
 */
async function readJevSettingsRaw(companyId: string): Promise<Map<string, string>> {
  if (!companyId) return new Map();
  try {
    const adapter = await getDbAdapter();
    const res = await adapter.query<{ key: string; value: string }>(
      `SELECT key, value FROM settings WHERE company_id = $1 AND key IN (${[...Object.values(JEV_SETTINGS_KEYS), ...Object.values(AI_MASTER_SWITCH_KEYS)].map((_, i) => `$${i + 2}`).join(',')})`,
      [companyId, ...Object.values(JEV_SETTINGS_KEYS), ...Object.values(AI_MASTER_SWITCH_KEYS)],
    );
    if (!res.success || !res.rows) return new Map();
    const map = new Map<string, string>();
    for (const row of res.rows) map.set(row.key, row.value);
    return map;
  } catch {
    return new Map();
  }
}

/**
 * Resolve effective JEV config for a company — DB first, env fallback for apiKey.
 * Never throws.
 */
export async function getJevConfig(companyId: string): Promise<JevConfig> {
  // Managed hosting: JEV is platform-owned. The client never stores or
  // decrypts a TypeSafe key — it presents the relay session JWT to
  // /api/jev-systemone and the server swaps it for JEV_PLATFORM_KEY after
  // checking `features.jev` and authorizing wallet spend. No settings read.
  if (isManaged()) {
    const features = getRuntimeContext()?.features ?? {};
    const enabled = features.jev === true && features.ai !== false;
    return {
      enabled,
      apiKey: getRelayToken(),
      routerEnabled: enabled,
      guardEnabled: enabled,
      model: JEV_DEFAULT_MODEL,
      baseUrl: JEV_DEFAULT_BASE_URL,
    };
  }

  const raw = await readJevSettingsRaw(companyId);

  // apiKey may be encrypted envelope — try decrypt via keyVault
  let apiKey: string | null = null;
  const stored = raw.get(JEV_SETTINGS_KEYS.apiKey) ?? null;
  if (stored) {
    // Encrypted envelope enc:v1:... → decrypt
    if (stored.startsWith('enc:v1:')) {
      try {
        const { decryptApiKey } = await import('../api/keyVault');
        apiKey = await decryptApiKey(stored);
      } catch {
        apiKey = null;
      }
    } else if (stored.trim().length > 0) {
      // Legacy plaintext
      apiKey = stored;
    }
  }
  // Env fallback (dev) — globalThis.process for node, import.meta.env for Vite
  if (!apiKey) {
    try {
      const g = globalThis as unknown as { process?: { env?: Record<string, string | undefined> } };
      const envKey = g.process?.env?.TYPESAFE_API_KEY;
      if (envKey && envKey.trim()) apiKey = envKey.trim();
    } catch { /* ignore */ }
    if (!apiKey) {
      try {
        const viteKey = (import.meta as unknown as { env?: Record<string, string> })?.env?.VITE_TYPESAFE_API_KEY;
        if (viteKey) apiKey = viteKey;
      } catch { /* ignore */ }
    }
  }

  const jevEnabled = parseBool(raw.get(JEV_SETTINGS_KEYS.enabled), false);
  // Phase-27 master switches: ai.enabled=false OR ai.browser_disabled=true
  // disables JEV entirely (enabled=false → every caller degrades honestly).
  const masterOff = String(raw.get(AI_MASTER_SWITCH_KEYS.enabled) ?? 'true').toLowerCase() === 'false'
    || String(raw.get(AI_MASTER_SWITCH_KEYS.browserDisabled) ?? 'false').toLowerCase() === 'true';
  const enabled = jevEnabled && !masterOff;
  const routerEnabled = parseBool(raw.get(JEV_SETTINGS_KEYS.routerEnabled), enabled);
  const guardEnabled = parseBool(raw.get(JEV_SETTINGS_KEYS.guardEnabled), enabled);
  const model = raw.get(JEV_SETTINGS_KEYS.model)?.trim() || JEV_DEFAULT_MODEL;
  const baseUrl = raw.get(JEV_SETTINGS_KEYS.baseUrl)?.trim() || JEV_DEFAULT_BASE_URL;

  return { enabled, apiKey, routerEnabled, guardEnabled, model, baseUrl };
}

/** Synchronous check — reads feature flag from live settings cache if available. */
export function isJevRouterEnabledSync(config: JevConfig | null | undefined): boolean {
  if (!config) return false;
  return config.enabled && config.routerEnabled && !!config.apiKey;
}

export function isJevGuardEnabledSync(config: JevConfig | null | undefined): boolean {
  if (!config) return false;
  return config.enabled && config.guardEnabled && !!config.apiKey;
}

/**
 * Persist a single JEV setting for the current company.
 *
 * `companyId` is no longer used for the write: on desktop the typed channel
 * takes the company from the authenticated session, so a caller cannot aim the
 * JEV api key at another company. It stays in the signature so the PGlite
 * fallback and the existing call sites keep working unchanged.
 */
export async function setJevSetting(
  companyId: string,
  key: string,
  value: string | null,
): Promise<{ success: boolean; error?: string }> {
  if (isManaged()) {
    // Platform-managed JEV keys cannot be set or revoked from the tenant UI.
    return { success: false, error: 'managed-locked' };
  }
  try {
    // Encrypt apiKey before storing in browser mode
    let storedValue = value;
    if (value && key === JEV_SETTINGS_KEYS.apiKey && !value.startsWith('enc:v1:')) {
      try {
        const { encryptApiKey } = await import('../api/keyVault');
        storedValue = await encryptApiKey(value);
      } catch {
        // fall back to plaintext if vault unavailable (tests)
      }
    }

    if (isElectronPg() && typeof window !== 'undefined' && window.electronDB?.core) {
      const core = window.electronDB.core;
      const res = (value == null || value === ''
        ? await core.deleteSetting({ key })
        : await core.setSetting({ key, value: storedValue ?? null, category: 'ai' })) as {
          success: boolean;
          error?: string;
        };
      return { success: res.success, error: res.success ? undefined : res.error };
    }

    const adapter = await getDbAdapter();
    if (value == null || value === '') {
      const res = await adapter.query(`DELETE FROM settings WHERE company_id = $1 AND key = $2`, [companyId, key]);
      return { success: !!res.success };
    }
    const res = await adapter.query(
      `INSERT INTO settings (company_id, key, value, category) VALUES ($1, $2, $3, 'ai')
       ON CONFLICT (company_id, key) DO UPDATE SET value = EXCLUDED.value`,
      [companyId, key, storedValue],
    );
    return { success: !!res.success, error: res.success ? undefined : (res as { error?: string }).error };
  } catch (e) {
    return { success: false, error: e instanceof Error ? e.message : String(e) };
  }
}

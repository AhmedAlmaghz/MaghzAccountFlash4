/**
 * Provider registry — single source of truth for LLM provider presets (B1).
 *
 * Both transports (Electron main + PGlite browser bridge) speak the
 * OpenAI-compatible `/chat/completions` dialect, so "multi-provider" here
 * means: one preset table (hosts, suggested default models, direct
 * API-key creation links) shared by the settings UI, the save/test flow,
 * and the CI gates — instead of three copies that drift (the page had
 * its own PROVIDERS list, the bridge its host set, the main process its
 * own copy).
 *
 * FREE CHOICE (2026-12-13): presets are convenience shortcuts ONLY. They
 * prefill the base URL; the model field is pure free text (datalist
 * suggestions come from the provider's own live /models catalog, never a
 * hardcoded list) and NOTHING validates the model name client-side — the
 * provider itself is the only authority, proven by the test-connection
 * ping. The former regex/never-existed enforcement is gone on purpose:
 * catalogs rename models monthly and a stale gate only blocked users.
 * There is NO host allow-list (removed 2026-12-13 after it blocked
 * legitimate providers): any https endpoint — plus http to loopback/
 * private/LAN hosts — is reachable; the key goes only to the endpoint
 * the user configured.
 *
 * The `DEFAULT_BASE_URL` / `DEFAULT_MODEL` consts stay declared in
 * electron/aiHandler.js and browserBridge.ts (pinned by
 * providerDefaults.test.ts) — this registry MUST mirror them; the
 * `providers.test.ts` parity test enforces it from the TS side.
 */

export interface ProviderPreset {
  /** Stable id stored in settings (`ai.provider`). */
  id: string;
  /** Canonical base URL (no trailing slash). */
  baseUrl: string;
  /** Suggested model — placeholder/suggestion only, never enforced. */
  defaultModel: string;
  /** Direct page where an API key is created (verified live 2026-12-13). */
  apiKeyUrl?: string;
  /** Hostnames that identify this provider (subset of the SSRF allow-list). */
  hosts: string[];
  /** Short free-form hint about naming (display only, never a gate). */
  hintAr: string;
  hintEn: string;
}

export const PROVIDER_PRESETS: ProviderPreset[] = [
  {
    id: 'gemini',
    baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai',
    defaultModel: 'gemini-3.5-flash-lite',
    apiKeyUrl: 'https://aistudio.google.com/app/apikey',
    hosts: ['generativelanguage.googleapis.com'],
    hintAr: 'أسماء نماذج Gemini مثل gemini-3.7-flash أو gemini-3.5-flash-lite أو gemini-3.1-pro',
    hintEn: 'Gemini model names look like gemini-3.5-flash-lite, gemini-3.7-flash or gemini-3.1-pro',
  },
  {
    id: 'openai',
    baseUrl: 'https://api.openai.com/v1',
    defaultModel: 'gpt-4o-mini',
    apiKeyUrl: 'https://platform.openai.com/api-keys',
    hosts: ['api.openai.com'],
    hintAr: 'أسماء نماذج OpenAI مثل gpt-4o-mini أو gpt-4o أو o3-mini',
    hintEn: 'OpenAI model names look like gpt-4o-mini, gpt-4o or o3-mini',
  },
  {
    id: 'anthropic',
    // Anthropic's OpenAI-SDK compatibility endpoint (same /chat/completions
    // dialect + Bearer auth the transports already speak).
    baseUrl: 'https://api.anthropic.com/v1',
    defaultModel: 'claude-sonnet-4-5',
    apiKeyUrl: 'https://console.anthropic.com/settings/keys',
    hosts: ['api.anthropic.com'],
    hintAr: 'أسماء نماذج Claude مثل claude-sonnet-4-5 (عبر طبقة توافق OpenAI)',
    hintEn: 'Claude model names like claude-sonnet-4-5 (via the OpenAI compatibility endpoint)',
  },
  {
    id: 'openrouter',
    baseUrl: 'https://openrouter.ai/api/v1',
    defaultModel: 'google/gemini-3.8-flash',
    apiKeyUrl: 'https://openrouter.ai/settings/keys',
    hosts: ['openrouter.ai'],
    hintAr: 'أسماء OpenRouter بصيغة vendor/model مثل google/gemini-3.8-flash',
    hintEn: 'OpenRouter names use vendor/model form, e.g. google/gemini-3.8-flash',
  },
  {
    id: 'groq',
    baseUrl: 'https://api.groq.com/openai/v1',
    defaultModel: 'llama-3.3-70b-versatile',
    apiKeyUrl: 'https://console.groq.com/keys',
    hosts: ['api.groq.com'],
    hintAr: 'أسماء نماذج Groq مثل llama-3.3-70b-versatile أو بصيغة vendor/model مثل qwen/qwen3-32b',
    hintEn: 'Groq names like llama-3.3-70b-versatile or vendor/model form like qwen/qwen3-32b',
  },
  {
    id: 'deepseek',
    baseUrl: 'https://api.deepseek.com/v1',
    defaultModel: 'deepseek-chat',
    apiKeyUrl: 'https://platform.deepseek.com/api_keys',
    hosts: ['api.deepseek.com'],
    hintAr: 'نماذج DeepSeek مثل deepseek-chat أو deepseek-reasoner',
    hintEn: 'DeepSeek models like deepseek-chat or deepseek-reasoner',
  },
  {
    id: 'mistral',
    baseUrl: 'https://api.mistral.ai/v1',
    defaultModel: 'mistral-medium-latest',
    apiKeyUrl: 'https://console.mistral.ai/api-keys',
    hosts: ['api.mistral.ai'],
    hintAr: 'نماذج Mistral مثل mistral-medium-latest أو codestral-latest',
    hintEn: 'Mistral models like mistral-medium-latest or codestral-latest',
  },
  {
    id: 'together',
    baseUrl: 'https://api.together.xyz/v1',
    defaultModel: 'meta-llama/Llama-3.3-70B-Instruct-Turbo',
    apiKeyUrl: 'https://api.together.ai/settings/api-keys',
    hosts: ['api.together.xyz'],
    hintAr: 'أسماء Together بصيغة vendor/model مثل meta-llama/Llama-3.3-70B-Instruct-Turbo',
    hintEn: 'Together names use vendor/model form, e.g. meta-llama/Llama-3.3-70B-Instruct-Turbo',
  },
  {
    id: 'xai',
    baseUrl: 'https://api.x.ai/v1',
    defaultModel: 'grok-4',
    apiKeyUrl: 'https://console.x.ai/team/default/api-keys',
    hosts: ['api.x.ai'],
    hintAr: 'نماذج xAI مثل grok-4',
    hintEn: 'xAI models like grok-4',
  },
  {
    id: 'ollama',
    baseUrl: 'http://localhost:11434/v1',
    defaultModel: 'llama3.1',
    apiKeyUrl: 'https://ollama.com/download',
    hosts: ['localhost', '127.0.0.1', '::1'],
    hintAr: 'أي اسم نموذج مسحوب محلياً (تحقق بـ ollama list)',
    hintEn: 'Any locally pulled model name (check with ollama list)',
  },
  // NOTE (Phase-26): the former 'typesafe' chat preset was REMOVED from
  // this grid — api.typesafe.ai serves /v1/systemone (JEV), NOT
  // /chat/completions, so picking it as a chat provider 404'd every call.
  // JEV keeps its dedicated card below; the host stays in the transport
  // allow-lists for OpenAI-compatible gateways that front it.
  {
    id: 'custom',
    baseUrl: '',
    defaultModel: '',
    hosts: [],
    hintAr: 'أي اسم يقبله الخادم المخصص',
    hintEn: 'Any name your custom server accepts',
  },
];

export function getProviderPreset(id: string | null | undefined): ProviderPreset {
  return PROVIDER_PRESETS.find((p) => p.id === id) ?? PROVIDER_PRESETS[PROVIDER_PRESETS.length - 1];
}

/** Identify the provider from a base URL host (falls back to 'custom'). */
export function resolveProviderId(baseUrl: string | null | undefined): string {
  if (!baseUrl) return 'custom';
  let host = '';
  try {
    host = new URL(baseUrl).hostname.toLowerCase();
  } catch {
    return 'custom';
  }
  return PROVIDER_PRESETS.find((p) => p.hosts.includes(host))?.id ?? 'custom';
}

export interface ModelValidation {
  ok: boolean;
  /** Arabic honest error for the UI when !ok. */
  errorAr?: string;
  hintAr?: string;
}

/**
 * Model validation: FREE CHOICE. Any non-empty name is accepted as-is —
 * the user picks the provider and model, we never second-guess the name
 * client-side. (This replaced the B1 regex + never-existed gates on
 * 2026-12-13: catalogs rename monthly, local/custom servers accept
 * arbitrary names, and the only honest validator is the provider itself
 * via the test-connection ping.) Empty = "use the provider default".
 * Kept as an exported seam so transports/UI share one call site.
 */
export function validateModelForProvider(
  _providerId: string | null | undefined,
  _model: string | null | undefined,
): ModelValidation {
  return { ok: true };
}

/** Direct API-key creation page for whatever host a base URL points at. */
export function providerLinkForBaseUrl(baseUrl: string | null | undefined): string | null {
  const preset = getProviderPreset(resolveProviderId(baseUrl));
  return preset.apiKeyUrl ?? null;
}

/** Preset (with its key link) identified from a base URL, for UI hints. */
export function providerPresetForBaseUrl(baseUrl: string | null | undefined): ProviderPreset {
  return getProviderPreset(resolveProviderId(baseUrl));
}

// ─── Failover (B3) ───────────────────────────────────────────────────
// One extra attempt on a SECOND provider when the primary fails
// transiently (429/503/529/timeout). Non-transient failures (auth, model,
// validation) fail fast — retrying them on another provider only burns
// quota. Both transports (Electron main + browser bridge) import the
// SAME implementation from ./providerPolicy.js (Phase-2 shared core) —
// no mirrored copies remain. One source:
export { isTransientProviderError, isTransientProviderStatus } from '../engine/transientProvider';

export interface TripConfig {
  baseUrl: string;
  model: string;
  apiKey: string;
  /** Human label for honest logging (host only, never the key). */
  label: string;
}

/** Failover decision: null = serve the primary failure honestly, no retry. */
export interface FailoverPlan {
  primary: TripConfig;
  fallback: TripConfig;
}

/**
 * Build the failover plan from resolved configs. Phase-2: the implementation
 * lives in the shared plain-JS policy core (./providerPolicy.js) imported by
 * BOTH transports — re-exported here so existing imports keep their path.
 * Returns null (no failover) when the fallback is unconfigured OR identical
 * to the primary endpoint — retrying the same URL+model is the engine's
 * retry job, not failover's.
 */
export { buildFailoverPlan } from './providerPolicy.js';

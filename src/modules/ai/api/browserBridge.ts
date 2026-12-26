import { getDbAdapter } from '@/core/database/adapters';
import { getRelayToken } from '@/core/database/relayClient';
import { getRuntimeContext, isManaged } from '@/core/runtime/appMode';
import { useAppStore } from '@/core/store';
import { useAuthStore } from '@/modules/auth/store';
import { decryptApiKey, encryptApiKey, isEncryptedEnvelope } from './keyVault';
import {
  buildFailoverPlan,
  isTransientProviderError,
} from './providers';
import {
  REQUEST_TIMEOUT_MS,
  STREAM_TIMEOUT_MS,
  TEST_TIMEOUT_MS,
  providerCallCap as policyProviderCallCap,
  buildChatCompletionBody,
  resolveDefaultModel,
  extractModelIds,
  transientStatusMessage,
  isTransientProviderStatus,
  isTransientProviderFailure,
  parseRetryAfterMs,
  sameHostRetryDelayMs,
  validateCallPayload,
} from './providerPolicy.js';
import type {
  AiChatSessionSummary,
  AiPublicConfig,
  AiSaveConfigPayload,
  AiSaveSessionPayload,
  ChatMessage,
  LlmCompletionData,
  LlmMessage,
  LlmStreamChunk,
  LlmTool,
} from '../types';
import type {
  JobBatchDetail,
  JobBatchItem,
  JobBatchItemInput,
  JobBatchSummary,
} from './batchTypes';
// Phase-23: the queue core (single source with the desktop transport).
import * as batchCore from './batchQueueCore.js';
import type { BatchExec } from './batchQueueCore.js';

/**
 * Browser-side AI bridge (PGlite mode).
 *
 * In Electron the LLM proxy runs in the main process (aiHandler.js) so the
 * API key never reaches the renderer and is encrypted with safeStorage.
 * In pure browser/PGlite mode there is no main process, so this module
 * implements the same `window.electronAI` surface directly:
 *   - Settings are persisted in the `settings` table (category='ai').
 *   - The API key is stored in the local PGlite DB (same trust boundary as
 *     the rest of the app's data — it never leaves the machine).
 *   - Chat sessions use the same ai_chat_sessions / ai_chat_messages tables.
 *
 * Security note: unlike Electron, there is no OS keychain here — but the
 * key is NOT stored in plaintext: saveConfig encrypts it with AES-GCM-256
 * under a non-extractable device key (see keyVault.ts) and the settings
 * table holds ciphertext only. A per-company kill-switch
 * (`ai.browser_disabled`) refuses all LLM traffic in browser mode, and the
 * stored key can be revoked (deleted) from AiSettingsPage at any time.
 */

const AI_CATEGORY = 'ai';
const KEY_SETTING = 'ai.api_key';
const PROVIDER_SETTING = 'ai.provider';
const BASE_URL_SETTING = 'ai.base_url';
const MODEL_SETTING = 'ai.model';
const ENABLED_SETTING = 'ai.enabled';
/** Browser-only kill-switch (P1-1): no LLM traffic leaves the browser when 'true'. */
const BROWSER_DISABLED_SETTING = 'ai.browser_disabled';
const BROWSER_DISABLED_ERROR = 'وضع المتصفح للذكاء الاصطناعي معطّل لهذه الشركة — فعّله من إعدادات الذكاء الاصطناعي أو استخدم تطبيق سطح المكتب';
/** Session token budget (B2): total tokens per chat session; 0/missing = unlimited. */
const BUDGET_SETTING = 'ai.token_budget_per_session';
/** Phase-1 prompt-cache switch: only the literal 'false' disables. */
const PROMPT_CACHE_SETTING = 'ai.prompt_cache_enabled';
/** Fallback provider (B3): tried ONCE when the primary fails transiently. */
const FALLBACK_PROVIDER_SETTING = 'ai.fallback_provider';
const FALLBACK_BASE_URL_SETTING = 'ai.fallback_base_url';
const FALLBACK_MODEL_SETTING = 'ai.fallback_model';
const FALLBACK_KEY_SETTING = 'ai.fallback_api_key';

function readTokenBudget(settings: Record<string, string>): number | null {
  const n = Number(settings[BUDGET_SETTING]);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : null;
}

function isPromptCacheEnabled(settings: Record<string, string>): boolean {
  return settings[PROMPT_CACHE_SETTING] !== 'false';
}

// ─── Provider call budget ────────────────────────────────────────────────────
// Per-user hourly cap on provider calls (mirror of aiHandler.js). Without it
// a stuck renderer (or a tool loop that slips past MAX_ITERATIONS in a buggy
// future) can issue unlimited paid calls from the browser. Default 120/hour;
// override via the ai.rate_limit_hour setting ('0' disables the limiter).
// Sliding window of timestamps. Metered paths: complete() + startStream() —
// the renderer's two real provider-call routes (streaming is the primary).
const AI_RATE_LIMIT_HOUR = 120;
const RATE_LIMIT_SETTING = 'ai.rate_limit_hour';
const userCallLog = new Map<string, number[]>(); // userId → epoch-ms timestamps

function pruneRateLog(userId: string): { log: number[]; now: number } {
  const now = Date.now();
  const hourAgo = now - 3_600_000;
  const log = (userCallLog.get(userId) || []).filter((t) => t > hourAgo);
  userCallLog.set(userId, log);
  if (userCallLog.size > 500) {
    // drop the oldest entries entirely (long-gone sessions)
    const oldestKey = userCallLog.keys().next().value;
    if (oldestKey !== undefined) userCallLog.delete(oldestKey);
  }
  return { log, now };
}

/**
 * Phase-0 fix: `'0'` must disable (the old `Number(x) || 120` turned '0'
 * into 120 — the documented opt-out could never trigger). Non-numeric or
 * missing → default; finite values are floored; <= 0 disables.
 */
function providerCallCap(settings: Record<string, string>): number {
  // Phase-2: cap math lives in the shared policy core (providerPolicy.js).
  return policyProviderCallCap(settings[RATE_LIMIT_SETTING], AI_RATE_LIMIT_HOUR);
}

/**
 * Reserve-at-gate acquisition (Phase-0): the old check-then-record-on-
 * success pattern let N concurrent calls all pass the gate before any
 * recorded. Acquiring pushes the timestamp BEFORE the provider call;
 * callers refund it on failure paths via refundProviderCall, so honest
 * failures still don't burn budget — but the race window is closed.
 * Returns: false = limited, null = disabled/no-identity, number = stamp.
 */
function acquireProviderCall(userId: string | null | undefined, settings: Record<string, string>): number | null | false {
  if (!userId) return null;
  const cap = providerCallCap(settings);
  if (cap <= 0) return null;
  const { log, now } = pruneRateLog(userId);
  if (log.length >= cap) return false;
  log.push(now);
  userCallLog.set(userId, log);
  return now;
}

function refundProviderCall(userId: string | null | undefined, stamp: number | null | false): void {
  if (!userId || typeof stamp !== 'number') return;
  const log = userCallLog.get(userId);
  if (!log) return;
  const idx = log.lastIndexOf(stamp);
  if (idx >= 0) log.splice(idx, 1);
  userCallLog.set(userId, log);
}

function rateLimitMessage(): string {
  return 'انتهت حصة الذكاء الاصطناعي لهذا المستخدم خلال الساعة (120 طلباً) — انتظر قليلاً ثم أعد المحاولة. يمكن للمسؤول رفع الحد من إعدادات ai.rate_limit_hour.';
}

/**
 * Session authorization boundary (Phase-0, multi-tenant decision).
 * The bridge previously trusted caller-supplied companyId/userId in every
 * payload — any page script could read/overwrite any company's AI config
 * and spend any company's key in PGlite mode. Now identity and company
 * come from the authenticated session (auth store + active company),
 * payload values must MATCH the session, and each method declares its
 * permission. Fail-closed: no session → refused. This mirrors the
 * Electron transport, where authenticateIpcSession derives identity
 * sender-side per channel. (In web-relay mode relayGuard additionally
 * enforces tenant+permission per statement — defense in depth.)
 */
function bridgeAuthError(
  payload: { companyId?: string; userId?: string },
  permissions: readonly string[],
): string | null {
  const auth = useAuthStore.getState();
  const user = auth.user;
  if (!user) return 'غير مسجل الدخول — لا يمكن تنفيذ عمليات الذكاء الاصطناعي';
  let activeCompanyId: string | undefined;
  try {
    activeCompanyId = useAppStore.getState().activeCompany?.id;
  } catch { /* store unavailable in some test envs */ }
  const sessionCompanyId = activeCompanyId || user.companyId || null;
  if (payload.companyId && sessionCompanyId && payload.companyId !== sessionCompanyId) {
    return 'تعارض الشركة: الطلب لا يخص الشركة الحالية في الجلسة';
  }
  if (payload.userId && payload.userId !== user.id) {
    return 'تعارض المستخدم: لا يمكن تنفيذ العملية نيابة عن مستخدم آخر';
  }
  if (!permissions.some((p) => auth.hasPermission(p))) {
    return 'ليس لديك صلاحية تنفيذ هذه العملية';
  }
  return null;
}

/** Test-only: clear the per-user call log (module-level state shared across tests). */
export function resetAiRateLimiterForTests(): void {
  userCallLog.clear();
}

/**
 * Resolve the stored fallback trip (B3). The key rides the same device
 * vault as the primary (ciphertext at rest, legacy plaintext honored).
 * Returns raw partial config — buildFailoverPlan decides sufficiency.
 */
async function readFallbackConfig(
  companyId: string,
  preloaded?: Record<string, string>,
): Promise<{ provider?: string; baseUrl?: string; model?: string; apiKey?: string }> {
  // Managed hosting: a single platform-owned gateway — no second provider.
  if (isManaged()) return {};
  const settings = preloaded ?? await readAiSettingsFast(companyId);
  const raw = settings[FALLBACK_KEY_SETTING] || null;
  let apiKey = '';
  if (raw) {
    apiKey = isEncryptedEnvelope(raw) ? (await decryptApiKey(raw)) || '' : raw;
  }
  return {
    provider: settings[FALLBACK_PROVIDER_SETTING] || undefined,
    baseUrl: settings[FALLBACK_BASE_URL_SETTING] || undefined,
    model: settings[FALLBACK_MODEL_SETTING] || undefined,
    apiKey: apiKey || undefined,
  };
}

const DEFAULT_BASE_URL = 'https://generativelanguage.googleapis.com/v1beta/openai/';
// Default model — see electron/aiHandler.js (kept in sync by
// providerDefaults.test.ts) and the gemini preset in providers.ts.
const DEFAULT_MODEL = 'gemini-3.5-flash-lite';
// Phase-25: host → catalog default model (mirror of providers.ts presets
// and electron/aiHandler.js; providerDefaults.test.ts pins the Gemini row).
const PRESET_MODEL_BY_HOST: Record<string, string> = {
  'generativelanguage.googleapis.com': 'gemini-3.5-flash-lite',
  'api.openai.com': 'gpt-4o-mini',
  'api.anthropic.com': 'claude-sonnet-4-5',
  'openrouter.ai': 'google/gemini-3.8-flash',
  'api.groq.com': 'llama-3.3-70b-versatile',
  'api.deepseek.com': 'deepseek-chat',
  'api.mistral.ai': 'mistral-medium-latest',
  'api.together.xyz': 'meta-llama/Llama-3.3-70B-Instruct-Turbo',
  'api.x.ai': 'grok-4',
  'localhost': 'llama3.1',
  '127.0.0.1': 'llama3.1',
  '::1': 'llama3.1',
};
// REQUEST_TIMEOUT_MS/STREAM_TIMEOUT_MS/TEST_TIMEOUT_MS now come from
// ./providerPolicy.js (Phase-2 shared core — single source for both
// transports; streaming stays below the 120s renderer watchdog).

// Same transport rule as aiHandler.js (parity pinned by
// providerDefaults.test.ts): provider endpoints are FREE choice — no host
// allow-list (the former gate was removed 2026-12-13 on product directive
// after it blocked legitimate providers). https everywhere, except plain
// http to loopback/private/LAN hosts (local model servers).
function isLocalHttpHost(hostname: string): boolean {
  const host = String(hostname || '').toLowerCase();
  if (host === 'localhost' || host === '127.0.0.1' || host === '::1' || host === '[::1]') return true;
  if (host.endsWith('.local')) return true;
  const m = host.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (!m) return false;
  const a = Number(m[1]);
  const b = Number(m[2]);
  if (a === 127) return true;                        // 127.0.0.0/8 loopback
  if (a === 10) return true;                         // 10.0.0.0/8 private
  if (a === 172 && b >= 16 && b <= 31) return true;  // 172.16.0.0/12 private
  if (a === 192 && b === 168) return true;           // 192.168.0.0/16 private
  return false;
}

function normalizeBaseUrl(url: string): string {
  const normalized = (url || DEFAULT_BASE_URL).replace(/\/+$/, '');
  let parsed: URL;
  try {
    parsed = new URL(normalized);
  } catch {
    throw new Error('عنوان مزود الذكاء الاصطناعي غير صالح');
  }
  if (parsed.protocol !== 'https:' && !(isLocalHttpHost(parsed.hostname) && parsed.protocol === 'http:')) {
    throw new Error('يجب أن يستخدم مزود الذكاء الاصطناعي HTTPS (أو HTTP فقط لمزود محلي أو على شبكتك المحلية)');
  }
  return parsed.toString().replace(/\/+$/, '');
}

function maskKey(key: string | null): string | null {
  if (!key) return null;
  if (key.length <= 8) return '****';
  return `${key.slice(0, 4)}...${key.slice(-4)}`;
}

// ─── Settings persistence (via the active DB adapter) ──────────────────────

async function readAiSettings(companyId: string): Promise<Record<string, string>> {
  const adapter = await getDbAdapter();
  const result = await adapter.query<{ key: string; value: string | null }>(
    'SELECT key, value FROM settings WHERE company_id = $1 AND category = $2',
    [companyId, AI_CATEGORY]
  );
  const map: Record<string, string> = {};
  for (const row of result.rows || []) {
    if (row.value != null) map[row.key] = row.value;
  }
  return map;
}

// ─── Managed hosting (platform-owned gateway) ───────────────────────────────
// In managed mode the browser never sees a provider key or URL: calls go to
// the same-origin OpenAI-compatible proxy (`/api/ai`) authenticated with the
// relay session JWT, and the server forwards to Vercel AI Gateway with the
// tenant's wallet. Only the default model is a device preference.

const MANAGED_MODEL_PREF_KEY = 'maghz-managed-ai-model';

function managedAiBaseUrl(): string {
  const origin = typeof location !== 'undefined' && location.origin ? location.origin : 'http://localhost';
  return `${origin}/api/ai`;
}

function managedAllowedModels(): string[] {
  const models = getRuntimeContext()?.ai?.models;
  return Array.isArray(models) ? models.filter((m): m is string => typeof m === 'string' && !!m) : [];
}

function managedSelectedModel(): string {
  const ctx = getRuntimeContext();
  const allowed = managedAllowedModels();
  let stored: string | null = null;
  try { stored = localStorage.getItem(MANAGED_MODEL_PREF_KEY); } catch { /* ignore */ }
  if (stored && (allowed.length === 0 || allowed.includes(stored))) return stored;
  if (ctx?.ai?.defaultModel) return ctx.ai.defaultModel;
  return allowed[0] || '';
}

function managedAiSettings(): Record<string, string> {
  const ctx = getRuntimeContext();
  return {
    [PROVIDER_SETTING]: 'managed',
    [BASE_URL_SETTING]: managedAiBaseUrl(),
    [MODEL_SETTING]: managedSelectedModel(),
    [ENABLED_SETTING]: ctx?.features?.ai === false ? 'false' : 'true',
    [PROMPT_CACHE_SETTING]: 'true',
  };
}

async function managedListModels(): Promise<{ success: boolean; data?: string[]; error?: string }> {
  const token = getRelayToken();
  if (!token) return { success: false, error: 'انتهت الجلسة — سجّل الدخول مجدداً' };
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), TEST_TIMEOUT_MS);
  try {
    const res = await fetch(`${managedAiBaseUrl()}/models`, {
      headers: { Authorization: `Bearer ${token}` },
      signal: controller.signal,
    });
    if (!res.ok) {
      const body = await res.json().catch(() => null) as { error?: { message?: string } } | null;
      return { success: false, error: body?.error?.message || `تعذّر جلب النماذج (${res.status})` };
    }
    const data = await res.json().catch(() => null);
    return { success: true, data: extractModelIds(data) };
  } catch (err) {
    return { success: false, error: err instanceof Error ? err.message : String(err) };
  } finally {
    clearTimeout(timer);
  }
}

/** Settings read with a hard ceiling: a wedged local DB must surface an
 * honest error, never an eternal spinner with no chunks and no done. */
const SETTINGS_TIMEOUT_MS = 15_000;
async function readAiSettingsFast(companyId: string): Promise<Record<string, string>> {
  if (isManaged()) return managedAiSettings();
  return await Promise.race([
    readAiSettings(companyId),
    new Promise<Record<string, string>>((_, reject) =>
      setTimeout(() => reject(new Error('انتهت مهلة قراءة إعدادات الذكاء الاصطناعي — تحقق من قاعدة البيانات المحلية وحاول مجدداً')), SETTINGS_TIMEOUT_MS),
    ),
  ]);
}

async function upsertAiSetting(companyId: string, key: string, value: string): Promise<void> {
  const adapter = await getDbAdapter();
  await adapter.query(
    `INSERT INTO settings (company_id, key, value, category)
     VALUES ($1::uuid, $2, $3, $4)
     ON CONFLICT (company_id, key) DO UPDATE SET value = $3, updated_at = NOW()`,
    [companyId, key, value, AI_CATEGORY]
  );
}

async function deleteAiSetting(companyId: string, key: string): Promise<void> {
  const adapter = await getDbAdapter();
  await adapter.query(
    `DELETE FROM settings WHERE company_id = $1::uuid AND key = $2`,
    [companyId, key]
  );
}

function isBrowserDisabled(settings: Record<string, string>): boolean {
  return settings[BROWSER_DISABLED_SETTING] === 'true';
}

/** Master kill-switch — mirrors the main-process check (`ai.enabled`). */
function isAiDisabled(settings: Record<string, string>): boolean {
  return String(settings[ENABLED_SETTING] ?? 'true').toLowerCase() === 'false';
}

const AI_DISABLED_ERROR = 'الذكاء الاصطناعي معطّل لهذه الشركة — فعّله من إعدادات الذكاء الاصطناعي';

/**
 * Message-shape guard — mirrors aiHandler.js isValidMessages. The browser
 * transport used to forward arbitrary payloads to the provider (no cap), so a
 * runaway history/oversized message cost a paid 400 instead of failing fast.
 * Non-string content (multimodal parts) is allowed, exactly like main.
 */
// 2026-12-26: ceilings raised to the practical maximum (2000 messages,
// 512K chars per message role) — mirrors electron/aiHandler.js. The old
// 100/20K/48K caps rejected legitimate long sessions with the misleading
// "messages must be a non-empty array" error; real budgeting is the
// engine's context pruning + tool-result compaction, and oversize beyond
// the MODEL's window now surfaces as the provider's own clear error.
export const SYSTEM_MESSAGE_MAX = 512_000;
export const CONVERSATION_MESSAGE_MAX = 512_000;
export const MAX_MESSAGES = 2000;
const INVALID_MESSAGES_ERROR = `messages must be a non-empty array (max ${MAX_MESSAGES}, ${CONVERSATION_MESSAGE_MAX / 1000}K/${SYSTEM_MESSAGE_MAX / 1000}K chars)`;
function isValidMessages(messages: unknown): messages is LlmMessage[] {
  return (
    Array.isArray(messages) &&
    messages.length > 0 &&
    messages.length <= MAX_MESSAGES &&
    messages.every((m) => {
      const msg = m as { role?: unknown; content?: unknown } | null;
      return (
        !!msg &&
        typeof msg.role === 'string' &&
        (typeof msg.content !== 'string' ||
          msg.content.length <= (msg.role === 'system' ? SYSTEM_MESSAGE_MAX : CONVERSATION_MESSAGE_MAX))
      );
    })
  );
}

type StoredKeyState =
  | { key: null; storage: 'none' | 'foreign-envelope' }
  | { key: string; storage: 'encrypted-device' | 'plaintext-legacy' | 'session' };

/**
 * Resolve the stored API key to plaintext for a single provider call.
 * Ciphertext (`enc:v1:`) is decrypted via the device vault; anything else
 * is a legacy plaintext row (read for backward compatibility, upgraded to
 * ciphertext on the next save). The plaintext never persists beyond the
 * request — it lives only in this call's memory.
 */
async function readApiKey(
  companyId: string,
  preloaded?: Record<string, string>,
): Promise<StoredKeyState> {
  // Managed hosting: the bearer is the relay session JWT (never a provider key).
  if (isManaged()) {
    const token = getRelayToken();
    return token ? { key: token, storage: 'session' } : { key: null, storage: 'none' };
  }
  const settings = preloaded ?? await readAiSettingsFast(companyId);
  const raw = settings[KEY_SETTING] || null;
  if (!raw) return { key: null, storage: 'none' };
  if (isEncryptedEnvelope(raw)) {
    const key = await decryptApiKey(raw);
    if (key) return { key, storage: 'encrypted-device' };
    // Phase-25: an envelope WITHOUT the browser `iv:ct` colon shape is a
    // desktop safeStorage key this transport cannot read — report it as
    // foreign instead of a misleading 'none'. A colon-bearing but
    // undecryptable row (lost device key) stays 'none'.
    const rest = raw.slice('enc:v1:'.length);
    return { key: null, storage: rest.includes(':') ? 'none' : 'foreign-envelope' };
  }
  return { key: raw, storage: 'plaintext-legacy' };
}

// ─── Provider HTTP calls ────────────────────────────────────────────────────

interface CallOptions {
  baseUrl: string;
  apiKey: string;
  model: string;
  messages: LlmMessage[];
  tools?: LlmTool[];
  temperature?: number;
  maxTokens?: number;
  /** Phase-1 prompt-cache switch (settings ai.prompt_cache_enabled). */
  promptCache?: boolean;
  timeoutMs?: number;
  /** Fallback route for B3 failover (raw partial config; plan decides). */
  fallback?: { provider?: string; baseUrl?: string; model?: string; apiKey?: string };
}

async function callChatCompletion(opts: CallOptions): Promise<{ success: boolean; data?: LlmCompletionData; error?: string; status?: number; retryAfterMs?: number | null }> {
  // Phase-25: shared body builder (reasoning models adapted per-model).
  const body = buildChatCompletionBody({
    model: opts.model,
    baseUrl: opts.baseUrl,
    promptCache: opts.promptCache,
    messages: opts.messages,
    tools: opts.tools,
    temperature: opts.temperature,
    maxTokens: opts.maxTokens,
  }) as Record<string, unknown>;

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), opts.timeoutMs ?? REQUEST_TIMEOUT_MS);
  try {
    const res = await fetch(`${normalizeBaseUrl(opts.baseUrl)}/chat/completions`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${opts.apiKey}`,
        ...(isManaged() ? { 'X-Maghz-Mode': 'managed' } : {}),
      },
      body: JSON.stringify(body),
      signal: controller.signal,
    });

    const text = await res.text();
    let data: { error?: { message?: string }; message?: string; choices?: Array<{ message?: { content?: string | null; tool_calls?: unknown[] }; finish_reason?: string | null }>; usage?: unknown } | null = null;
    try { data = text ? JSON.parse(text) : null; } catch { /* non-JSON body */ }

    if (!res.ok) {
      // Phase-27: status-classified transient message (shared core).
      // Phase-49: status + Retry-After ride along for the same-host retry.
      const retryAfterMs = parseRetryAfterMs(res.headers?.get?.('retry-after') ?? null);
      const transientMsg = transientStatusMessage(res.status);
      if (transientMsg) return { success: false, error: transientMsg, status: res.status, retryAfterMs };
      const msg = data?.error?.message || data?.message || text?.slice(0, 300) || `HTTP ${res.status}`;
      // Managed proxy errors (quota, suspended, session) are already
      // user-facing Arabic sentences — surface them verbatim.
      if (isManaged()) return { success: false, error: msg, status: res.status, retryAfterMs };
      return { success: false, error: `LLM provider error (${res.status}): ${msg}`, status: res.status, retryAfterMs };
    }

    const choice = data?.choices?.[0];
    if (!choice) return { success: false, error: 'LLM provider returned an empty response' };

    const message = choice.message || {};
    const toolCalls = Array.isArray(message.tool_calls)
      ? message.tool_calls.map((tc) => {
        const fn = (tc as { function?: { name?: string; arguments?: string;[k: string]: unknown } }).function || {};
        const extras: Record<string, unknown> = {};
        for (const key of Object.keys(fn)) {
          if (key !== 'name' && key !== 'arguments') extras[key] = fn[key];
        }
        const parsedArgs = safeParseArgs(fn.arguments);
        return {
          id: (tc as { id?: string }).id || `call_${(crypto.randomUUID()).slice(9, 23).replace(/-/g, '')}`,
          name: fn.name || '',
          arguments: parsedArgs.arguments,
          // Phase-23: truncated argument JSON flagged, never silently {}
          // (mirror of aiHandler.js — see types.ts LlmToolCallResult).
          ...(parsedArgs.argsTruncated ? { argsTruncated: true } : {}),
          function: extras,
        };
      })
      : [];
    // P2 parity fix (mirrors aiHandler): Gemini sometimes returns
    // thought_signature at the MESSAGE level (not per tool call). Without
    // propagation the non-streaming browser path drops it and later
    // function-calling rounds can be rejected by the provider.
    {
      const msgTs = (message as { thought_signature?: unknown }).thought_signature;
      if (msgTs && toolCalls.length > 0) {
        for (const tc of toolCalls) {
          tc.function = tc.function || {};
          (tc.function as Record<string, unknown>).thought_signature = msgTs;
        }
      }
    }

    return {
      success: true,
      data: {
        content: typeof message.content === 'string' ? message.content : '',
        toolCalls,
        finishReason: choice.finish_reason || null,
        usage: (data?.usage as LlmCompletionData['usage']) || null,
      },
    };
  } catch (err) {
    if ((err as Error)?.name === 'AbortError') {
      return { success: false, error: 'انتهت مهلة الاتصال بمزود الذكاء الاصطناعي (timeout)' };
    }
    return { success: false, error: `تعذر الاتصال بمزود الذكاء الاصطناعي: ${(err as Error).message}` };
  } finally {
    clearTimeout(timer);
  }
}

function safeParseArgs(raw: unknown): { arguments: Record<string, unknown>; argsTruncated?: boolean } {
  if (typeof raw !== 'string' || !raw.trim()) return { arguments: {} };
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return { arguments: {}, argsTruncated: true };
    }
    return { arguments: parsed as Record<string, unknown> };
  } catch {
    return { arguments: {}, argsTruncated: true };
  }
}

// ─── Streaming ──────────────────────────────────────────────────────────────

type ChunkCallback = (chunk: LlmStreamChunk) => void;
type DoneCallback = (result: { success: boolean; error?: string }) => void;

// Per-stream routing: each stream owns its handlers + AbortController so a
// stale/abandoned stream can never deliver into — or abort — another one.
// The 'legacy' key preserves the old singleton behavior for callers that
// predate stream ids.
const streamSubs = new Map<string, { onChunk?: ChunkCallback; onDone?: DoneCallback }>();
const streamControllers = new Map<string, AbortController>();
const LEGACY_STREAM_KEY = 'legacy';

function emitChunk(chunk: LlmStreamChunk, streamId?: string): void {
  const sub = streamSubs.get(streamId || LEGACY_STREAM_KEY);
  if (sub?.onChunk) sub.onChunk(chunk);
}

function emitDone(result: { success: boolean; error?: string }, streamId?: string): void {
  const sub = streamSubs.get(streamId || LEGACY_STREAM_KEY);
  if (sub?.onDone) sub.onDone(result);
}

function trackController(streamId: string | undefined, controller: AbortController): void {
  streamControllers.set(streamId || LEGACY_STREAM_KEY, controller);
}

function untrackController(streamId: string | undefined): void {
  streamControllers.delete(streamId || LEGACY_STREAM_KEY);
}

/**
 * Runs an SSE stream to completion. Resolves `true` only when the success
 * done-event was emitted — failures (HTTP error, timeout, abort, throw)
 * resolve `false` so the caller does not burn the hourly provider budget.
 */
async function runStream(opts: CallOptions & { streamId?: string }): Promise<boolean> {
  // Phase-0 fix: the body is built PER ATTEMPT with that attempt's model.
  // The old code built it once with the primary model and reused it on
  // the fallback host — a different-model fallback (the normal case)
  // sent an unknown model name and 404'd.
  const makeBody = (model: string, baseUrl: string): Record<string, unknown> =>
    buildChatCompletionBody({
      model,
      baseUrl,
      promptCache: opts.promptCache,
      messages: opts.messages,
      tools: opts.tools,
      temperature: opts.temperature,
      maxTokens: opts.maxTokens,
      stream: true,
    }) as Record<string, unknown>;

  const controller = new AbortController();
  trackController(opts.streamId, controller);
  // Streaming has a longer budget than a plain completion (see STREAM_TIMEOUT_MS).
  const timer = setTimeout(() => controller.abort(), opts.timeoutMs ?? STREAM_TIMEOUT_MS);
  const startedAt = Date.now(); // Phase-50 same-host retry elapsed guard
  const openStream = async (baseUrl: string, apiKey: string, model: string): Promise<Response> =>
    fetch(`${normalizeBaseUrl(baseUrl)}/chat/completions`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${apiKey}`,
        ...(isManaged() ? { 'X-Maghz-Mode': 'managed' } : {}),
      },
      body: JSON.stringify(makeBody(model, baseUrl)),
      signal: controller.signal,
    });
  const fallbackPlan = () => {
    if (!opts.fallback) return null;
    let host = opts.baseUrl;
    try {
      host = new URL(opts.baseUrl).hostname;
    } catch { /* keep raw */ }
    return buildFailoverPlan(
      { baseUrl: opts.baseUrl, model: opts.model, apiKey: opts.apiKey, label: host },
      opts.fallback,
    );
  };
  try {
    let res: Response;
    try {
      res = await openStream(opts.baseUrl, opts.apiKey, opts.model);
    } catch (connectErr) {
      // Phase-50 same-host retry (pre-stream): a fast connect failure
      // (reset/refused) gets ONE bounded retry on the same host before
      // failover — never after an abort, never after a long attempt.
      let recovered: Response | null = null;
      if (!controller.signal.aborted) {
        const delay = sameHostRetryDelayMs({ elapsedMs: Date.now() - startedAt, retryAfterMs: null });
        if (delay !== null) {
          console.warn(`[ai] same-host stream retry after connect failure (delay ${delay}ms)`);
          await new Promise((resolve) => setTimeout(resolve, delay));
          recovered = await openStream(opts.baseUrl, opts.apiKey, opts.model).catch(() => null);
        }
      }
      if (recovered) {
        res = recovered;
      } else {
        // Connect-phase throw (reset/timeout before any byte): safe to retry
        // once on the fallback, mirroring aiHandler.js. The old browser path
        // failed over only on HTTP !ok at open and lost these entirely.
        const plan = fallbackPlan();
        if (!plan) throw connectErr;
        console.warn(`[ai] failover: primary connection failed pre-stream — retrying once on ${plan.fallback.label}`);
        res = await openStream(plan.fallback.baseUrl, plan.fallback.apiKey, plan.fallback.model);
        opts = { ...opts, baseUrl: plan.fallback.baseUrl, model: plan.fallback.model, apiKey: plan.fallback.apiKey };
      }
    }
    // B3 failover — pre-chunk only: nothing has been read yet at this
    // point, so re-opening the SAME request on the fallback is safe. Once
    // bytes flow there is no resume protocol — the turn stays primary.
    if (!res.ok) {
      const firstStatus = res.status;
      const firstRetryAfterMs = parseRetryAfterMs(res.headers?.get?.('retry-after') ?? null);
      const text = await res.text().catch(() => '');
      const probe = `LLM provider error (${firstStatus}): ${text?.slice(0, 300)}`;
      // Phase-27: status first (authoritative), text regex as backstop.
      // Phase-50: ONE same-host retry (pre-body-read) before failover.
      const firstTransient = isTransientProviderStatus(firstStatus) || isTransientProviderError(probe);
      if (firstTransient && !controller.signal.aborted) {
        const delay = sameHostRetryDelayMs({ elapsedMs: Date.now() - startedAt, retryAfterMs: firstRetryAfterMs });
        if (delay !== null) {
          console.warn(`[ai] same-host stream retry after transient ${firstStatus} (delay ${delay}ms)`);
          await new Promise((resolve) => setTimeout(resolve, delay));
          const retryRes = await openStream(opts.baseUrl, opts.apiKey, opts.model).catch(() => null);
          if (retryRes) res = retryRes;
        }
      }
      if (res.ok) {
        // Same-host retry recovered — fall through to the body read below.
      } else if (isTransientProviderStatus(res.status) && opts.fallback) {
        let host = opts.baseUrl;
        try {
          host = new URL(opts.baseUrl).hostname;
        } catch { /* keep raw */ }
        const plan = fallbackPlan();
        if (plan) {
          console.warn(`[ai] failover: primary ${host} failed pre-stream — retrying once on ${plan.fallback.label}`);
          res = await openStream(plan.fallback.baseUrl, plan.fallback.apiKey, plan.fallback.model);
          // Swap identity so usage/attribution follow the serving route.
          opts = { ...opts, baseUrl: plan.fallback.baseUrl, model: plan.fallback.model, apiKey: plan.fallback.apiKey };
        }
      }
    }
    if (!res.ok || !res.body) {
      const transientMsg = transientStatusMessage(res.status);
      if (transientMsg) {
        emitDone({ success: false, error: transientMsg }, opts.streamId);
        return false;
      }
      const text = await res.text().catch(() => '');
      const msg = text?.slice(0, 300) || `HTTP ${res.status}`;
      emitDone({ success: false, error: `LLM provider error (${res.status}): ${msg}` }, opts.streamId);
      return false;
    }

    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    let finalUsage: LlmStreamChunk['usage'] = null;

    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });

        const lines = buffer.split('\n');
        buffer = lines.pop() || '';

        for (const line of lines) {
          const trimmed = line.trim();
          if (!trimmed || !trimmed.startsWith('data:')) continue;
          const payload = trimmed.slice(5).trim();
          if (payload === '[DONE]') continue;
          try {
            const chunk = JSON.parse(payload) as {
              choices?: Array<{
                delta?: { content?: string; tool_calls?: Array<{ index?: number; id?: string; function?: { name?: string; arguments?: string; thought_signature?: string } }>; thought_signature?: string };
                finish_reason?: string | null;
                thought_signature?: string;
              }>;
              usage?: LlmStreamChunk['usage'];
              thought_signature?: string;
            };
            // Phase-25: usage rides its own final chunk (choices: []) —
            // capture BEFORE the !choice bail (mirror of aiHandler.js).
            if (chunk.usage) finalUsage = chunk.usage;
            const choice = chunk.choices?.[0];
            if (!choice) {
              // Phase-26: usage-only chunk — emit it now instead of losing
              // finalUsage when no finish_reason chunk follows (mirror).
              if (finalUsage) emitChunk({ type: 'finish', usage: finalUsage }, opts.streamId);
              continue;
            }

            const delta = choice.delta || {};
            const finishReason = choice.finish_reason;

            if (delta.content) {
              emitChunk({ type: 'content', content: delta.content }, opts.streamId);
            }
            if (delta.tool_calls) {
              for (const tc of delta.tool_calls) {
                emitChunk(
                  {
                    type: 'tool_call_delta',
                    toolCall: {
                      index: tc.index ?? 0,
                      id: tc.id,
                      function: tc.function
                        ? {
                          name: tc.function.name,
                          arguments: tc.function.arguments,
                          thought_signature: tc.function.thought_signature,
                        } as { name?: string; arguments?: string; thought_signature?: string }
                        : undefined,
                    },
                  },
                  opts.streamId,
                );
              }
            }
            const ts = delta.thought_signature || chunk.thought_signature || choice?.thought_signature;
            if (ts) {
              emitChunk({ type: 'tool_call_extra', thoughtSignature: ts }, opts.streamId);
            }
            if (finishReason) {
              emitChunk({ type: 'finish', finishReason, usage: finalUsage }, opts.streamId);
            }
          } catch {
            // ignore malformed chunks
          }
        }
      }
    } finally {
      reader.releaseLock();
    }

    emitDone({ success: true }, opts.streamId);
    return true;
  } catch (err) {
    if ((err as Error)?.name === 'AbortError') {
      emitDone({ success: false, error: 'انتهت مهلة الاتصال بمزود الذكاء الاصطناعي (timeout)' }, opts.streamId);
    } else {
      emitDone({ success: false, error: `تعذر الاتصال بمزود الذكاء الاصطناعي: ${(err as Error).message}` }, opts.streamId);
    }
    return false;
  } finally {
    clearTimeout(timer);
    untrackController(opts.streamId);
  }
}

// ─── Chat persistence ──────────────────────────────────────────────────────

/**
 * Cap for tool-call summaries written to storage. Rendered report tables can
 * reach 100KB+ per card — rewriting all of them on EVERY autosave saturates
 * slow transports (PGlite on the UI thread). The restore path shows the
 * model the same text, and the engine's own LLM view is already capped at
 * the same size (TOOL_RESULT_MAX_CHARS) — nothing of model value is lost.
 */
export const PERSIST_SUMMARY_MAX_CHARS = 4000;
const PERSIST_TRUNC_MARKER = '\n…(تم اقتصاص الملخص عند الحفظ)';
export function truncateForPersist(toolCall: ChatMessage['toolCall']): ChatMessage['toolCall'] {
  if (!toolCall || typeof toolCall.resultSummary !== 'string') return toolCall;
  if (toolCall.resultSummary.length <= PERSIST_SUMMARY_MAX_CHARS) return toolCall;
  return {
    ...toolCall,
    resultSummary: toolCall.resultSummary.slice(0, PERSIST_SUMMARY_MAX_CHARS) + PERSIST_TRUNC_MARKER,
  };
}

const ATTACHMENT_KINDS = new Set(['image', 'pdf', 'spreadsheet', 'audio', 'other']);

function isValidChatMessageAttachments(attachments: unknown): boolean {
  return (
    attachments === undefined ||
    attachments === null ||
    (Array.isArray(attachments) &&
      (attachments as Array<Record<string, unknown>>).every(
        (a) =>
          a &&
          typeof a.id === 'string' &&
          typeof a.name === 'string' &&
          typeof a.sha256 === 'string' &&
          ATTACHMENT_KINDS.has(a.kind as string)
      ))
  );
}

function parseMessageAttachments(raw: unknown): ChatMessage['attachments'] {
  try {
    const val = typeof raw === 'string' ? JSON.parse(raw) : raw;
    if (!Array.isArray(val) || val.length === 0) return undefined;
    if (!isValidChatMessageAttachments(val)) return undefined;
    return val as ChatMessage['attachments'];
  } catch {
    return undefined;
  }
}

function isValidChatMessages(messages: unknown): boolean {
  return (
    Array.isArray(messages) &&
    messages.every(
      (m) =>
        m &&
        typeof (m as ChatMessage).id === 'string' &&
        ((m as ChatMessage).role === 'user' || (m as ChatMessage).role === 'assistant') &&
        ((m as ChatMessage).kind === 'text' || (m as ChatMessage).kind === 'tool' || (m as ChatMessage).kind === 'error') &&
        typeof (m as ChatMessage).createdAt === 'number' &&
        isValidChatMessageAttachments((m as ChatMessage).attachments)
    )
  );
}

async function persistSession(payload: AiSaveSessionPayload): Promise<string> {
  const adapter = await getDbAdapter();
  const { companyId, userId, sessionId, title, messages, appendOnly = false } = payload;
  const safeTitle = typeof title === 'string' ? title.slice(0, 200) : null;

  let sid: string | null = sessionId || null;
  // Title is written on INSERT only: renameSession is the sole title writer
  // (autosaves always rewrite title from deriveTitle, so updating it here
  // would silently clobber every user rename on the next background save).
  if (sid && !appendOnly) {
    const upd = await adapter.query(
      `UPDATE ai_chat_sessions
          SET message_count = $3, updated_at = NOW()
        WHERE id = $1::uuid AND company_id = $2::uuid AND user_id = $4::uuid
        RETURNING id`,
      [sid, companyId, messages.length, userId]
    );
    if (!upd.success || !upd.rows || upd.rows.length === 0) sid = null;
  }

  // Phase-0 append fix: appended rows must CONTINUE the existing
  // sort_order sequence (MAX+1...). The old code restarted at 0, so
  // loads ordered by sort_order interleaved old and new messages.
  let sortOffset = 0;
  if (!sid) {
    const ins = await adapter.query(
      `INSERT INTO ai_chat_sessions (company_id, user_id, title, message_count)
       VALUES ($1::uuid, $2::uuid, $3, $4)
       RETURNING id`,
      [companyId, userId, safeTitle, messages.length]
    );
    if (!ins.success || !ins.rows || ins.rows.length === 0) throw new Error(ins.error || 'Failed to create session');
    sid = String((ins.rows[0] as { id: unknown }).id);
  } else if (appendOnly) {
    const maxRes = await adapter.query<{ max_sort: number | null }>(
      `SELECT MAX(sort_order) AS max_sort FROM ai_chat_messages
        WHERE session_id = $1::uuid AND company_id = $2::uuid`,
      [sid, companyId],
    );
    const maxSort = maxRes.success ? Number(maxRes.rows?.[0]?.max_sort ?? -1) : -1;
    sortOffset = Number.isFinite(maxSort) && maxSort >= 0 ? maxSort + 1 : 0;
    await adapter.query(
      `UPDATE ai_chat_sessions SET message_count = $3, updated_at = NOW()
        WHERE id = $1::uuid AND company_id = $2::uuid AND user_id = $4::uuid`,
      [sid, companyId, sortOffset + messages.length, userId],
    );
  } else {
    await adapter.query(
      'DELETE FROM ai_chat_messages WHERE session_id = $1::uuid AND company_id = $2::uuid',
      [sid, companyId]
    );
  }

  // Batched multi-row INSERT (9 params/row) — one round-trip per 100 messages
  // instead of one per message. Attachments persist as metadata + extracted
  // text only; binaries stay in the renderer's registry.
  const BATCH_SIZE = 100;
  for (let start = 0; start < messages.length; start += BATCH_SIZE) {
    const batch = messages.slice(start, start + BATCH_SIZE);
    const placeholders: string[] = [];
    const params: unknown[] = [];
    batch.forEach((m, i) => {
      const base = i * 9;
      placeholders.push(
        `($${base + 1}::uuid, $${base + 2}::uuid, $${base + 3}, $${base + 4}, $${base + 5}, $${base + 6}::jsonb, $${base + 7}::jsonb, $${base + 8}, $${base + 9}::timestamptz)`
      );
      params.push(
        companyId,
        sid,
        m.role,
        m.kind,
        m.content || null,
        m.toolCall ? JSON.stringify(truncateForPersist(m.toolCall)) : null,
        // attachments is NOT NULL DEFAULT '[]' — explicit NULL violates it
        // on fresh databases (older DBs predate the constraint, which is why
        // this only surfaced on new installs). Empty must serialize as '[]'.
        Array.isArray(m.attachments) && m.attachments.length > 0 ? JSON.stringify(m.attachments) : '[]',
        sortOffset + start + i,
        new Date(m.createdAt).toISOString()
      );
    });
    const res = await adapter.query(
      `INSERT INTO ai_chat_messages
         (company_id, session_id, role, kind, content, tool_call, attachments, sort_order, created_at)
       VALUES ${placeholders.join(', ')}`,
      params
    );
    if (!res.success) throw new Error(res.error || 'Failed to save chat messages');
  }

  return sid;
}

// ─── Public surface (mirrors window.electronAI) ─────────────────────────────

/**
 * Executor for the shared batchQueueCore: adapts the DbAdapter's
 * result-object query into the core's throwing-rows contract, so a failed
 * statement can never again pass silently (the old web copy ignored
 * several adapter failures and reported success).
 */
async function batchCoreExec(): Promise<BatchExec> {
  const adapter = await getDbAdapter();
  return {
    query: async (sql: string, params: unknown[]) => {
      const res = await adapter.query<Record<string, unknown>>(sql, params);
      if (!res.success) throw new Error(res.error || 'Database query failed');
      return res.rows ?? [];
    },
  };
}

export const browserAiBridge = {
  async getConfig(companyId: string): Promise<{ success: boolean; data?: AiPublicConfig; error?: string }> {
    try {
      const authErr = bridgeAuthError({ companyId }, ['ai.use', 'ai.settings']);
      if (authErr) return { success: false, error: authErr };
      if (isManaged()) {
        const ctx = getRuntimeContext();
        const token = getRelayToken();
        const usage = ctx?.usage;
        return {
          success: true,
          data: {
            provider: 'managed',
            baseUrl: managedAiBaseUrl(),
            model: managedSelectedModel(),
            enabled: ctx?.features?.ai !== false,
            hasApiKey: !!token,
            maskedKey: null,
            keySource: token ? 'managed' : null,
            keyStorage: 'session',
            browserDisabled: false,
            tokenBudget: null,
            promptCacheEnabled: true,
            hasFallbackKey: false,
            maskedFallbackKey: null,
            fallbackProvider: null,
            fallbackBaseUrl: null,
            fallbackModel: null,
            managed: true,
            allowedModels: managedAllowedModels(),
            usage: usage
              ? {
                  usedUsd: Number(usage.aiUsedUsd ?? 0),
                  allowanceUsd: Number(usage.aiAllowanceUsd ?? 0),
                  periodEnd: usage.periodEnd ?? null,
                }
              : null,
          },
        };
      }
      const settings = await readAiSettingsFast(companyId);
      const { key: apiKey, storage } = await readApiKey(companyId, settings);
      const fallbackCfg = await readFallbackConfig(companyId, settings);
      const fallbackKey = fallbackCfg.apiKey || null;
      return {
        success: true,
        data: {
          provider: settings[PROVIDER_SETTING] || 'gemini',
          baseUrl: settings[BASE_URL_SETTING] || DEFAULT_BASE_URL,
          model: resolveDefaultModel({
            model: settings[MODEL_SETTING],
            baseUrl: settings[BASE_URL_SETTING] || DEFAULT_BASE_URL,
            presetDefaults: PRESET_MODEL_BY_HOST,
            globalDefault: DEFAULT_MODEL,
          }),
          enabled: settings[ENABLED_SETTING] !== 'false',
          hasApiKey: !!apiKey,
          maskedKey: maskKey(apiKey),
          keySource: apiKey ? 'db' : null,
          keyStorage: apiKey ? storage : storage === 'foreign-envelope' ? 'foreign-envelope' : 'none',
          browserDisabled: isBrowserDisabled(settings),
          tokenBudget: readTokenBudget(settings),
          promptCacheEnabled: isPromptCacheEnabled(settings),
          hasFallbackKey: !!fallbackKey,
          maskedFallbackKey: maskKey(fallbackKey),
          fallbackProvider: fallbackCfg.provider || null,
          fallbackBaseUrl: fallbackCfg.baseUrl || null,
          fallbackModel: fallbackCfg.model || null,
        },
      };
    } catch (err) {
      return { success: false, error: (err as Error).message };
    }
  },

  async saveConfig(payload: AiSaveConfigPayload): Promise<{ success: boolean; error?: string }> {
    try {
      const { companyId } = payload;
      if (!companyId) return { success: false, error: 'companyId is required' };
      const authErr = bridgeAuthError({ companyId }, ['ai.settings', 'settings.edit']);
      if (authErr) return { success: false, error: authErr };
      if (isManaged()) {
        // Managed hosting: provider/key are platform-owned. Only the default
        // model is a device preference, and only from the plan's allow-list.
        const lockedKeys = [
          'provider', 'baseUrl', 'apiKey', 'enabled', 'browserDisabled',
          'fallbackProvider', 'fallbackBaseUrl', 'fallbackModel', 'fallbackApiKey',
          'revokeKey', 'revokeFallbackKey',
        ];
        const touchesLocked = lockedKeys.some((k) => (payload as unknown as Record<string, unknown>)[k] !== undefined);
        if (touchesLocked) return { success: false, error: 'managed-locked' };
        if (typeof payload.model === 'string' && payload.model.trim()) {
          const allowed = managedAllowedModels();
          if (allowed.length > 0 && !allowed.includes(payload.model.trim())) {
            return { success: false, error: 'النموذج غير متاح في خطتك الحالية' };
          }
          try { localStorage.setItem(MANAGED_MODEL_PREF_KEY, payload.model.trim()); } catch { /* ignore */ }
        }
        return { success: true };
      }
      // Model names are FREE text (2026-12-13): no client-side gate — the
      // provider's own test ping is the only validator. (The B1 regex /
      // never-existed enforcement was removed by product decision.)
      // Phase-26 validate-first (mirror of desktop): budget + key shape are
      // checked BEFORE any write — the old order persisted provider/baseUrl/
      // model and then errored, corrupting a previously-good config.
      if (payload.tokenBudget !== undefined && payload.tokenBudget !== null) {
        const n = Number(payload.tokenBudget);
        if (!Number.isFinite(n) || n < 0) {
          return { success: false, error: 'ميزانية الـ tokens يجب أن تكون رقماً موجباً أو صفراً (غير محدود)' };
        }
      }
      if (typeof payload.apiKey === 'string' && payload.apiKey !== '' && !payload.apiKey.trim()) {
        return { success: false, error: 'مفتاح API فارغ (مسافات فقط) — أدخل مفتاحاً صالحاً أو اترك الحقل فارغاً تماماً للإبقاء على الحالي' };
      }
      if (typeof payload.fallbackApiKey === 'string' && payload.fallbackApiKey !== '' && !payload.fallbackApiKey.trim()) {
        return { success: false, error: 'مفتاح API الاحتياطي فارغ (مسافات فقط) — أدخل مفتاحاً صالحاً أو اترك الحقل فارغاً تماماً للإبقاء على الحالي' };
      }
      if (payload.provider !== undefined) await upsertAiSetting(companyId, PROVIDER_SETTING, payload.provider);
      if (payload.baseUrl !== undefined) await upsertAiSetting(companyId, BASE_URL_SETTING, payload.baseUrl);
      if (payload.model !== undefined) await upsertAiSetting(companyId, MODEL_SETTING, payload.model);
      if (payload.enabled !== undefined) await upsertAiSetting(companyId, ENABLED_SETTING, String(payload.enabled));
      if (payload.browserDisabled !== undefined) {
        await upsertAiSetting(companyId, BROWSER_DISABLED_SETTING, String(payload.browserDisabled));
      }
      if (payload.tokenBudget !== undefined) {
        // 0/null = unlimited. Validated above (validate-first) — plain write.
        const n = payload.tokenBudget === null ? 0 : Math.floor(Number(payload.tokenBudget));
        await upsertAiSetting(companyId, BUDGET_SETTING, String(n));
      }
      if (payload.promptCacheEnabled !== undefined) {
        await upsertAiSetting(companyId, PROMPT_CACHE_SETTING, payload.promptCacheEnabled ? 'true' : 'false');
      }
      // Revocation deletes the row entirely (rotation = revoke here, then
      // paste the new provider-side key). Runs before apiKey handling so a
      // single payload can rotate atomically from the UI's perspective.
      if (payload.revokeKey) await deleteAiSetting(companyId, KEY_SETTING);
      // Phase-26 trim + clear parity with desktop: whitespace-only was
      // refused above; '' clears; a real key is trimmed before encryption
      // (encrypting surrounding spaces made the stored key unusable).
      if (typeof payload.apiKey === 'string' && payload.apiKey.trim()) {
        await upsertAiSetting(companyId, KEY_SETTING, await encryptApiKey(payload.apiKey.trim()));
      } else if (payload.apiKey === '') {
        await deleteAiSetting(companyId, KEY_SETTING);
      }
      // The settings table holds CIPHERTEXT only (P1-1) — legacy plaintext
      // rows are upgraded the first time the key is (re)saved.
      // Fallback route (B3) — same vault, same validation, independent row.
      if (payload.fallbackProvider !== undefined) {
        await upsertAiSetting(companyId, FALLBACK_PROVIDER_SETTING, String(payload.fallbackProvider));
      }
      if (payload.fallbackBaseUrl !== undefined) {
        await upsertAiSetting(companyId, FALLBACK_BASE_URL_SETTING, String(payload.fallbackBaseUrl));
      }
      if (payload.fallbackModel !== undefined) {
        await upsertAiSetting(companyId, FALLBACK_MODEL_SETTING, String(payload.fallbackModel));
      }
      if (payload.revokeFallbackKey) await deleteAiSetting(companyId, FALLBACK_KEY_SETTING);
      if (typeof payload.fallbackApiKey === 'string' && payload.fallbackApiKey.trim()) {
        await upsertAiSetting(companyId, FALLBACK_KEY_SETTING, await encryptApiKey(payload.fallbackApiKey.trim()));
      } else if (payload.fallbackApiKey === '') {
        await deleteAiSetting(companyId, FALLBACK_KEY_SETTING);
      }
      return { success: true };
    } catch (err) {
      return { success: false, error: (err as Error).message };
    }
  },

  // Phase-25 live model catalog (mirror of ai:list-models in main):
  // free GET, unmetered — same auth pair as testConnection.
  async listModels(payload: {
    companyId: string;
    baseUrl?: string;
    apiKey?: string;
  }): Promise<{ success: boolean; data?: string[]; error?: string }> {
    try {
      const authErr = bridgeAuthError({ companyId: payload.companyId }, ['ai.settings', 'settings.edit']);
      if (authErr) return { success: false, error: authErr };
      if (isManaged()) return managedListModels();
      const settings = await readAiSettingsFast(payload.companyId);
      if (isBrowserDisabled(settings)) return { success: false, error: BROWSER_DISABLED_ERROR };
      const stored = await readApiKey(payload.companyId, settings);
      const key = (typeof payload.apiKey === 'string' && payload.apiKey.trim()) ? payload.apiKey.trim() : stored.key;
      if (!key) return { success: false, error: 'لم يتم ضبط مفتاح API — افتح إعدادات الذكاء الاصطناعي' };
      const baseUrl = normalizeBaseUrl(payload.baseUrl || settings[BASE_URL_SETTING] || DEFAULT_BASE_URL);
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), TEST_TIMEOUT_MS);
      try {
        const res = await fetch(`${baseUrl}/models`, {
          headers: { Authorization: `Bearer ${key}` },
          signal: controller.signal,
        });
        if (!res.ok) return { success: false, error: `المزود رد ${res.status} على طلب قائمة النماذج` };
        const data = await res.json().catch(() => null);
        return { success: true, data: extractModelIds(data) };
      } finally {
        clearTimeout(timer);
      }
    } catch (err) {
      return { success: false, error: (err as Error).message };
    }
  },

  async testConnection(payload: {
    companyId: string;
    baseUrl?: string;
    model?: string;
    apiKey?: string;
  }): Promise<{ success: boolean; data?: { model: string }; error?: string }> {
    try {
      const authErr = bridgeAuthError({ companyId: payload.companyId }, ['ai.settings', 'settings.edit']);
      if (authErr) return { success: false, error: authErr };
      if (isManaged()) {
        // Managed hosting: "test" means the gateway answers and lists models
        // for this tenant's plan (no provider key exists in the browser).
        const listed = await managedListModels();
        if (!listed.success) return { success: false, error: listed.error };
        return { success: true, data: { model: managedSelectedModel() } };
      }
      const settings = await readAiSettingsFast(payload.companyId);
      if (isBrowserDisabled(settings)) return { success: false, error: BROWSER_DISABLED_ERROR };
      const baseUrl = payload.baseUrl || settings[BASE_URL_SETTING] || DEFAULT_BASE_URL;
      const model = resolveDefaultModel({
        model: (typeof payload.model === 'string' && payload.model.trim()) ? payload.model : settings[MODEL_SETTING],
        baseUrl,
        presetDefaults: PRESET_MODEL_BY_HOST,
        globalDefault: DEFAULT_MODEL,
      });
      // Free model choice: the ping below asks the real provider.
      const stored = await readApiKey(payload.companyId, settings);
      const apiKey = (typeof payload.apiKey === 'string' && payload.apiKey.trim()) ? payload.apiKey.trim() : stored.key;
      if (!apiKey) return { success: false, error: 'لم يتم ضبط مفتاح API — افتح إعدادات الذكاء الاصطناعي' };

      // Metered like every other paid ping (Phase-0: test-connection was
      // an unmetered free route): reserve at the gate, refund on failure.
      const meterUserId = useAuthStore.getState().user?.id;
      const stamp = acquireProviderCall(meterUserId, settings);
      if (stamp === false) return { success: false, error: rateLimitMessage() };
      const result = await callChatCompletion({
        baseUrl,
        apiKey,
        model,
        messages: [{ role: 'user', content: 'ping' }],
        // Phase-25: a test ping is ONE token of output (mirror of the
        // desktop path) — the old default billed up to 2048 tokens.
        maxTokens: 1,
        timeoutMs: TEST_TIMEOUT_MS,
      });
      if (!result.success) {
        refundProviderCall(meterUserId, stamp);
        return { success: false, error: result.error };
      }
      return { success: true, data: { model } } as { success: boolean; data: { model: string } };
    } catch (err) {
      return { success: false, error: (err as Error).message };
    }
  },

  async complete(payload: {
    companyId: string;
    messages: LlmMessage[];
    tools?: LlmTool[];
    temperature?: number;
    maxTokens?: number;
  }): Promise<{ success: boolean; data?: LlmCompletionData; error?: string }> {
    let acquiredStamp: number | null | false = null;
    let meterUserId: string | undefined;
    try {
      const authErr = bridgeAuthError({ companyId: payload.companyId }, ['ai.use']);
      if (authErr) return { success: false, error: authErr };
      if (!isValidMessages(payload.messages)) {
        return { success: false, error: INVALID_MESSAGES_ERROR };
      }
      // Phase-0 transport parity: the SAME payload gate aiHandler applies on
      // desktop (tools ≤128, temperature ∈[0,2], maxTokens ∈[1,10240]) or the
      // two transports ship different contracts.
      const payloadError = validateCallPayload(payload);
      if (payloadError) return { success: false, error: payloadError };
      const settings = await readAiSettingsFast(payload.companyId);
      if (isAiDisabled(settings)) return { success: false, error: AI_DISABLED_ERROR };
      if (isBrowserDisabled(settings)) return { success: false, error: BROWSER_DISABLED_ERROR };
      const { key: apiKey } = await readApiKey(payload.companyId, settings);
      if (!apiKey) return { success: false, error: 'لم يتم ضبط مفتاح API — افتح إعدادات الذكاء الاصطناعي' };
      // Per-user hourly provider-call budget (mirror of aiHandler.js):
      // RESERVED at the gate (closes the concurrent-burst race), refunded
      // on every failure return below so honest failures stay free.
      meterUserId = useAuthStore.getState().user?.id;
      acquiredStamp = acquireProviderCall(meterUserId, settings);
      if (acquiredStamp === false) return { success: false, error: rateLimitMessage() };
      const baseUrl = settings[BASE_URL_SETTING] || DEFAULT_BASE_URL;
      const model = resolveDefaultModel({
        model: settings[MODEL_SETTING],
        baseUrl,
        presetDefaults: PRESET_MODEL_BY_HOST,
        globalDefault: DEFAULT_MODEL,
      });

      const attempt = {
        baseUrl,
        model,
        messages: payload.messages,
        tools: payload.tools,
        temperature: payload.temperature,
        maxTokens: payload.maxTokens,
        promptCache: isPromptCacheEnabled(settings),
      };
      const startedAt = Date.now();
      const first = await callChatCompletion({ ...attempt, apiKey });
      if (first.success) {
        return first;
      }
      // Phase-49 same-host retry: ONE bounded retry on the SAME route
      // for transient failures (honoring Retry-After ≤5s, skipped when
      // the first attempt already burned >20s) before cross-host
      // failover. Status-first classification (shared core).
      if (!isTransientProviderFailure(first)) {
        refundProviderCall(meterUserId, acquiredStamp);
        return first;
      }
      const retryDelayMs = sameHostRetryDelayMs({
        elapsedMs: Date.now() - startedAt,
        retryAfterMs: first.retryAfterMs ?? null,
      });
      if (retryDelayMs !== null) {
        console.warn(`[ai] same-host retry after transient failure (delay ${retryDelayMs}ms)`);
        await new Promise((resolve) => setTimeout(resolve, retryDelayMs));
        const retried = await callChatCompletion({ ...attempt, apiKey });
        if (retried.success) return retried;
        if (!isTransientProviderFailure(retried)) {
          refundProviderCall(meterUserId, acquiredStamp);
          return retried;
        }
      }
      // B3 failover: ONE extra attempt on the fallback route when the
      // primary fails transiently (429/503/529/timeout). Auth/model/
      // validation failures fail fast — another provider won't fix them.
      let host = baseUrl;
      try {
        host = new URL(baseUrl).hostname;
      } catch { /* keep raw */ }
      const plan = buildFailoverPlan(
        { baseUrl, model, apiKey, label: host },
        await readFallbackConfig(payload.companyId, settings),
      );
      if (!plan) {
        refundProviderCall(meterUserId, acquiredStamp);
        return first;
      }
      console.warn(`[ai] failover: primary ${host} failed transiently — retrying once on ${plan.fallback.label}`);
      const second = await callChatCompletion({ ...attempt, ...plan.fallback });
      if (second.success && second.data) {
        return { success: true, data: { ...second.data, failoverFrom: host } };
      }
      refundProviderCall(meterUserId, acquiredStamp);
      return second.success ? second : first;
    } catch (err) {
      refundProviderCall(meterUserId, acquiredStamp);
      return { success: false, error: (err as Error).message };
    }
  },

  startStream(payload: {
    companyId: string;
    messages: LlmMessage[];
    tools?: LlmTool[];
    temperature?: number;
    maxTokens?: number;
    streamId?: string;
  }): void {
    void (async () => {
      let acquiredStamp: number | null | false = null;
      let meterUserId: string | undefined;
      try {
        const authErr = bridgeAuthError({ companyId: payload.companyId }, ['ai.use']);
        if (authErr) {
          emitDone({ success: false, error: authErr }, payload.streamId);
          return;
        }
        if (!isValidMessages(payload.messages)) {
          emitDone({ success: false, error: INVALID_MESSAGES_ERROR }, payload.streamId);
          return;
        }
        // Phase-0 transport parity: identical gate to aiHandler's startStream.
        const payloadError = validateCallPayload(payload);
        if (payloadError) {
          emitDone({ success: false, error: payloadError }, payload.streamId);
          return;
        }
        // A wedged local DB must never hang the chat silently (no chunks, no
        // done, spinner forever): bound the settings read, then let the
        // provider call's own timeout own the rest of the budget.
        const settings = await readAiSettingsFast(payload.companyId);
        if (isAiDisabled(settings)) {
          emitDone({ success: false, error: AI_DISABLED_ERROR }, payload.streamId);
          return;
        }
        if (isBrowserDisabled(settings)) {
          emitDone({ success: false, error: BROWSER_DISABLED_ERROR }, payload.streamId);
          return;
        }
        const { key: apiKey } = await readApiKey(payload.companyId, settings);
        if (!apiKey) {
          emitDone({ success: false, error: 'لم يتم ضبط مفتاح API — افتح إعدادات الذكاء الاصطناعي' }, payload.streamId);
          return;
        }
        // Per-user hourly provider-call budget (mirror of aiHandler's
        // ai:start-stream gate): streaming is the renderer's PRIMARY call
        // path, so it must be metered too. Reserved at the gate (Phase-0
        // race fix), refunded when the stream does not complete.
        meterUserId = useAuthStore.getState().user?.id;
        acquiredStamp = acquireProviderCall(meterUserId, settings);
        if (acquiredStamp === false) {
          emitDone({ success: false, error: rateLimitMessage() }, payload.streamId);
          return;
        }
        const baseUrl = settings[BASE_URL_SETTING] || DEFAULT_BASE_URL;
        const model = resolveDefaultModel({
        model: settings[MODEL_SETTING],
        baseUrl,
        presetDefaults: PRESET_MODEL_BY_HOST,
        globalDefault: DEFAULT_MODEL,
      });
        const streamed = await runStream({
          baseUrl,
          apiKey,
          model,
          messages: payload.messages,
          tools: payload.tools,
          temperature: payload.temperature,
          maxTokens: payload.maxTokens,
          promptCache: isPromptCacheEnabled(settings),
          streamId: payload.streamId,
          fallback: await readFallbackConfig(payload.companyId, settings),
        });
        // Only a stream that actually completed (success done-event) burns
        // budget — aborted/failed streams refund their reservation.
        if (!streamed) refundProviderCall(meterUserId, acquiredStamp);
      } catch (err) {
        refundProviderCall(meterUserId, acquiredStamp);
        emitDone({ success: false, error: (err as Error).message }, payload.streamId);
      }
    })();
  },

  onStreamChunk(callback: ChunkCallback): void {
    const prev = streamSubs.get(LEGACY_STREAM_KEY) || {};
    streamSubs.set(LEGACY_STREAM_KEY, { ...prev, onChunk: callback });
  },

  onStreamDone(callback: DoneCallback): void {
    const prev = streamSubs.get(LEGACY_STREAM_KEY) || {};
    streamSubs.set(LEGACY_STREAM_KEY, { ...prev, onDone: callback });
  },

  removeStreamListeners(): void {
    streamSubs.delete(LEGACY_STREAM_KEY);
    const controller = streamControllers.get(LEGACY_STREAM_KEY);
    if (controller) {
      try { controller.abort(); } catch { /* ignore */ }
      streamControllers.delete(LEGACY_STREAM_KEY);
    }
  },

  /**
   * Per-stream subscription: routes only this stream's chunks/done to the
   * handlers. Returns an unsubscribe that also aborts the stream's fetch.
   */
  subscribeStream(streamId: string, onChunk: ChunkCallback, onDone: DoneCallback): () => void {
    streamSubs.set(streamId, { onChunk, onDone });
    return () => {
      streamSubs.delete(streamId);
      const controller = streamControllers.get(streamId);
      if (controller) {
        try { controller.abort(); } catch { /* ignore */ }
        streamControllers.delete(streamId);
      }
    };
  },

  /** Abort a single live stream without touching the others. */
  stopStream(payload: { streamId: string }): void {
    const controller = streamControllers.get(payload.streamId);
    if (controller) {
      try { controller.abort(); } catch { /* ignore */ }
      streamControllers.delete(payload.streamId);
    }
    streamSubs.delete(payload.streamId);
  },

  async listSessions(payload: { companyId: string; userId: string }): Promise<{ success: boolean; data?: AiChatSessionSummary[]; error?: string }> {
    try {
      const authErr = bridgeAuthError(payload, ['ai.use']);
      if (authErr) return { success: false, error: authErr };
      const adapter = await getDbAdapter();
      const result = await adapter.query<{
        id: string;
        title: string | null;
        message_count: number;
        created_at: string;
        updated_at: string;
      }>(
        `SELECT id, title, message_count, created_at, updated_at
           FROM ai_chat_sessions
          WHERE company_id = $1::uuid AND user_id = $2::uuid
          ORDER BY updated_at DESC
          LIMIT 50`,
        [payload.companyId, payload.userId]
      );
      return {
        success: true,
        data: (result.rows || []).map((r) => ({
          id: r.id,
          title: r.title,
          messageCount: Number(r.message_count) || 0,
          createdAt: r.created_at,
          updatedAt: r.updated_at,
        })),
      };
    } catch (err) {
      return { success: false, error: (err as Error).message };
    }
  },

  async getSessionMessages(payload: { companyId: string; sessionId: string }): Promise<{ success: boolean; data?: ChatMessage[]; error?: string }> {
    try {
      const authErr = bridgeAuthError(payload, ['ai.use']);
      if (authErr) return { success: false, error: authErr };
      const userId = useAuthStore.getState().user?.id;
      if (!userId) return { success: false, error: 'No authenticated user' };
      const adapter = await getDbAdapter();
      const result = await adapter.query<{
        id: string;
        role: string;
        kind: string;
        content: string | null;
        tool_call: unknown;
        attachments: unknown;
        created_at: string;
      }>(
        `SELECT m.id, m.role, m.kind, m.content, m.tool_call, m.attachments, m.created_at
           FROM ai_chat_messages m
           JOIN ai_chat_sessions s ON s.id = m.session_id
          WHERE m.session_id = $1::uuid AND m.company_id = $2::uuid AND s.user_id = $3::uuid
          ORDER BY m.sort_order ASC`,
        [payload.sessionId, payload.companyId, userId]
      );
      return {
        success: true,
        data: (result.rows || []).map((r) => ({
          id: r.id,
          role: r.role as ChatMessage['role'],
          kind: r.kind as ChatMessage['kind'],
          content: r.content || '',
          toolCall: r.tool_call as ChatMessage['toolCall'],
          attachments: parseMessageAttachments(r.attachments),
          createdAt: new Date(r.created_at).getTime(),
        })),
      };
    } catch (err) {
      return { success: false, error: (err as Error).message };
    }
  },

  async saveSession(payload: AiSaveSessionPayload): Promise<{ success: boolean; data?: { sessionId: string }; error?: string }> {
    try {
      const authErr = bridgeAuthError(payload, ['ai.use']);
      if (authErr) return { success: false, error: authErr };
      if (!isValidChatMessages(payload.messages)) return { success: false, error: 'messages must be a valid chat array' };
      const sid = await persistSession(payload);
      return { success: true, data: { sessionId: sid } };
    } catch (err) {
      return { success: false, error: (err as Error).message };
    }
  },

  async renameSession(payload: { sessionId: string; title: string; companyId: string; userId: string }): Promise<{ success: boolean; error?: string }> {
    try {
      const authErr = bridgeAuthError(payload, ['ai.use']);
      if (authErr) return { success: false, error: authErr };
      if (!payload.companyId || !payload.userId) {
        return { success: false, error: 'companyId and userId are required' };
      }
      const adapter = await getDbAdapter();
      const result = await adapter.query(
        `UPDATE ai_chat_sessions
            SET title = $2, updated_at = NOW()
          WHERE id = $1::uuid AND company_id = $3::uuid AND user_id = $4::uuid
        RETURNING id`,
        [payload.sessionId, payload.title.trim().slice(0, 200), payload.companyId, payload.userId]
      );
      if (!result.success) return { success: false, error: result.error };
      if (!result.rows || result.rows.length === 0) return { success: false, error: 'Session not found' };
      return { success: true };
    } catch (err) {
      return { success: false, error: (err as Error).message };
    }
  },

  async deleteSession(payload: { companyId: string; userId: string; sessionId: string }): Promise<{ success: boolean; error?: string }> {
    try {
      const authErr = bridgeAuthError(payload, ['ai.use']);
      if (authErr) return { success: false, error: authErr };
      const adapter = await getDbAdapter();
      const result = await adapter.query(
        'DELETE FROM ai_chat_sessions WHERE id = $1::uuid AND company_id = $2::uuid AND user_id = $3::uuid',
        [payload.sessionId, payload.companyId, payload.userId]
      );
      return result.success ? { success: true } : { success: false, error: result.error };
    } catch (err) {
      return { success: false, error: (err as Error).message };
    }
  },

  /** PII retention — mirrors ai:purge-old-sessions (default 90 days, '0' = keep forever). */
  async purgeOldSessions(payload: { companyId: string; userId: string }): Promise<{ success: boolean; data?: { purged: number; purgedBatches?: number; retentionDays: number; keptForever?: boolean }; error?: string }> {
    try {
      const authErr = bridgeAuthError(payload, ['ai.use']);
      if (authErr) return { success: false, error: authErr };
      const adapter = await getDbAdapter();
      const settings = await readAiSettings(payload.companyId);
      const days = Number(settings['ai.retention_days']);
      // P1 fix (mirrors aiHandler): an explicit '0' opts out of deletion.
      if (Number.isFinite(days) && days === 0) {
        return { success: true, data: { purged: 0, retentionDays: 0, keptForever: true } };
      }
      const retention = Number.isFinite(days) && days > 0 ? days : 90;
      const result = await adapter.query(
        `DELETE FROM ai_chat_sessions
          WHERE company_id = $1::uuid AND user_id = $2::uuid
            AND updated_at < NOW() - ($3::int * INTERVAL '1 day')
         RETURNING id`,
        [payload.companyId, payload.userId, retention]
      );
      if (!result.success) return { success: false, error: result.error };
      const purged = result.rows ? result.rows.length : 0;
      // Batch items carry customer names/amounts/args and are NOT cascaded
      // from sessions (session_id is SET NULL) — sweep terminal batches too.
      const batchRes = await adapter.query(
        `DELETE FROM ai_job_batches
          WHERE company_id = $1::uuid AND user_id = $2::uuid
            AND status IN ('done', 'partial', 'cancelled')
            AND updated_at < NOW() - ($3::int * INTERVAL '1 day')
         RETURNING id`,
        [payload.companyId, payload.userId, retention]
      );
      if (!batchRes.success) return { success: false, error: batchRes.error };
      return {
        success: true,
        data: {
          purged,
          purgedBatches: batchRes.rows ? batchRes.rows.length : 0,
          retentionDays: retention,
        },
      };
    } catch (err) {
      return { success: false, error: (err as Error).message };
    }
  },

  // ─── Job queue — shared core (Phase-23) ─────────────────────────────────
  // Every ai_job_* statement lives in api/_lib/batchQueueCore.js — the
  // exact code the Electron transport runs against PostgreSQL. This bridge
  // supplies only the executor (DbAdapter → throwing query) and the auth
  // envelope. The previous ~660-line copy here had drifted from the
  // desktop copy in user-visible ways (no create cap, a LIKE-based ref
  // gate that wedged batches forever, non-atomic creates leaving orphan
  // headers, silently swallowed adapter failures) — see batchQueueCore.js.
  // No exec.transaction: the DbAdapter's transaction() is a statement-batch
  // API, not a callback session, so the core's compensation path applies
  // (creates delete their header on failure; appends retry on seq
  // conflict) — identical end states on both transports.

  async batchCreate(payload: {
    companyId: string; userId: string; title?: string | null; kind?: string;
    sessionId?: string | null; status?: 'pending' | 'draft';
    expectedCount?: number | null; requestHash?: string | null; postRequested?: boolean;
    items: JobBatchItemInput[];
  }): Promise<{ success: boolean; data?: { batchId: string; total: number; inserted: number }; error?: string }> {
    try {
      const authErr = bridgeAuthError(payload, ['ai.use']);
      if (authErr) return { success: false, error: authErr };
      const exec = await batchCoreExec();
      const data = await batchCore.createBatch(exec, {
        companyId: payload.companyId,
        userId: payload.userId,
        title: payload.title ?? null,
        kind: payload.kind,
        sessionId: payload.sessionId ?? null,
        status: payload.status,
        expectedCount: payload.expectedCount ?? null,
        requestHash: payload.requestHash ?? null,
        postRequested: payload.postRequested === true,
        items: payload.items,
      });
      return { success: true, data };
    } catch (err) {
      return { success: false, error: (err as Error).message };
    }
  },

  async batchAppend(payload: {
    companyId: string; userId: string; batchId: string; items: JobBatchItemInput[];
  }): Promise<{ success: boolean; data?: { appended: number; deduped: number; total: number; firstSeq: number }; error?: string }> {
    try {
      const authErr = bridgeAuthError(payload, ['ai.use']);
      if (authErr) return { success: false, error: authErr };
      const exec = await batchCoreExec();
      const data = await batchCore.appendBatchItems(exec, {
        companyId: payload.companyId, userId: payload.userId,
        batchId: payload.batchId, items: payload.items,
      });
      return { success: true, data };
    } catch (err) {
      return { success: false, error: (err as Error).message };
    }
  },

  async batchCommit(payload: {
    companyId: string; userId: string; batchId: string;
  }): Promise<{ success: boolean; data?: { batchId: string; total: number; expectedCount: number | null }; error?: string }> {
    try {
      const authErr = bridgeAuthError(payload, ['ai.use']);
      if (authErr) return { success: false, error: authErr };
      const exec = await batchCoreExec();
      const data = await batchCore.commitBatch(exec, {
        companyId: payload.companyId, userId: payload.userId, batchId: payload.batchId,
      });
      return { success: true, data };
    } catch (err) {
      return { success: false, error: (err as Error).message };
    }
  },

  async batchClaim(payload: { companyId: string; userId: string; batchId: string; limit?: number; workerId?: string }): Promise<{ success: boolean; data?: JobBatchItem[]; error?: string }> {
    try {
      const authErr = bridgeAuthError(payload, ['ai.use']);
      if (authErr) return { success: false, error: authErr };
      const exec = await batchCoreExec();
      const data = await batchCore.claimBatch(exec, {
        companyId: payload.companyId, userId: payload.userId,
        batchId: payload.batchId, limit: payload.limit, workerId: payload.workerId,
      });
      return { success: true, data: data as JobBatchItem[] };
    } catch (err) {
      return { success: false, error: (err as Error).message };
    }
  },

  async batchItemDone(payload: {
    companyId: string; userId: string; batchId: string; itemId: string; resultRef?: string | null; resultData?: Record<string, string | number | boolean> | null;
  }): Promise<{ success: boolean; data?: { finalStatus: string | null }; error?: string }> {
    try {
      const authErr = bridgeAuthError(payload, ['ai.use']);
      if (authErr) return { success: false, error: authErr };
      const exec = await batchCoreExec();
      const data = await batchCore.itemDone(exec, {
        companyId: payload.companyId, userId: payload.userId,
        batchId: payload.batchId, itemId: payload.itemId,
        resultRef: payload.resultRef ?? null, resultData: payload.resultData ?? null,
      });
      return { success: true, data };
    } catch (err) {
      return { success: false, error: (err as Error).message };
    }
  },

  async batchItemFail(payload: {
    companyId: string; userId: string; batchId: string; itemId: string;
    error?: string; errorCode?: string | null; retryable?: boolean;
  }): Promise<{ success: boolean; data?: { retried: boolean; attempts?: number; skipped?: number; finalStatus?: string | null }; error?: string }> {
    try {
      const authErr = bridgeAuthError(payload, ['ai.use']);
      if (authErr) return { success: false, error: authErr };
      const exec = await batchCoreExec();
      const data = await batchCore.itemFail(exec, {
        companyId: payload.companyId, userId: payload.userId,
        batchId: payload.batchId, itemId: payload.itemId,
        error: payload.error, errorCode: payload.errorCode ?? null, retryable: payload.retryable,
      });
      return { success: true, data };
    } catch (err) {
      return { success: false, error: (err as Error).message };
    }
  },

  async batchSetStatus(payload: {
    companyId: string; userId: string; batchId: string; status: 'paused' | 'running' | 'cancelled';
  }): Promise<{ success: boolean; data?: { status: string; skipped: number }; error?: string }> {
    try {
      const authErr = bridgeAuthError(payload, ['ai.use']);
      if (authErr) return { success: false, error: authErr };
      const exec = await batchCoreExec();
      const data = await batchCore.setBatchStatus(exec, {
        companyId: payload.companyId, userId: payload.userId,
        batchId: payload.batchId, status: payload.status,
      });
      return { success: true, data };
    } catch (err) {
      return { success: false, error: (err as Error).message };
    }
  },

  async batchClear(payload: {
    companyId: string; userId: string;
  }): Promise<{ success: boolean; data?: { cancelled: number; skipped: number; cleared: number }; error?: string }> {
    try {
      const authErr = bridgeAuthError(payload, ['ai.use']);
      if (authErr) return { success: false, error: authErr };
      const exec = await batchCoreExec();
      const data = await batchCore.clearQueue(exec, {
        companyId: payload.companyId, userId: payload.userId,
      });
      return { success: true, data };
    } catch (err) {
      return { success: false, error: (err as Error).message };
    }
  },

  async batchRetryFailed(payload: {
    companyId: string; userId: string; batchId: string;
  }): Promise<{ success: boolean; data?: { requeued: number; unskipped: number }; error?: string }> {
    try {
      const authErr = bridgeAuthError(payload, ['ai.use']);
      if (authErr) return { success: false, error: authErr };
      const exec = await batchCoreExec();
      const data = await batchCore.retryFailedBatch(exec, {
        companyId: payload.companyId, userId: payload.userId, batchId: payload.batchId,
      });
      return { success: true, data };
    } catch (err) {
      return { success: false, error: (err as Error).message };
    }
  },

  async batchRecover(payload: {
    companyId: string; userId: string; batchId: string;
  }): Promise<{ success: boolean; data?: { recoveredFailed: number; recoveredSkipped: number; finalStatus: string | null }; error?: string }> {
    try {
      const authErr = bridgeAuthError(payload, ['ai.use']);
      if (authErr) return { success: false, error: authErr };
      const exec = await batchCoreExec();
      const data = await batchCore.recoverBatch(exec, {
        companyId: payload.companyId, userId: payload.userId, batchId: payload.batchId,
      });
      return { success: true, data };
    } catch (err) {
      return { success: false, error: (err as Error).message };
    }
  },

  async batchRelease(payload: {
    companyId: string; userId: string; batchId: string; workerId: string; itemIds: string[];
  }): Promise<{ success: boolean; data?: { released: number }; error?: string }> {
    try {
      const authErr = bridgeAuthError(payload, ['ai.use']);
      if (authErr) return { success: false, error: authErr };
      const exec = await batchCoreExec();
      const data = await batchCore.releaseBatchItems(exec, {
        companyId: payload.companyId, userId: payload.userId,
        batchId: payload.batchId, workerId: payload.workerId, itemIds: payload.itemIds,
      });
      return { success: true, data };
    } catch (err) {
      return { success: false, error: (err as Error).message };
    }
  },

  async batchIndex(payload: {
    companyId: string; userId: string; batchId: string;
  }): Promise<{ success: boolean; data?: { seq: number; ref: string | null; idempotencyKey: string }[]; error?: string }> {
    try {
      const authErr = bridgeAuthError(payload, ['ai.use']);
      if (authErr) return { success: false, error: authErr };
      const exec = await batchCoreExec();
      const data = await batchCore.batchIndex(exec, {
        companyId: payload.companyId, userId: payload.userId, batchId: payload.batchId,
      });
      return { success: true, data };
    } catch (err) {
      return { success: false, error: (err as Error).message };
    }
  },

  async batchFindTwin(payload: {
    companyId: string; userId: string; requestHash?: string | null;
    idempotencyKey?: string | null; excludeBatchId: string;
  }): Promise<{ success: boolean; data?: { batchId: string; seq: number } | null; error?: string }> {
    try {
      const authErr = bridgeAuthError(payload, ['ai.use']);
      if (authErr) return { success: false, error: authErr };
      const exec = await batchCoreExec();
      const data = await batchCore.findDoneTwin(exec, {
        companyId: payload.companyId,
        requestHash: payload.requestHash ?? null,
        idempotencyKey: payload.idempotencyKey ?? null,
        excludeBatchId: payload.excludeBatchId,
      });
      return { success: true, data };
    } catch (err) {
      return { success: false, error: (err as Error).message };
    }
  },

  async batchGet(payload: {
    companyId: string; userId: string; batchId: string;
  }): Promise<{ success: boolean; data?: JobBatchDetail; error?: string }> {
    try {
      const authErr = bridgeAuthError(payload, ['ai.use']);
      if (authErr) return { success: false, error: authErr };
      const exec = await batchCoreExec();
      const data = await batchCore.getBatch(exec, {
        companyId: payload.companyId, userId: payload.userId, batchId: payload.batchId,
      });
      return { success: true, data: data as unknown as JobBatchDetail };
    } catch (err) {
      return { success: false, error: (err as Error).message };
    }
  },

  async batchList(payload: {
    companyId: string; userId: string; status?: string;
  }): Promise<{ success: boolean; data?: JobBatchSummary[]; error?: string }> {
    try {
      const authErr = bridgeAuthError(payload, ['ai.use']);
      if (authErr) return { success: false, error: authErr };
      const exec = await batchCoreExec();
      const data = await batchCore.listBatches(exec, {
        companyId: payload.companyId, userId: payload.userId, status: payload.status,
      });
      return { success: true, data: data as unknown as JobBatchSummary[] };
    } catch (err) {
      return { success: false, error: (err as Error).message };
    }
  },
};

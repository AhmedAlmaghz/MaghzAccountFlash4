import { getDbAdapter } from '@/core/database/adapters';
import { useAppStore } from '@/core/store';
import { useAuthStore } from '@/modules/auth/store';
import { decryptApiKey, encryptApiKey, isEncryptedEnvelope } from './keyVault';
import {
  buildFailoverPlan,
  isTransientProviderError,
  resolveProviderId,
  validateModelForProvider,
} from './providers';
import {
  REQUEST_TIMEOUT_MS,
  STREAM_TIMEOUT_MS,
  TEST_TIMEOUT_MS,
  providerCallCap as policyProviderCallCap,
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
import {
  BATCH_CLAIM_LIMIT,
  BATCH_CREATE_CHUNK,
  BATCH_MAX_ATTEMPTS,
} from './batchTypes';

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
/** Fallback provider (B3): tried ONCE when the primary fails transiently. */
const FALLBACK_PROVIDER_SETTING = 'ai.fallback_provider';
const FALLBACK_BASE_URL_SETTING = 'ai.fallback_base_url';
const FALLBACK_MODEL_SETTING = 'ai.fallback_model';
const FALLBACK_KEY_SETTING = 'ai.fallback_api_key';

function readTokenBudget(settings: Record<string, string>): number | null {
  const n = Number(settings[BUDGET_SETTING]);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : null;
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
// REQUEST_TIMEOUT_MS/STREAM_TIMEOUT_MS/TEST_TIMEOUT_MS now come from
// ./providerPolicy.js (Phase-2 shared core — single source for both
// transports; streaming stays below the 120s renderer watchdog).

// Same allow-list as aiHandler.js — prevents SSRF / key exfiltration.
const DEFAULT_PROVIDER_HOSTS = new Set([
  'api.openai.com',
  'openrouter.ai',
  'api.groq.com',
  'api.together.xyz',
  'generativelanguage.googleapis.com',
  'api.typesafe.ai',
  'localhost',
  '127.0.0.1',
  '::1',
]);

function normalizeBaseUrl(url: string): string {
  const normalized = (url || DEFAULT_BASE_URL).replace(/\/+$/, '');
  let parsed: URL;
  try {
    parsed = new URL(normalized);
  } catch {
    throw new Error('عنوان مزود الذكاء الاصطناعي غير صالح');
  }
  const host = parsed.hostname.toLowerCase();
  const localProvider = DEFAULT_PROVIDER_HOSTS.has(host) && ['localhost', '127.0.0.1', '::1'].includes(host);
  if (parsed.protocol !== 'https:' && !(localProvider && parsed.protocol === 'http:')) {
    throw new Error('يجب أن يستخدم مزود الذكاء الاصطناعي HTTPS');
  }
  if (!DEFAULT_PROVIDER_HOSTS.has(host)) {
    throw new Error('مزود الذكاء الاصطناعي غير مسموح به');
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

/** Settings read with a hard ceiling: a wedged local DB must surface an
 * honest error, never an eternal spinner with no chunks and no done. */
const SETTINGS_TIMEOUT_MS = 15_000;
async function readAiSettingsFast(companyId: string): Promise<Record<string, string>> {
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
const SYSTEM_MESSAGE_MAX = 48_000;
const CONVERSATION_MESSAGE_MAX = 20_000;
function isValidMessages(messages: unknown): messages is LlmMessage[] {
  return (
    Array.isArray(messages) &&
    messages.length > 0 &&
    messages.length <= 100 &&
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
  | { key: null; storage: 'none' }
  | { key: string; storage: 'encrypted-device' | 'plaintext-legacy' };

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
  const settings = preloaded ?? await readAiSettingsFast(companyId);
  const raw = settings[KEY_SETTING] || null;
  if (!raw) return { key: null, storage: 'none' };
  if (isEncryptedEnvelope(raw)) {
    const key = await decryptApiKey(raw);
    // Undecryptable (device key lost) → honest "no key", never a crash.
    return key ? { key, storage: 'encrypted-device' } : { key: null, storage: 'none' };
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
  timeoutMs?: number;
  /** Fallback route for B3 failover (raw partial config; plan decides). */
  fallback?: { provider?: string; baseUrl?: string; model?: string; apiKey?: string };
}

async function callChatCompletion(opts: CallOptions): Promise<{ success: boolean; data?: LlmCompletionData; error?: string }> {
  const body: Record<string, unknown> = {
    model: opts.model,
    messages: opts.messages,
    temperature: opts.temperature ?? 0.2,
    max_tokens: opts.maxTokens ?? 2048,
  };
  if (Array.isArray(opts.tools) && opts.tools.length > 0) {
    body.tools = opts.tools;
    body.tool_choice = 'auto';
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), opts.timeoutMs ?? REQUEST_TIMEOUT_MS);
  try {
    const res = await fetch(`${normalizeBaseUrl(opts.baseUrl)}/chat/completions`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${opts.apiKey}`,
      },
      body: JSON.stringify(body),
      signal: controller.signal,
    });

    const text = await res.text();
    let data: { error?: { message?: string }; message?: string; choices?: Array<{ message?: { content?: string | null; tool_calls?: unknown[] }; finish_reason?: string | null }>; usage?: unknown } | null = null;
    try { data = text ? JSON.parse(text) : null; } catch { /* non-JSON body */ }

    if (!res.ok) {
      if (res.status === 429) {
        return { success: false, error: 'انتهت حصة الذكاء الاصطناعي مؤقتاً (429) — انتظر دقيقة ثم قل "تابع". الدفعات الجارية محفوظة وتُستأنف من حيث توقفت.' };
      }
      if (res.status === 503 || res.status === 529) {
        return { success: false, error: `مزود الذكاء الاصطناعي مثقل حالياً (${res.status}) — انتظر قليلاً ثم أعد المحاولة. لا شيء نُفِّذ أو فُقد.` };
      }
      const msg = data?.error?.message || data?.message || text?.slice(0, 300) || `HTTP ${res.status}`;
      return { success: false, error: `LLM provider error (${res.status}): ${msg}` };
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
        return {
          id: (tc as { id?: string }).id || `call_${(crypto.randomUUID()).slice(9, 23).replace(/-/g, '')}`,
          name: fn.name || '',
          arguments: safeParseArgs(fn.arguments),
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

function safeParseArgs(raw: unknown): Record<string, unknown> {
  if (typeof raw !== 'string' || !raw.trim()) return {};
  try { return JSON.parse(raw) as Record<string, unknown>; } catch { return {}; }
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
  const makeBody = (model: string): Record<string, unknown> => {
    const body: Record<string, unknown> = {
      model,
      messages: opts.messages,
      temperature: opts.temperature ?? 0.2,
      max_tokens: opts.maxTokens ?? 2048,
      stream: true,
      stream_options: { include_usage: true },
    };
    if (Array.isArray(opts.tools) && opts.tools.length > 0) {
      body.tools = opts.tools;
      body.tool_choice = 'auto';
    }
    return body;
  };

  const controller = new AbortController();
  trackController(opts.streamId, controller);
  // Streaming has a longer budget than a plain completion (see STREAM_TIMEOUT_MS).
  const timer = setTimeout(() => controller.abort(), opts.timeoutMs ?? STREAM_TIMEOUT_MS);
  const openStream = async (baseUrl: string, apiKey: string, model: string): Promise<Response> =>
    fetch(`${normalizeBaseUrl(baseUrl)}/chat/completions`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${apiKey}`,
      },
      body: JSON.stringify(makeBody(model)),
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
      // Connect-phase throw (reset/timeout before any byte): safe to retry
      // once on the fallback, mirroring aiHandler.js. The old browser path
      // failed over only on HTTP !ok at open and lost these entirely.
      const plan = fallbackPlan();
      if (!plan) throw connectErr;
      console.warn(`[ai] failover: primary connection failed pre-stream — retrying once on ${plan.fallback.label}`);
      res = await openStream(plan.fallback.baseUrl, plan.fallback.apiKey, plan.fallback.model);
      opts = { ...opts, baseUrl: plan.fallback.baseUrl, model: plan.fallback.model, apiKey: plan.fallback.apiKey };
    }
    // B3 failover — pre-chunk only: nothing has been read yet at this
    // point, so re-opening the SAME request on the fallback is safe. Once
    // bytes flow there is no resume protocol — the turn stays primary.
    if (!res.ok) {
      const text = await res.text().catch(() => '');
      const probe = `LLM provider error (${res.status}): ${text?.slice(0, 300)}`;
      if (isTransientProviderError(probe) && opts.fallback) {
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
            const choice = chunk.choices?.[0];
            if (!choice) continue;

            const delta = choice.delta || {};
            const finishReason = choice.finish_reason;

            if (chunk.usage) finalUsage = chunk.usage;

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

function parseBatchResultData(raw: unknown): Record<string, string | number | boolean> | null {
  try {
    const val = typeof raw === 'string' ? JSON.parse(raw) : raw;
    if (!val || typeof val !== 'object' || Array.isArray(val)) return null;
    return val as Record<string, string | number | boolean>;
  } catch {
    return null;
  }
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

export const browserAiBridge = {
  async getConfig(companyId: string): Promise<{ success: boolean; data?: AiPublicConfig; error?: string }> {
    try {
      const authErr = bridgeAuthError({ companyId }, ['ai.use', 'ai.settings']);
      if (authErr) return { success: false, error: authErr };
      const settings = await readAiSettingsFast(companyId);
      const { key: apiKey, storage } = await readApiKey(companyId, settings);
      const fallbackCfg = await readFallbackConfig(companyId, settings);
      const fallbackKey = fallbackCfg.apiKey || null;
      return {
        success: true,
        data: {
          provider: settings[PROVIDER_SETTING] || 'gemini',
          baseUrl: settings[BASE_URL_SETTING] || DEFAULT_BASE_URL,
          model: settings[MODEL_SETTING] || DEFAULT_MODEL,
          enabled: settings[ENABLED_SETTING] !== 'false',
          hasApiKey: !!apiKey,
          maskedKey: maskKey(apiKey),
          keySource: apiKey ? 'db' : null,
          keyStorage: apiKey ? storage : 'none',
          browserDisabled: isBrowserDisabled(settings),
          tokenBudget: readTokenBudget(settings),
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
      // Fail fast on catalog-fake model names (B1): a typo'd model 404s at
      // first chat with a cryptic provider error — catch it here with a hint.
      if (payload.model !== undefined) {
        let providerId = payload.provider;
        if (!providerId) {
          if (payload.baseUrl) {
            providerId = resolveProviderId(payload.baseUrl);
          } else {
            const current = await readAiSettingsFast(companyId).catch(() => null);
            const storedBase = current?.[BASE_URL_SETTING];
            providerId = current?.[PROVIDER_SETTING] ?? (storedBase ? resolveProviderId(storedBase) : 'gemini');
          }
        }
        const check = validateModelForProvider(providerId, payload.model);
        if (!check.ok) return { success: false, error: `${check.errorAr} — ${check.hintAr}` };
      }
      if (payload.provider !== undefined) await upsertAiSetting(companyId, PROVIDER_SETTING, payload.provider);
      if (payload.baseUrl !== undefined) await upsertAiSetting(companyId, BASE_URL_SETTING, payload.baseUrl);
      if (payload.model !== undefined) await upsertAiSetting(companyId, MODEL_SETTING, payload.model);
      if (payload.enabled !== undefined) await upsertAiSetting(companyId, ENABLED_SETTING, String(payload.enabled));
      if (payload.browserDisabled !== undefined) {
        await upsertAiSetting(companyId, BROWSER_DISABLED_SETTING, String(payload.browserDisabled));
      }
      if (payload.tokenBudget !== undefined) {
        // 0/null = unlimited. Reject NaN/negatives loudly — a mistyped
        // budget must not silently become "unlimited" or lock the chat.
        if (payload.tokenBudget !== null) {
          const n = Number(payload.tokenBudget);
          if (!Number.isFinite(n) || n < 0) {
            return { success: false, error: 'ميزانية الـ tokens يجب أن تكون رقماً موجباً أو صفراً (غير محدود)' };
          }
          await upsertAiSetting(companyId, BUDGET_SETTING, String(Math.floor(n)));
        } else {
          await upsertAiSetting(companyId, BUDGET_SETTING, '0');
        }
      }
      // Revocation deletes the row entirely (rotation = revoke here, then
      // paste the new provider-side key). Runs before apiKey handling so a
      // single payload can rotate atomically from the UI's perspective.
      if (payload.revokeKey) await deleteAiSetting(companyId, KEY_SETTING);
      // The settings table holds CIPHERTEXT only (P1-1) — legacy plaintext
      // rows are upgraded the first time the key is (re)saved.
      if (payload.apiKey) await upsertAiSetting(companyId, KEY_SETTING, await encryptApiKey(payload.apiKey));
      // Fallback route (B3) — same vault, same validation, independent row.
      if (payload.fallbackProvider !== undefined) {
        await upsertAiSetting(companyId, FALLBACK_PROVIDER_SETTING, String(payload.fallbackProvider));
      }
      if (payload.fallbackBaseUrl !== undefined) {
        await upsertAiSetting(companyId, FALLBACK_BASE_URL_SETTING, String(payload.fallbackBaseUrl));
      }
      if (payload.fallbackModel !== undefined) {
        let providerId = payload.fallbackProvider;
        if (!providerId) {
          if (payload.fallbackBaseUrl) {
            providerId = resolveProviderId(payload.fallbackBaseUrl);
          } else {
            const current = await readAiSettingsFast(companyId).catch(() => null);
            const storedBase = current?.[FALLBACK_BASE_URL_SETTING];
            providerId = current?.[FALLBACK_PROVIDER_SETTING] ?? (storedBase ? resolveProviderId(storedBase) : 'custom');
          }
        }
        const check = validateModelForProvider(providerId, payload.fallbackModel);
        if (!check.ok) return { success: false, error: `${check.errorAr} — ${check.hintAr}` };
        await upsertAiSetting(companyId, FALLBACK_MODEL_SETTING, String(payload.fallbackModel));
      }
      if (payload.revokeFallbackKey) await deleteAiSetting(companyId, FALLBACK_KEY_SETTING);
      if (payload.fallbackApiKey) {
        await upsertAiSetting(companyId, FALLBACK_KEY_SETTING, await encryptApiKey(payload.fallbackApiKey));
      }
      return { success: true };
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
      const settings = await readAiSettingsFast(payload.companyId);
      if (isBrowserDisabled(settings)) return { success: false, error: BROWSER_DISABLED_ERROR };
      const baseUrl = payload.baseUrl || settings[BASE_URL_SETTING] || DEFAULT_BASE_URL;
      const model = payload.model || settings[MODEL_SETTING] || DEFAULT_MODEL;
      const providerId = payload.baseUrl ? resolveProviderId(payload.baseUrl) : settings[PROVIDER_SETTING];
      const check = validateModelForProvider(providerId, model);
      if (!check.ok) return { success: false, error: `${check.errorAr} — ${check.hintAr}` };
      const stored = payload.apiKey ? { key: payload.apiKey } : await readApiKey(payload.companyId, settings);
      const apiKey = stored.key;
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
        return { success: false, error: 'messages must be a non-empty array (max 100, 20K/48K chars)' };
      }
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
      const model = settings[MODEL_SETTING] || DEFAULT_MODEL;

      const attempt = {
        baseUrl,
        model,
        messages: payload.messages,
        tools: payload.tools,
        temperature: payload.temperature,
        maxTokens: payload.maxTokens,
      };
      const first = await callChatCompletion({ ...attempt, apiKey });
      if (first.success) {
        return first;
      }
      // B3 failover: ONE extra attempt on the fallback route when the
      // primary fails transiently (429/503/529/timeout). Auth/model/
      // validation failures fail fast — another provider won't fix them.
      if (!isTransientProviderError(first.error)) {
        refundProviderCall(meterUserId, acquiredStamp);
        return first;
      }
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
          emitDone({ success: false, error: 'messages must be a non-empty array (max 100, 20K/48K chars)' }, payload.streamId);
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
        const model = settings[MODEL_SETTING] || DEFAULT_MODEL;
        const streamed = await runStream({
          baseUrl,
          apiKey,
          model,
          messages: payload.messages,
          tools: payload.tools,
          temperature: payload.temperature,
          maxTokens: payload.maxTokens,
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

  // ─── Job queue (mirrors the ai:batch-* IPC channels) ────────────────────
  // Same SQL shapes as electron/aiHandler.js — single-user browser DB, so
  // sequential adapter.query calls replace the main-process transactions.

  async batchCreate(payload: {
    companyId: string; userId: string; title?: string | null; kind?: string;
    sessionId?: string | null; items: JobBatchItemInput[];
  }): Promise<{ success: boolean; data?: { batchId: string; total: number; inserted: number }; error?: string }> {
    try {
      const authErr = bridgeAuthError(payload, ['ai.use']);
      if (authErr) return { success: false, error: authErr };
      const { companyId, userId, items } = payload;
      if (!Array.isArray(items) || items.length === 0) return { success: false, error: 'items must be a non-empty array' };
      if (items.length > BATCH_CREATE_CHUNK) return { success: false, error: 'items exceeds 500 per call — enqueue in chunks' };
      const adapter = await getDbAdapter();
      const header = await adapter.query<{ id: string }>(
        `INSERT INTO ai_job_batches (company_id, user_id, session_id, kind, title, total_count, status)
         VALUES ($1::uuid, $2::uuid, $3::uuid, $4, $5, $6, 'pending')
         RETURNING id`,
        [
          companyId, userId,
          payload.sessionId || null,
          (payload.kind || 'mixed').slice(0, 40),
          (payload.title || null) as string | null,
          items.length,
        ]
      );
      if (!header.success || !header.rows || header.rows.length === 0) {
        return { success: false, error: header.error || 'Failed to create batch' };
      }
      const batchId = String(header.rows[0].id);
      const placeholders: string[] = [];
      const params: unknown[] = [batchId, companyId];
      items.forEach((it, i) => {
        const base = 2 + i * 7;
        placeholders.push(`($2::uuid, $1::uuid, $${base + 1}, $${base + 2}, $${base + 3}::jsonb, $${base + 4}, $${base + 5}, $${base + 6}, $${base + 7})`);
        params.push(i, it.tool_name.slice(0, 120), JSON.stringify(it.args), it.after_seq, it.idempotency_key.slice(0, 200), it.label ? it.label.slice(0, 200) : null, it.ref ? it.ref.slice(0, 100) : null);
      });
      const ins = await adapter.query<{ id: string }>(
        `INSERT INTO ai_job_items
           (company_id, batch_id, seq, tool_name, args, after_seq, idempotency_key, label, ref)
         VALUES ${placeholders.join(', ')}
         ON CONFLICT (batch_id, idempotency_key) DO NOTHING
         RETURNING id`,
        params
      );
      if (!ins.success) return { success: false, error: ins.error };
      const inserted = (ins.rows || []).length;
      // P2 fix (mirrors aiHandler): total_count must equal the DEDUPED
      // insert count, not items.length — intra-payload idempotency
      // collisions silently drop duplicates while the header kept the
      // pre-dedupe count (phantom "remaining" on done batches).
      await adapter.query(
        `UPDATE ai_job_batches SET total_count = $3, updated_at = NOW() WHERE id = $1::uuid AND company_id = $2::uuid`,
        [batchId, companyId, inserted]
      );
      return { success: true, data: { batchId, total: inserted, inserted } };
    } catch (err) {
      return { success: false, error: (err as Error).message };
    }
  },

  async batchClaim(payload: { companyId: string; userId: string; batchId: string; limit?: number; workerId?: string }): Promise<{ success: boolean; data?: JobBatchItem[]; error?: string }> {
    try {
      const authErr = bridgeAuthError(payload, ['ai.use']);
      if (authErr) return { success: false, error: authErr };
      const take = Math.max(1, Math.min(Number(payload.limit) || 10, BATCH_CLAIM_LIMIT));
      const workerId = typeof payload.workerId === 'string' && payload.workerId ? payload.workerId.slice(0, 64) : null;
      const adapter = await getDbAdapter();
      const res = await adapter.query<{
        id: string; seq: number; tool_name: string; args: unknown; after_seq: number | null; label: string | null; ref: string | null; attempts: number;
      }>(
        // Lease protocol (migration 0028): the `touched` CTE refreshes THIS
        // worker's own running leases every round (no extra channel), and
        // `updated` stamps new claims with (workerId, +30min). Recover only
        // fails EXPIRED leases — never a live worker's in-flight items.
        `WITH touched AS (
           UPDATE ai_job_items SET claim_expires_at = NOW() + INTERVAL '30 minutes', updated_at = NOW()
           WHERE batch_id = $1::uuid AND company_id = $2::uuid AND status = 'running'
             AND $5::varchar IS NOT NULL AND claimed_by = $5::varchar
         ),
         claimed AS (
           SELECT i.id FROM ai_job_items i
           WHERE i.batch_id = $1::uuid AND i.company_id = $2::uuid AND i.status = 'queued'
             AND i.attempts < 4
             AND (i.after_seq IS NULL OR i.after_seq IN (
               SELECT seq FROM ai_job_items WHERE batch_id = $1::uuid AND company_id = $2::uuid AND status = 'done'
             ))
             AND NOT EXISTS (
               SELECT 1 FROM ai_job_items d
               WHERE d.batch_id = $1::uuid AND d.company_id = $2::uuid
                 AND d.ref IS NOT NULL AND d.status <> 'done'
                 AND (
                   i.args::text LIKE '%@' || d.ref || '%'
                   OR i.args::text LIKE '%{{' || d.ref || '%'
                 )
             )
             AND EXISTS (
               SELECT 1 FROM ai_job_batches b
               WHERE b.id = $1::uuid AND b.company_id = $2::uuid
                 AND b.user_id = $4::uuid AND b.status IN ('pending', 'running')
             )
           ORDER BY i.seq LIMIT $3
           FOR UPDATE SKIP LOCKED
         ),
         updated AS (
           UPDATE ai_job_items u SET status = 'running', attempts = u.attempts + 1,
             claimed_by = $5::varchar,
             claim_expires_at = CASE WHEN $5::varchar IS NULL THEN NULL ELSE NOW() + INTERVAL '30 minutes' END,
             updated_at = NOW()
           FROM claimed WHERE u.id = claimed.id
           RETURNING u.id
         )
         SELECT i.id, i.seq, i.tool_name, i.args, i.after_seq, i.label, i.ref, i.attempts
           FROM ai_job_items i JOIN updated ON updated.id = i.id
          ORDER BY i.seq`,
        [payload.batchId, payload.companyId, take, payload.userId, workerId]
      );
      if (!res.success) return { success: false, error: res.error };
      await adapter.query(
        `UPDATE ai_job_batches SET status = 'running', updated_at = NOW()
         WHERE id = $1::uuid AND company_id = $2::uuid AND user_id = $3::uuid AND status = 'pending'`,
        [payload.batchId, payload.companyId, payload.userId]
      );
      return {
        success: true,
        // P1 parity fix (mirrors aiHandler): the rows ARE running after the
        // claim UPDATE — reporting 'queued' was a silent contract lie.
        data: (res.rows || []).map((r) => ({
          id: String(r.id),
          seq: Number(r.seq),
          toolName: String(r.tool_name),
          args: (typeof r.args === 'string' ? JSON.parse(r.args) : (r.args || {})) as Record<string, unknown>,
          afterSeq: r.after_seq === null ? null : Number(r.after_seq),
          label: r.label || null,
          ref: r.ref || null,
          resultData: null,
          status: 'running' as const,
          attempts: Number(r.attempts) || 0,
          lastError: null,
          errorCode: null,
          resultRef: null,
        })),
      };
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
      const adapter = await getDbAdapter();
      let resultJson: string | null = null;
      try {
        // P3 fix: truncate (ids first) instead of nulling oversized payloads
        // — NULL result_data orphaned dependents on resume (UNRESOLVED_REF
        // despite a succeeded parent).
        const { truncateScalarsForPersist } = await import('../engine/batchQueue');
        const shrunk = truncateScalarsForPersist(payload.resultData);
        const raw = JSON.stringify(shrunk);
        resultJson = raw && raw.length <= 2000 ? raw : null;
      } catch { resultJson = null; }
      const upd = await adapter.query<{ updated: string }>(
        `WITH upd AS (
           UPDATE ai_job_items SET status = 'done', result_ref = $4, result_data = $6::jsonb, updated_at = NOW()
           WHERE id = $1::uuid AND batch_id = $2::uuid AND company_id = $3::uuid AND status = 'running'
           RETURNING id
         )
         UPDATE ai_job_batches b SET done_count = done_count + (SELECT COUNT(*) FROM upd), updated_at = NOW()
         WHERE b.id = $2::uuid AND b.company_id = $3::uuid AND b.user_id = $5::uuid
         RETURNING (SELECT COUNT(*) FROM upd) AS updated`,
        [payload.itemId, payload.batchId, payload.companyId, payload.resultRef ? payload.resultRef.slice(0, 200) : null, payload.userId, resultJson]
      );
      if (!upd.success || !upd.rows || Number(upd.rows[0].updated) === 0) {
        return { success: false, error: 'Item not found or not running' };
      }
      const fin = await adapter.query<{ status: string }>(
        // P2 parity fix (mirrors aiHandler finalizeBatch): scope the terminal
        // flip by user_id — a same-company batchId guess could otherwise flip
        // another user's finished batch.
        `UPDATE ai_job_batches
            SET status = CASE WHEN (failed_count + skipped_count) > 0 THEN 'partial' ELSE 'done' END,
                updated_at = NOW()
          WHERE id = $1::uuid AND company_id = $2::uuid AND user_id = $3::uuid AND status = 'running'
            AND NOT EXISTS (
              SELECT 1 FROM ai_job_items
              WHERE batch_id = $1::uuid AND status IN ('queued', 'running')
            )
          RETURNING status`,
        [payload.batchId, payload.companyId, payload.userId]
      );
      return { success: true, data: { finalStatus: fin.rows && fin.rows[0] ? String(fin.rows[0].status) : null } };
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
      const adapter = await getDbAdapter();
      const cur = await adapter.query<{ seq: number; attempts: number }>(
        `SELECT i.seq, i.attempts FROM ai_job_items i
          JOIN ai_job_batches b ON b.id = i.batch_id
         WHERE i.id = $1::uuid AND i.batch_id = $2::uuid AND i.company_id = $3::uuid
           AND b.user_id = $4::uuid AND i.status = 'running'`,
        [payload.itemId, payload.batchId, payload.companyId, payload.userId]
      );
      if (!cur.success || !cur.rows || cur.rows.length === 0) {
        return { success: false, error: 'Item not found or not running' };
      }
      const attempts = Number(cur.rows[0].attempts) || 0;
      const safeError = (payload.error || 'خطأ غير معروف').slice(0, 2000);
      const safeCode = payload.errorCode ? payload.errorCode.slice(0, 40) : null;
      if (payload.retryable !== false && attempts < BATCH_MAX_ATTEMPTS) {
        await adapter.query(
          `UPDATE ai_job_items SET status = 'queued', last_error = $2, error_code = $3, updated_at = NOW()
           WHERE id = $1::uuid AND company_id = $4::uuid`,
          [payload.itemId, safeError, safeCode, payload.companyId]
        );
        return { success: true, data: { retried: true, attempts } };
      }
      // P2 fix: fail + doomed-skip + counters in ONE statement (was three
      // separate queries — a crash between the fail UPDATE and the skip left
      // queued orphans with a failed parent that nothing could ever clean:
      // unclaimable, invisible to recover, stuck running forever).
      const done = await adapter.query<{ failed_n: string; skipped_n: string }>(
        `WITH RECURSIVE failed AS (
           UPDATE ai_job_items SET status = 'failed', last_error = $2, error_code = $3, updated_at = NOW()
           WHERE id = $1::uuid AND company_id = $4::uuid AND status = 'running'
           RETURNING seq
         ),
         doomed(seq) AS (
           SELECT seq FROM ai_job_items WHERE batch_id = $5::uuid AND after_seq IN (SELECT seq FROM failed)
           UNION
           SELECT i.seq FROM ai_job_items i JOIN doomed d ON i.after_seq = d.seq
           WHERE i.batch_id = $5::uuid
         ),
         skipped AS (
           UPDATE ai_job_items SET status = 'skipped',
             last_error = 'تخطي: فشل عنصر يعتمد عليه', updated_at = NOW()
           WHERE batch_id = $5::uuid AND company_id = $4::uuid AND status = 'queued'
             AND seq IN (SELECT seq FROM doomed)
           RETURNING seq
         ),
         cnt AS (
           UPDATE ai_job_batches SET failed_count = failed_count + (SELECT COUNT(*) FROM failed),
             skipped_count = skipped_count + (SELECT COUNT(*) FROM skipped), updated_at = NOW()
           WHERE id = $5::uuid AND company_id = $4::uuid AND user_id = $6::uuid
         )
         SELECT (SELECT COUNT(*) FROM failed) AS failed_n, (SELECT COUNT(*) FROM skipped) AS skipped_n`,
        [payload.itemId, safeError, safeCode, payload.companyId, payload.batchId, payload.userId]
      );
      if (!done.success) return { success: false, error: done.error };
      const skippedCount = Number(done.rows?.[0]?.skipped_n || 0);
      if (Number(done.rows?.[0]?.failed_n || 0) === 0) {
        return { success: false, error: 'Item not found or not running' };
      }
      const fin = await adapter.query<{ status: string }>(
        // P2 parity fix (mirrors aiHandler finalizeBatch): scope the terminal
        // flip by user_id — same rationale as the itemDone twin above.
        `UPDATE ai_job_batches
            SET status = CASE WHEN (failed_count + skipped_count) > 0 THEN 'partial' ELSE 'done' END,
                updated_at = NOW()
          WHERE id = $1::uuid AND company_id = $2::uuid AND user_id = $3::uuid AND status = 'running'
            AND NOT EXISTS (
              SELECT 1 FROM ai_job_items
              WHERE batch_id = $1::uuid AND status IN ('queued', 'running')
            )
          RETURNING status`,
        [payload.batchId, payload.companyId, payload.userId]
      );
      return {
        success: true,
        data: { retried: false, skipped: skippedCount, finalStatus: fin.rows && fin.rows[0] ? String(fin.rows[0].status) : null },
      };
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
      const allowed: Record<string, string[]> = {
        paused: ['pending', 'running'],
        running: ['paused'],
        cancelled: ['pending', 'running', 'paused'],
      };
      if (!allowed[payload.status]) return { success: false, error: 'status must be paused, running or cancelled' };
      const adapter = await getDbAdapter();
      const upd = await adapter.query<{ status: string }>(
        `UPDATE ai_job_batches SET status = $3, updated_at = NOW()
         WHERE id = $1::uuid AND company_id = $2::uuid AND user_id = $4::uuid
           AND status = ANY ($5)
         RETURNING status`,
        [payload.batchId, payload.companyId, payload.status, payload.userId, allowed[payload.status]]
      );
      if (!upd.success || !upd.rows || upd.rows.length === 0) {
        return { success: false, error: upd.success ? 'Batch not found or transition not allowed' : upd.error };
      }
      let skipped = 0;
      if (payload.status === 'cancelled') {
        // P1 fix: park QUEUED items only. 'running' items belong to a live
        // worker's in-flight chunk — flipping them to skipped while the
        // write executes produced ledger-vs-record lies (executed but
        // recorded skipped). In-flight items finish honestly via itemDone;
        // with 10-item chunks at most ~9 complete after a cancel.
        const res = await adapter.query(
          `UPDATE ai_job_items SET status = 'skipped',
             last_error = 'تخطي: أُلغيت الدفعة', updated_at = NOW()
           WHERE batch_id = $1::uuid AND company_id = $2::uuid AND status = 'queued'
           RETURNING seq`,
          [payload.batchId, payload.companyId]
        );
        skipped = res.rows ? res.rows.length : 0;
        await adapter.query(
          `UPDATE ai_job_batches SET skipped_count = skipped_count + $2, updated_at = NOW()
           WHERE id = $1::uuid AND company_id = $3::uuid`,
          [payload.batchId, skipped, payload.companyId]
        );
      }
      return { success: true, data: { status: payload.status, skipped } };
    } catch (err) {
      return { success: false, error: (err as Error).message };
    }
  },

  /**
   * Zero the whole queue — mirrors the ai:batch-clear IPC channel: cancel
   * every live batch, park queued items as skipped, close stuck partials.
   * History rows (done/failed) are preserved; only actionability ends.
   */
  async batchClear(payload: {
    companyId: string; userId: string;
  }): Promise<{ success: boolean; data?: { cancelled: number; skipped: number; cleared: number }; error?: string }> {
    try {
      const authErr = bridgeAuthError(payload, ['ai.use']);
      if (authErr) return { success: false, error: authErr };
      const adapter = await getDbAdapter();
      const cleared = await adapter.query<{ cancelled: string; skipped: string }>(
        `WITH live AS (
           UPDATE ai_job_batches SET status = 'cancelled', updated_at = NOW()
           WHERE company_id = $1::uuid AND user_id = $2::uuid AND status IN ('pending', 'running', 'paused')
           RETURNING id
         ),
         parked AS (
           UPDATE ai_job_items SET status = 'skipped',
             last_error = 'تخطي: صُفّر الطابور العام', updated_at = NOW()
           WHERE batch_id IN (SELECT id FROM live) AND company_id = $1::uuid AND status = 'queued'
           RETURNING batch_id
         ),
         bump AS (
           UPDATE ai_job_batches b SET skipped_count = skipped_count + c.n, updated_at = NOW()
           FROM (SELECT batch_id, COUNT(*) AS n FROM parked GROUP BY batch_id) c
           WHERE b.id = c.batch_id
           RETURNING b.id
         )
         SELECT (SELECT COUNT(*) FROM live) AS cancelled, (SELECT COUNT(*) FROM parked) AS skipped`,
        [payload.companyId, payload.userId]
      );
      if (!cleared.success) return { success: false, error: cleared.error };
      const stuck = await adapter.query(
        `UPDATE ai_job_batches SET status = 'cancelled', updated_at = NOW()
         WHERE company_id = $1::uuid AND user_id = $2::uuid AND status = 'partial'
         RETURNING id`,
        [payload.companyId, payload.userId]
      );
      if (!stuck.success) return { success: false, error: stuck.error };
      return {
        success: true,
        data: {
          cancelled: Number(cleared.rows?.[0]?.cancelled || 0),
          skipped: Number(cleared.rows?.[0]?.skipped || 0),
          cleared: stuck.rows ? stuck.rows.length : 0,
        },
      };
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
      const adapter = await getDbAdapter();
      const res = await adapter.query<{ failed: string; skipped: string }>(
        `WITH RECURSIVE stale AS (
           UPDATE ai_job_items SET status = 'failed',
             last_error = 'توقف التنفيذ — انقطع الـ worker (تعطل الجلسة أو إغلاق التطبيق)',
             error_code = 'INTERRUPTED', updated_at = NOW()
           WHERE batch_id = $1::uuid AND company_id = $2::uuid AND status = 'running'
             -- Lease gate (migration 0028): only EXPIRED leases are dead.
             -- A live worker refreshes its lease every claim round, so its
             -- in-flight items are never failed by a second window's recover.
             -- NULL-lease rows (pre-migration) are treated as expired.
             AND (claim_expires_at IS NULL OR claim_expires_at < NOW())
           RETURNING seq
         ),
         doomed(seq) AS (
           SELECT seq FROM ai_job_items WHERE batch_id = $1::uuid AND after_seq IN (SELECT seq FROM stale)
           UNION
           SELECT i.seq FROM ai_job_items i JOIN doomed d ON i.after_seq = d.seq
           WHERE i.batch_id = $1::uuid
         ),
         skipped AS (
           UPDATE ai_job_items SET status = 'skipped',
             last_error = 'تخطي: توقف عنصر يعتمد عليه', updated_at = NOW()
           WHERE batch_id = $1::uuid AND company_id = $2::uuid AND status = 'queued'
             AND seq IN (SELECT seq FROM doomed)
           RETURNING seq
         )
         UPDATE ai_job_batches b
            SET failed_count = failed_count + (SELECT COUNT(*) FROM stale),
                skipped_count = skipped_count + (SELECT COUNT(*) FROM skipped),
                updated_at = NOW()
          WHERE b.id = $1::uuid AND b.company_id = $2::uuid AND b.user_id = $3::uuid
            AND b.status IN ('pending', 'running', 'paused')
         RETURNING (SELECT COUNT(*) FROM stale) AS failed,
                   (SELECT COUNT(*) FROM skipped) AS skipped`,
        [payload.batchId, payload.companyId, payload.userId]
      );
      if (!res.success) return { success: false, error: res.error };
      const row = (res.rows || [])[0];
      const fin = await adapter.query<{ status: string }>(
        // P2 parity fix (mirrors aiHandler finalizeBatch): scope by user_id.
        `UPDATE ai_job_batches
            SET status = CASE WHEN (failed_count + skipped_count) > 0 THEN 'partial' ELSE 'done' END,
                updated_at = NOW()
          WHERE id = $1::uuid AND company_id = $2::uuid AND user_id = $3::uuid AND status = 'running'
            AND NOT EXISTS (
              SELECT 1 FROM ai_job_items
              WHERE batch_id = $1::uuid AND status IN ('queued', 'running')
            )
          RETURNING status`,
        [payload.batchId, payload.companyId, payload.userId]
      );
      return {
        success: true,
        data: {
          recoveredFailed: row ? Number(row.failed) || 0 : 0,
          recoveredSkipped: row ? Number(row.skipped) || 0 : 0,
          finalStatus: fin.rows && fin.rows[0] ? String(fin.rows[0].status) : null,
        },
      };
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
      const adapter = await getDbAdapter();
      const requeued = await adapter.query(
        `UPDATE ai_job_items SET status = 'queued', attempts = 0,
           last_error = NULL, error_code = NULL, updated_at = NOW()
         WHERE batch_id = $1::uuid AND company_id = $2::uuid AND status = 'failed'
         RETURNING seq`,
        [payload.batchId, payload.companyId]
      );
      if (!requeued.success || !requeued.rows || requeued.rows.length === 0) {
        return { success: false, error: requeued.success ? 'No failed items to retry' : requeued.error };
      }
      // P2 fix (mirrors aiHandler): reverse the doomed cascade — un-skip
      // skipped items whose chain now resolves to done-or-queued.
      const unskipped = await adapter.query(
        `WITH RECURSIVE revived(seq) AS (
           SELECT seq FROM ai_job_items WHERE batch_id = $1::uuid AND company_id = $2::uuid AND status = 'skipped'
             AND (after_seq IS NULL OR after_seq IN (SELECT seq FROM ai_job_items WHERE batch_id = $1::uuid AND company_id = $2::uuid AND status IN ('done', 'queued')))
           UNION
           SELECT i.seq FROM ai_job_items i JOIN revived r ON i.after_seq = r.seq
           WHERE i.batch_id = $1::uuid AND i.company_id = $2::uuid AND i.status = 'skipped'
         )
         UPDATE ai_job_items SET status = 'queued', attempts = 0,
           last_error = NULL, error_code = NULL, updated_at = NOW()
         WHERE batch_id = $1::uuid AND company_id = $2::uuid AND status = 'skipped'
           AND seq IN (SELECT seq FROM revived)
         RETURNING seq`,
        [payload.batchId, payload.companyId]
      );
      const unskippedCount = unskipped.success && unskipped.rows ? unskipped.rows.length : 0;
      await adapter.query(
        `UPDATE ai_job_batches SET status = 'running',
           failed_count = failed_count - $2, skipped_count = skipped_count - $3, updated_at = NOW()
         WHERE id = $1::uuid AND company_id = $4::uuid AND user_id = $5::uuid
           AND status IN ('partial', 'paused')`,
        [payload.batchId, requeued.rows.length, unskippedCount, payload.companyId, payload.userId]
      );
      return { success: true, data: { requeued: requeued.rows.length, unskipped: unskippedCount } };
    } catch (err) {
      return { success: false, error: (err as Error).message };
    }
  },

  /**
   * P1 stop-wedge fix: release claimed-but-unstarted items back to `queued`
   * WITHOUT burning an attempt. Scoped to OUR workerId — a concurrent live
   * worker's leases are never touched. The worker calls this on cooperative
   * stop so the next resume claims immediately instead of wedging behind
   * live 30-minute leases.
   */
  async batchRelease(payload: {
    companyId: string; userId: string; batchId: string; workerId: string; itemIds: string[];
  }): Promise<{ success: boolean; data?: { released: number }; error?: string }> {
    try {
      const authErr = bridgeAuthError(payload, ['ai.use']);
      if (authErr) return { success: false, error: authErr };
      const ids = Array.isArray(payload.itemIds) ? payload.itemIds.filter((x) => typeof x === 'string' && x) : [];
      if (ids.length === 0) return { success: true, data: { released: 0 } };
      if (ids.length > BATCH_CLAIM_LIMIT) return { success: false, error: 'too many itemIds' };
      const adapter = await getDbAdapter();
      const params: unknown[] = [payload.batchId, payload.companyId, payload.userId, payload.workerId];
      const placeholders = ids.map((_, i) => `$${params.length + i + 1}::uuid`);
      const res = await adapter.query(
        `UPDATE ai_job_items SET status = 'queued', claimed_by = NULL,
           claim_expires_at = NULL, updated_at = NOW()
         WHERE batch_id = $1::uuid AND company_id = $2::uuid AND status = 'running'
           AND claimed_by = $4::varchar
           AND id IN (${placeholders.join(', ')})
           AND EXISTS (
             SELECT 1 FROM ai_job_batches b
             WHERE b.id = $1::uuid AND b.company_id = $2::uuid AND b.user_id = $3::uuid
           )
         RETURNING id`,
        [...params, ...ids]
      );
      if (!res.success) return { success: false, error: res.error };
      return { success: true, data: { released: (res.rows || []).length } };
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
      const adapter = await getDbAdapter();
      const header = await adapter.query<{
        id: string; kind: string; title: string | null; total_count: number;
        done_count: number; failed_count: number; skipped_count: number;
        status: string; created_at: string; updated_at: string;
      }>(
        `SELECT id, kind, title, total_count, done_count, failed_count, skipped_count,
                status, created_at, updated_at
           FROM ai_job_batches
          WHERE id = $1::uuid AND company_id = $2::uuid AND user_id = $3::uuid`,
        [payload.batchId, payload.companyId, payload.userId]
      );
      if (!header.success || !header.rows || header.rows.length === 0) {
        return { success: false, error: header.success ? 'Batch not found' : header.error };
      }
      const items = await adapter.query<{
        id: string; seq: number; tool_name: string; args: unknown; after_seq: number | null;
        label: string | null; ref: string | null; status: string; attempts: number; last_error: string | null;
        error_code: string | null; result_ref: string | null; result_data: unknown;
      }>(
        `SELECT id, seq, tool_name, args, after_seq, label, ref, status, attempts,
                last_error, error_code, result_ref, result_data
           FROM ai_job_items
          WHERE batch_id = $1::uuid AND company_id = $2::uuid
          ORDER BY seq ASC`,
        [payload.batchId, payload.companyId]
      );
      if (!items.success) return { success: false, error: items.error };
      const h = header.rows[0];
      return {
        success: true,
        data: {
          id: String(h.id),
          kind: String(h.kind),
          title: h.title,
          totalCount: Number(h.total_count) || 0,
          doneCount: Number(h.done_count) || 0,
          failedCount: Number(h.failed_count) || 0,
          skippedCount: Number(h.skipped_count) || 0,
          status: h.status as JobBatchDetail['status'],
          createdAt: String(h.created_at),
          updatedAt: String(h.updated_at),
          items: (items.rows || []).map((r) => ({
            id: String(r.id),
            seq: Number(r.seq),
            toolName: String(r.tool_name),
            args: (typeof r.args === 'string' ? JSON.parse(r.args) : (r.args || {})) as Record<string, unknown>,
            afterSeq: r.after_seq === null ? null : Number(r.after_seq),
            label: r.label || null,
            ref: r.ref || null,
            status: r.status as JobBatchItem['status'],
            attempts: Number(r.attempts) || 0,
            lastError: r.last_error,
            errorCode: r.error_code,
            resultRef: r.result_ref,
            resultData: parseBatchResultData(r.result_data),
          })),
        },
      };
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
      const adapter = await getDbAdapter();
      const params: unknown[] = [payload.companyId, payload.userId];
      let where = 'WHERE company_id = $1::uuid AND user_id = $2::uuid';
      if (payload.status) {
        params.push(payload.status.slice(0, 20));
        where += ' AND status = $3';
      }
      const res = await adapter.query<{
        id: string; kind: string; title: string | null; total_count: number;
        done_count: number; failed_count: number; skipped_count: number;
        status: string; created_at: string; updated_at: string;
      }>(
        `SELECT id, kind, title, total_count, done_count, failed_count, skipped_count,
                status, created_at, updated_at
           FROM ai_job_batches ${where}
          ORDER BY updated_at DESC
          LIMIT 20`,
        params
      );
      if (!res.success) return { success: false, error: res.error };
      return {
        success: true,
        data: (res.rows || []).map((h) => ({
          id: String(h.id),
          kind: String(h.kind),
          title: h.title,
          totalCount: Number(h.total_count) || 0,
          doneCount: Number(h.done_count) || 0,
          failedCount: Number(h.failed_count) || 0,
          skippedCount: Number(h.skipped_count) || 0,
          status: h.status as JobBatchSummary['status'],
          createdAt: String(h.created_at),
          updatedAt: String(h.updated_at),
        })),
      };
    } catch (err) {
      return { success: false, error: (err as Error).message };
    }
  },
};

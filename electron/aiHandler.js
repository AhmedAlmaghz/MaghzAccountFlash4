import { ipcMain, safeStorage } from 'electron';
import { getPool, authenticateIpcSession } from './dbHandler.js';
// Phase-2 shared policy core: timeouts, transient classification, cap math.
// Single source imported by BOTH transports (was hand-mirrored copies).
import {
  REQUEST_TIMEOUT_MS,
  STREAM_TIMEOUT_MS,
  TEST_TIMEOUT_MS,
  providerCallCap as policyProviderCallCap,
  isTransientProviderError as isTransientProviderErrorMain,
  buildFailoverPlan as buildFailoverPlanMain,
  buildChatCompletionBody as buildChatCompletionBodyMain,
  resolveDefaultModel as resolveDefaultModelMain,
  extractModelIds as extractModelIdsMain,
  transientStatusMessage as transientStatusMessageMain,
  validateCallPayload as validateCallPayloadMain,
  isTransientProviderFailure as isTransientProviderFailureMain,
  parseRetryAfterMs as parseRetryAfterMsMain,
  sameHostRetryDelayMs as sameHostRetryDelayMsMain,
} from '../api/_lib/providerPolicy.js';
// Phase-23 shared job-queue core: THE single implementation of every
// ai_job_* statement — the web bridge (browserBridge.ts) executes this
// exact code against PGlite. See api/_lib/batchQueueCore.js header.
import * as batchCore from '../api/_lib/batchQueueCore.js';

// Phase-1: one pooled HTTP dispatcher for every provider/JEV fetch in the
// main process. Node's default global agent keeps sockets only ~4s, so the
// sequential tool-loop turns (search → write → resume) paid a fresh DNS/TCP/
// TLS handshake on most cycles. Undici is a direct production dependency;
// the dynamic import is deliberate belt-and-braces — if a packaged build
// somehow lacks it, the default dispatcher still serves every request.
let providerDispatcherInstalled = false;
function installProviderDispatcher() {
  if (providerDispatcherInstalled) return;
  providerDispatcherInstalled = true;
  import('undici')
    .then(({ Agent, setGlobalDispatcher }) => {
      setGlobalDispatcher(new Agent({
        connections: 16,
        keepAliveTimeout: 60_000,
        keepAliveMaxTimeout: 600_000,
      }));
    })
    .catch(() => { providerDispatcherInstalled = false; });
}

/**
 * AI Harness — LLM proxy (Electron main process).
 *
 * Security model:
 * - The provider API key NEVER reaches the renderer. It is either supplied via
 *   the AI_API_KEY env var (dev/ops) or stored in the per-company `settings`
 *   table encrypted with Electron safeStorage (OS keychain).
 * - Renderer only sees a masked key (sk-...****) and a `hasApiKey` flag.
 * - All channels return `{ success, ... } | { success: false, error }` and
 *   never throw across IPC (same convention as dbHandler.js).
 *
 * Provider support: any OpenAI-compatible Chat Completions endpoint
 * (OpenAI, OpenRouter, Groq, Together, Ollama `/v1`, LM Studio ...).
 */

const AI_CATEGORY = 'ai';
const KEY_SETTING = 'ai.api_key';
const PROVIDER_SETTING = 'ai.provider';
const BASE_URL_SETTING = 'ai.base_url';
const MODEL_SETTING = 'ai.model';
const ENABLED_SETTING = 'ai.enabled';
// Fallback route (B3): tried ONCE when the primary fails transiently.
const FALLBACK_PROVIDER_SETTING = 'ai.fallback_provider';
const FALLBACK_BASE_URL_SETTING = 'ai.fallback_base_url';
const FALLBACK_MODEL_SETTING = 'ai.fallback_model';
const FALLBACK_KEY_SETTING = 'ai.fallback_api_key';
/** Phase-1 prompt-cache switch: only the literal 'false' disables. */
const PROMPT_CACHE_SETTING = 'ai.prompt_cache_enabled';

const DEFAULT_BASE_URL = 'https://generativelanguage.googleapis.com/v1beta/openai/';
// Default model (kept in sync with src/modules/ai/api/browserBridge.ts and
// the gemini preset in providers.ts — enforced by providerDefaults.test.ts).
const DEFAULT_MODEL = 'gemini-3.5-flash-lite';
// Phase-25: host → catalog default model (mirror of providers.ts presets;
// providerDefaults.test.ts pins the Gemini row). An empty stored model on
// a non-Gemini host resolves HERE instead of the global Gemini default.
const PRESET_MODEL_BY_HOST = {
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
// REQUEST_TIMEOUT_MS / STREAM_TIMEOUT_MS / TEST_TIMEOUT_MS: imported from
// the shared policy core above (streaming stays below the 120s watchdog).

const ENC_PREFIX = 'enc:v1:';

// Provider endpoints are FREE choice (product directive 2026-12-13): any
// host the user configured is reachable — the former host allow-list (and
// its env knob) was removed after it blocked legitimate providers. The API
// key goes only to the endpoint the user set, like every other AI client.
// The remaining transport rule lives in normalizeBaseUrl: https everywhere,
// except plain http to loopback/private/LAN hosts (local model servers).
function isLocalHttpHost(hostname) {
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

// In-memory cache of decrypted API keys, isolated per company.
// Entries carry a timestamp and expire after 15 minutes: a key rotated
// outside save-config previously served until process restart.
const cachedApiKeys = new Map(); // companyId -> { key, at }
const API_KEY_CACHE_TTL_MS = 15 * 60_000;

// ─── Settings persistence (via shared pg pool) ──────────────────────────────

async function readAiSettings(companyId) {
  const pool = getPool();
  if (!pool || !companyId) return {};
  const result = await pool.query(
    'SELECT key, value FROM settings WHERE company_id = $1 AND category = $2',
    [companyId, AI_CATEGORY]
  );
  const map = {};
  for (const row of result.rows) map[row.key] = row.value;
  return map;
}

function isPromptCacheEnabled(settings) {
  return !settings || settings[PROMPT_CACHE_SETTING] !== 'false';
}

async function upsertAiSetting(companyId, key, value) {
  const pool = getPool();
  if (!pool) throw new Error('Database not available');
  await pool.query(
    `INSERT INTO settings (company_id, key, value, category)
     VALUES ($1, $2, $3, $4)
     ON CONFLICT (company_id, key) DO UPDATE SET value = $3, updated_at = NOW()`,
    [companyId, key, value, AI_CATEGORY]
  );
}

// ─── Provider call budget ────────────────────────────────────────────────────
// Per-user hourly cap on provider calls. Without it a stuck renderer (or a
// tool loop that slips past MAX_ITERATIONS in a buggy future) can issue
// unlimited paid calls. Default 120/hour; override via the ai.rate_limit_hour
// setting ('0' disables the limiter). Sliding window of timestamps.
const AI_RATE_LIMIT_HOUR = 120;
const userCallLog = new Map(); // userId → number[] (epoch ms)

function pruneRateLog(userId) {
  const now = Date.now();
  const hourAgo = now - 3600_000;
  const log = (userCallLog.get(userId) || []).filter((t) => t > hourAgo);
  userCallLog.set(userId, log);
  if (userCallLog.size > 500) {
    // drop the oldest entries entirely (long-gone sessions)
    const oldestKey = userCallLog.keys().next().value;
    userCallLog.delete(oldestKey);
  }
  return { log, now };
}
function providerCallCap(settings) {
  // Phase-2: cap math delegated to the shared policy core (providerPolicy.js).
  return policyProviderCallCap(settings['ai.rate_limit_hour'], AI_RATE_LIMIT_HOUR);
}
function isRateLimited(userId, settings) {
  const cap = providerCallCap(settings);
  if (cap <= 0) return false; // explicitly disabled
  const { log } = pruneRateLog(userId);
  return log.length >= cap;
}
// Recorded ONLY on successful provider completions — failures, timeouts
// and validation rejections must not burn the hourly budget.
function recordProviderCall(userId) {
  const { log, now } = pruneRateLog(userId);
  log.push(now);
  userCallLog.set(userId, log);
}
// Reserve-at-gate acquisition (mirror of browserBridge): closes the
// concurrent-burst race of check-then-record-on-success. Callers refund
// on failure returns. Returns false=limited, null=disabled, number=stamp.
function acquireProviderCall(userId, settings) {
  if (!userId) return null;
  const cap = providerCallCap(settings);
  if (cap <= 0) return null;
  const { log, now } = pruneRateLog(userId);
  if (log.length >= cap) return false;
  log.push(now);
  userCallLog.set(userId, log);
  return now;
}
function refundProviderCall(userId, stamp) {
  if (!userId || typeof stamp !== 'number') return;
  const log = userCallLog.get(userId);
  if (!log) return;
  const idx = log.lastIndexOf(stamp);
  if (idx >= 0) log.splice(idx, 1);
  userCallLog.set(userId, log);
}

function rateLimitMessage() {
  return 'انتهت حصة الذكاء الاصطناعي لهذا المستخدم خلال الساعة (120 طلباً) — انتظر قليلاً ثم أعد المحاولة. يمكن للمسؤول رفع الحد من إعدادات ai.rate_limit_hour.';
}

// ─── API key management ─────────────────────────────────────────────────────

function encryptApiKey(plain) {
  if (safeStorage.isEncryptionAvailable()) {
    return ENC_PREFIX + safeStorage.encryptString(plain).toString('base64');
  }
  throw new Error('تشفير نظام التشغيل غير متاح لحفظ مفتاح الذكاء الاصطناعي');
}

/**
 * Phase-25 envelope sniffing: both transports share the `enc:v1:` prefix
 * but write INCOMPATIBLE bodies (browser: `iv:ct` base64url with a colon;
 * desktop: safeStorage base64 without one). A colon-bearing envelope read
 * here is a FOREIGN (browser-vault) key — report it honestly instead of
 * claiming 'encrypted-device' while hasApiKey is false.
 */
function isForeignEnvelope(stored) {
  return typeof stored === 'string' && stored.startsWith(ENC_PREFIX) && stored.slice(ENC_PREFIX.length).includes(':');
}

function decryptApiKey(stored) {
  if (!stored) return null;
  try {
    if (stored.startsWith(ENC_PREFIX)) {
      if (isForeignEnvelope(stored)) return null; // browser-vault key — unreadable here
      const payload = stored.slice(ENC_PREFIX.length);
      return safeStorage.decryptString(Buffer.from(payload, 'base64'));
    }
    // Legacy plaintext fallback: old installs stored the key unencrypted.
    // Accept it as-is so the chat does not break after upgrade; the next
    // save will re-encrypt it. The value is still tenant-scoped.
    if (typeof stored === 'string' && stored.trim().length >= 10) return stored.trim();
    return null;
  } catch {
    return null;
  }
}

async function resolveApiKey(companyId) {
  // Priority 1: encrypted per-company value (isolated quota/cost per tenant).
  // Priority 2: in-memory cache (avoids repeated keychain prompts).
  const cachedEntry = cachedApiKeys.get(companyId);
  if (cachedEntry && Date.now() - cachedEntry.at < API_KEY_CACHE_TTL_MS) return cachedEntry.key;
  if (cachedEntry) cachedApiKeys.delete(companyId); // stale — refetch below
  const settings = await readAiSettings(companyId);
  const decrypted = decryptApiKey(settings[KEY_SETTING]);
  if (decrypted) {
    cachedApiKeys.set(companyId, { key: decrypted, at: Date.now() });
    return decrypted;
  }
  // Priority 3: AI_API_KEY env var — a shared fallback across ALL companies.
  // Per-company keys must win over it, otherwise one env key silently
  // routes every tenant's traffic (and bills) to a single account.
  if (process.env.AI_API_KEY) return process.env.AI_API_KEY;
  return null;
}

// ─── Failover (B3) ──────────────────────────────────────────────────────
// Phase-2: transient classification is IMPORTED from the shared policy core
// (src/modules/ai/api/providerPolicy.js, aliased above) — one implementation
// for both transports, no hand-mirroring. Transient means
// 429/503/529/timeout/overload ONLY; auth/model/validation fail fast.

/**
 * Resolve the stored fallback trip, or null when unconfigured/identical.
 * Same-envelope rule as the bridge: missing piece OR same host+model as
 * the primary ⇒ no failover (the engine's retry owns that case).
 */
async function resolveFallbackTrip(companyId, settings, primary) {
  const baseUrl = String(settings[FALLBACK_BASE_URL_SETTING] || '').replace(/\/+$/, '');
  const model = String(settings[FALLBACK_MODEL_SETTING] || '').trim();
  const rawKey = settings[FALLBACK_KEY_SETTING] || '';
  const apiKey = rawKey ? decryptApiKey(rawKey) || '' : '';
  if (!baseUrl || !model || !apiKey) return null;
  // Phase-23 parity fix: return the SHARED plan shape {primary, fallback}
  // from providerPolicy.buildFailoverPlan — this function used to return a
  // FLAT trip while both callers dereference plan.fallback.*, so EVERY
  // desktop failover threw TypeError ("reading 'label'") and the fallback
  // never ran. The same-endpoint rule lives in the shared builder now.
  return buildFailoverPlanMain(primary, { baseUrl, model, apiKey });
}

function mainHostOf(baseUrl) {
  try {
    return new URL(baseUrl).hostname;
  } catch {
    return String(baseUrl || '');
  }
}

function maskKey(key) {
  if (!key) return null;
  if (key.length <= 8) return '****';
  return `${key.slice(0, 4)}...${key.slice(-4)}`;
}

// ─── Provider HTTP calls ────────────────────────────────────────────────────

function normalizeBaseUrl(url) {
  const normalized = (url || DEFAULT_BASE_URL).replace(/\/+$/, '');
  let parsed;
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

const JEV_DEFAULT_BASE_URL = 'https://api.typesafe.ai';
const JEV_DEFAULT_MODEL = 'jev-latest';
const JEV_MAX_QUESTIONS = 40;

/**
 * TypeSafe JEV System One call from the MAIN process (Node fetch — no
 * renderer CORS involved). The renderer cannot reach api.typesafe.ai
 * directly ("Failed to fetch" in the desktop shell), so JEV traffic rides
 * this proxy exactly like Gemini rides ai:complete.
 */
async function callSystemOne({ baseUrl, apiKey, model, state, questions, timeoutMs }) {
  if (!state || typeof questions !== 'object' || questions === null) {
    return { success: false, error: 'state and questions are required' };
  }
  const qids = Object.keys(questions);
  if (qids.length === 0 || qids.length > JEV_MAX_QUESTIONS) {
    return { success: false, error: `questions must list 1-${JEV_MAX_QUESTIONS} items` };
  }
  if (model !== undefined && (typeof model !== 'string' || model.length === 0 || model.length > 80)) {
    return { success: false, error: 'invalid model' };
  }
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs ?? REQUEST_TIMEOUT_MS);
  try {
    const res = await fetch(`${normalizeBaseUrl(baseUrl || JEV_DEFAULT_BASE_URL)}/v1/systemone`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${apiKey}`,
      },
      body: JSON.stringify({ state, questions, model: model || JEV_DEFAULT_MODEL }),
      signal: controller.signal,
    });
    const text = await res.text();
    let data = null;
    try { data = text ? JSON.parse(text) : null; } catch { /* non-JSON body */ }
    if (!res.ok) {
      if (res.status === 429) {
        return { success: false, error: 'انتهت حصة JEV مؤقتاً (429) — انتظر قليلاً ثم أعد المحاولة' };
      }
      const msg = data?.error?.message || data?.message || text?.slice(0, 300) || `HTTP ${res.status}`;
      return { success: false, error: `JEV provider error (${res.status}): ${msg}` };
    }
    if (!data || typeof data !== 'object' || !data.answers) {
      return { success: false, error: 'JEV returned an empty response' };
    }
    return { success: true, data };
  } catch (err) {
    if (err?.name === 'AbortError') {
      return { success: false, error: 'انتهت مهلة الاتصال بـ JEV (timeout)' };
    }
    return { success: false, error: `تعذر الاتصال بـ JEV: ${err.message}` };
  } finally {
    clearTimeout(timer);
  }
}

async function callChatCompletion({ baseUrl, apiKey, model, messages, tools, temperature, maxTokens, promptCache, timeoutMs }) {
  // Phase-25: shared body builder (reasoning models get
  // max_completion_tokens and no temperature — the legacy shape 400s).
  const body = buildChatCompletionBodyMain({ model, baseUrl, promptCache, messages, tools, temperature, maxTokens });

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs ?? REQUEST_TIMEOUT_MS);
  try {
    const res = await fetch(`${normalizeBaseUrl(baseUrl)}/chat/completions`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${apiKey}`,
      },
      body: JSON.stringify(body),
      signal: controller.signal,
    });

    const text = await res.text();
    let data = null;
    try { data = text ? JSON.parse(text) : null; } catch { /* non-JSON body */ }

    if (!res.ok) {
      // Quota/overload errors get an honest Arabic message (never a raw JSON
      // dump): the batch worker keeps its state, so "تابع" later resumes.
      // Phase-27: classification by STATUS via the shared core (500/502/524
      // included), not by message-text luck.
      const transientMsg = transientStatusMessageMain(res.status);
      // Phase-49: status + Retry-After ride along for the same-host retry.
      const retryAfterMs = parseRetryAfterMsMain(res.headers?.get?.('retry-after') ?? null);
      if (transientMsg) return { success: false, error: transientMsg, status: res.status, retryAfterMs };
      const msg = data?.error?.message || data?.message || text?.slice(0, 300) || `HTTP ${res.status}`;
      return { success: false, error: `LLM provider error (${res.status}): ${msg}`, status: res.status, retryAfterMs };
    }

    const choice = data?.choices?.[0];
    if (!choice) return { success: false, error: 'LLM provider returned an empty response' };

    const message = choice.message || {};
    const toolCalls = Array.isArray(message.tool_calls)
      ? message.tool_calls.map((tc) => {
          // Preserve ONLY extra function props (e.g. Gemini thought_signature).
          // name/arguments live at top level so the chat engine can read them directly.
          const extras = {};
          if (tc?.function && typeof tc.function === 'object') {
            for (const key of Object.keys(tc.function)) {
              if (key !== 'name' && key !== 'arguments') extras[key] = tc.function[key];
            }
          }
          const parsedArgs = safeParseArgs(tc?.function?.arguments);
          return {
            id: tc.id,
            name: tc?.function?.name,
            arguments: parsedArgs.arguments,
            // Phase-23: truncated argument JSON (output ceiling) must be
            // flagged, never silently downgraded to {} (see types.ts).
            ...(parsedArgs.argsTruncated ? { argsTruncated: true } : {}),
            function: extras,
          };
        })
      : [];
    // Gemini sometimes returns thought_signature at the message level (not per
    // tool call). When that happens, propagate it to every tool call's function
    // extras so the chat engine can attach it to the assistant message history.
    if (message.thought_signature && toolCalls.length > 0) {
      const ts = message.thought_signature;
      for (const tc of toolCalls) {
        tc.function = tc.function || {};
        tc.function.thought_signature = ts;
      }
    }

    return {
      success: true,
      data: {
        content: typeof message.content === 'string' ? message.content : '',
        toolCalls,
        finishReason: choice.finish_reason || null,
        usage: data.usage || null,
      },
    };
  } catch (err) {
    if (err?.name === 'AbortError') {
      return { success: false, error: 'انتهت مهلة الاتصال بمزود الذكاء الاصطناعي (timeout)' };
    }
    return { success: false, error: `تعذر الاتصال بمزود الذكاء الاصطناعي: ${err.message}` };
  } finally {
    clearTimeout(timer);
  }
}

function safeParseArgs(raw) {
  if (typeof raw !== 'string' || !raw.trim()) return { arguments: {} };
  try {
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return { arguments: {}, argsTruncated: true };
    }
    return { arguments: parsed };
  } catch {
    return { arguments: {}, argsTruncated: true };
  }
}

// ─── Streaming Provider HTTP calls ───────────────────────────────────────────

async function* callChatCompletionStream({
  baseUrl,
  apiKey,
  model,
  messages,
  tools,
  temperature,
  maxTokens,
  promptCache,
  timeoutMs,
}) {
  const body = buildChatCompletionBodyMain({
    model, baseUrl, promptCache, messages, tools, temperature, maxTokens, stream: true,
  });

  const controller = new AbortController();
  // Streaming gets its own (longer) budget — see STREAM_TIMEOUT_MS.
  const timer = setTimeout(() => controller.abort(), timeoutMs ?? STREAM_TIMEOUT_MS);
  try {
    const res = await fetch(`${normalizeBaseUrl(baseUrl)}/chat/completions`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${apiKey}`,
      },
      body: JSON.stringify(body),
      signal: controller.signal,
    });

    if (!res.ok || !res.body) {
      // Phase-27: status-classified transient message (shared core) so the
      // streaming path's failover/retry decisions read the same truth as
      // complete() instead of regexing raw provider prose.
      const transientMsg = transientStatusMessageMain(res.status);
      // Phase-50: status + Retry-After ride the thrown error so the
      // handler's pre-chunk same-host retry can apply the shared policy.
      const retryAfterMs = parseRetryAfterMsMain(res.headers?.get?.('retry-after') ?? null);
      if (transientMsg) {
        const err = new Error(transientMsg);
        err.status = res.status;
        err.retryAfterMs = retryAfterMs;
        throw err;
      }
      const text = await res.text().catch(() => '');
      const msg = text?.slice(0, 300) || `HTTP ${res.status}`;
      const err = new Error(`LLM provider error (${res.status}): ${msg}`);
      err.status = res.status;
      err.retryAfterMs = retryAfterMs;
      throw err;
    }

    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    let finalUsage = null;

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
            const chunk = JSON.parse(payload);
            // Phase-25: usage rides its OWN final chunk (choices: []) with
            // stream_options.include_usage — capture it BEFORE bailing on
            // the missing choice, or the session budget sees zero forever.
            if (chunk.usage) finalUsage = chunk.usage;
            const choice = chunk.choices?.[0];
            if (!choice) {
              // Phase-26: a usage-only chunk with NO later finish_reason chunk
              // would lose finalUsage forever — emit it now (the renderer
              // reads usage independently of finishReason). Guarded by
              // finalUsage presence so plain empty choices stay silent.
              if (finalUsage) yield { type: 'finish', usage: finalUsage };
              continue;
            }

            const delta = choice.delta || {};
            const finishReason = choice.finish_reason;

            if (delta.content) {
              yield { type: 'content', content: delta.content };
            }
            if (delta.tool_calls) {
              for (const tc of delta.tool_calls) {
                yield { type: 'tool_call_delta', toolCall: tc };
              }
            }
            // Gemini sometimes returns thought_signature on the message level (not
            // on the function object). Forward it as a special "extras" chunk
            // so the renderer can attach it to the corresponding tool call.
            // Also check choice.thought_signature because Gemini's OpenAI-compatible
            // endpoint can put it there instead of delta or chunk level.
            const ts = delta.thought_signature || chunk.thought_signature || choice?.thought_signature;
            if (ts) {
              yield {
                type: 'tool_call_extra',
                thoughtSignature: ts,
              };
            }
            if (finishReason) {
              yield { type: 'finish', finishReason, usage: finalUsage };
            }
          } catch {
            // ignore parse errors for malformed chunks
          }
        }
      }
    } finally {
      reader.releaseLock();
    }
  } catch (err) {
    if (err?.name === 'AbortError') {
      throw new Error('انتهت مهلة الاتصال بمزود الذكاء الاصطناعي (timeout)');
    }
    throw err;
  } finally {
    clearTimeout(timer);
  }
}

// ─── Provider HTTP calls (non-streaming, kept for test-connection) ───────────

function isValidMessages(messages) {
  // P0-1 fix: the composed system prompt (rules + always-on skills + tool
  // inventory) measures ~22-29K chars. The flat 20K per-message cap rejected
  // EVERY Electron AI request with the misleading "messages must be a
  // non-empty array" error while the browser path (no such validation)
  // worked. The system message is engine-composed (never user input), so it
  // gets its own generous ceiling; conversation messages keep 20K.
  // 2026-12-26: ceilings raised to the practical maximum (2000 messages,
  // 512K chars per message role). These guards are sanity/DoS bounds only —
  // real budgeting already happens in the engine (context-window pruning +
  // 12K tool-result compaction), and the old 100/20K/48K caps kept rejecting
  // legitimate long sessions ("messages must be a non-empty array (max 100,
  // 20K/48K chars)") long before any provider limit was approached. Modern
  // providers accept 128K+ token contexts (~512K+ chars); a payload that
  // truly exceeds the MODEL's window now fails at the provider with its own
  // clear error instead of our misleading pre-emptive rejection.
  const SYSTEM_MESSAGE_MAX = 512_000;
  const CONVERSATION_MESSAGE_MAX = 512_000;
  const MAX_MESSAGES = 2000;
  return (
    Array.isArray(messages) &&
    messages.length > 0 && messages.length <= MAX_MESSAGES &&
    messages.every((m) => m && typeof m.role === 'string' &&
      (typeof m.content !== 'string' ||
        m.content.length <= (m.role === 'system' ? SYSTEM_MESSAGE_MAX : CONVERSATION_MESSAGE_MAX)))
  );
}

// ─── Chat persistence (ai_chat_sessions + ai_chat_messages) ─────────────────

function isValidChatMessageAttachments(attachments) {
  return (
    attachments === undefined ||
    attachments === null ||
    (Array.isArray(attachments) &&
      attachments.every(
        (a) =>
          a &&
          typeof a.id === 'string' &&
          typeof a.name === 'string' &&
          typeof a.sha256 === 'string' &&
          ['image', 'pdf', 'spreadsheet', 'audio', 'other'].includes(a.kind)
      ))
  );
}

function isValidChatMessages(messages) {
  return (
    Array.isArray(messages) &&
    messages.length > 0 &&
    messages.every(
      (m) =>
        m &&
        typeof m.id === 'string' &&
        (m.role === 'user' || m.role === 'assistant') &&
        (m.kind === 'text' || m.kind === 'tool' || m.kind === 'error') &&
        typeof m.createdAt === 'number' && Number.isFinite(m.createdAt) &&
        isValidChatMessageAttachments(m.attachments)
    )
  );
}

// Messages are written in multi-row batches instead of one round-trip per
// message. 9 params/row × 100 rows = 900 params — far under PG's 65535 limit
// while keeping each statement payload small enough for fast planning.
const MESSAGE_BATCH_SIZE = 100;

function buildMessageBatchInsert(batchCount) {
  const cols = '(company_id, session_id, role, kind, content, tool_call, attachments, sort_order, created_at)';
  const placeholders = [];
  for (let i = 0; i < batchCount; i++) {
    const base = i * 9;
    placeholders.push(
      `($${base + 1}::uuid, $${base + 2}::uuid, $${base + 3}, $${base + 4}, $${base + 5}, $${base + 6}::jsonb, $${base + 7}::jsonb, $${base + 8}, $${base + 9}::timestamptz)`
    );
  }
  return `INSERT INTO ai_chat_messages ${cols} VALUES ${placeholders.join(', ')}`;
}

function messageRowParams(companyId, sid, m, sortOrder) {
  return [
    companyId,
    sid,
    m.role,
    m.kind,
    m.content || null,
    m.toolCall ? JSON.stringify(truncateToolCallForPersist(m.toolCall)) : null,
    // attachments is NOT NULL DEFAULT '[]' — explicit NULL violates it on
    // fresh databases. Empty must serialize as '[]' (mirrors browserBridge).
    Array.isArray(m.attachments) && m.attachments.length > 0 ? JSON.stringify(m.attachments) : '[]',
    sortOrder,
    new Date(m.createdAt).toISOString(),
  ];
}

// Cap for tool-call summaries written to storage — mirrors truncateForPersist
// in browserBridge.ts (both transports must agree). Rendered report tables
// can reach 100KB+ per card; rewriting all of them on every autosave
// saturates slow transports. Keep in sync on any change.
const PERSIST_SUMMARY_MAX_CHARS = 4000;
const PERSIST_TRUNC_MARKER = '\n…(تم اقتصاص الملخص عند الحفظ)';
function truncateToolCallForPersist(toolCall) {
  if (!toolCall || typeof toolCall.resultSummary !== 'string') return toolCall;
  if (toolCall.resultSummary.length <= PERSIST_SUMMARY_MAX_CHARS) return toolCall;
  return { ...toolCall, resultSummary: toolCall.resultSummary.slice(0, PERSIST_SUMMARY_MAX_CHARS) + PERSIST_TRUNC_MARKER };
}

/** Replace-all save: upsert session header, then rewrite its messages atomically.
 * Title is written on INSERT only — renameSession is the sole title writer.
 * Autosaves always rewrite title from deriveTitle, so writing it on UPDATE
 * would silently clobber every user rename on the next background save. */
async function persistSession({ companyId, userId, sessionId, title, messages, appendOnly = false }) {
  const pool = getPool();
  if (!pool) throw new Error('Database not available');

  const client = await pool.connect();
  try {
    await client.query('BEGIN');

    let sid = sessionId || null;
    // Phase-0: appendOnly is now HONORED (it was destructured away and
    // every save rewrote the whole transcript). Appended rows continue
    // the persisted sort_order sequence (MAX+1...), mirroring the bridge.
    let sortOffset = 0;
    if (sid && appendOnly) {
      const maxRes = await client.query(
        `SELECT MAX(sort_order) AS max_sort FROM ai_chat_messages
          WHERE session_id = $1::uuid AND company_id = $2::uuid`,
        [sid, companyId]
      );
      const maxSort = Number(maxRes.rows[0]?.max_sort ?? -1);
      sortOffset = Number.isFinite(maxSort) && maxSort >= 0 ? maxSort + 1 : 0;
    }
    if (sid) {
      const upd = await client.query(
        `UPDATE ai_chat_sessions
            SET message_count = $3, updated_at = NOW()
          WHERE id = $1::uuid AND company_id = $2::uuid AND user_id = $4::uuid
        RETURNING id`,
        [sid, companyId, appendOnly ? sortOffset + messages.length : messages.length, userId]
      );
      if (upd.rows.length === 0) sid = null; // stale/foreign session — create new
    }

    if (!sid) {
      const ins = await client.query(
        `INSERT INTO ai_chat_sessions (company_id, user_id, title, message_count)
         VALUES ($1::uuid, $2::uuid, $3, $4)
        RETURNING id`,
        [companyId, userId, title, messages.length]
      );
      sid = ins.rows[0].id;
      sortOffset = 0;
    } else if (!appendOnly) {
      await client.query(
        'DELETE FROM ai_chat_messages WHERE session_id = $1::uuid AND company_id = $2::uuid',
        [sid, companyId]
      );
    }

    for (let start = 0; start < messages.length; start += MESSAGE_BATCH_SIZE) {
      const batch = messages.slice(start, start + MESSAGE_BATCH_SIZE);
      const sql = buildMessageBatchInsert(batch.length);
      const flatParams = [];
      batch.forEach((m, i) => flatParams.push(...messageRowParams(companyId, sid, m, sortOffset + start + i)));
      await client.query(sql, flatParams);
    }

    await client.query('COMMIT');
    return sid;
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

// Attachments persist as metadata + extracted text (binaries never reach the
// DB). Parse defensively — legacy rows and foreign payloads must not break
// session loads.
function parseResultData(raw) {
  try {
    const val = typeof raw === 'string' ? JSON.parse(raw) : raw;
    if (!val || typeof val !== 'object' || Array.isArray(val)) return null;
    return val;
  } catch {
    return undefined;
  }
}
function parseItemArgs(raw) {
  try {
    const val = typeof raw === 'string' ? JSON.parse(raw) : raw;
    if (!val || typeof val !== 'object' || Array.isArray(val)) return {};
    return val;
  } catch {
    return {};
  }
}
function parseMessageAttachments(raw) {
  try {
    const val = typeof raw === 'string' ? JSON.parse(raw) : raw;
    if (!Array.isArray(val) || val.length === 0) return undefined;
    if (!isValidChatMessageAttachments(val)) return undefined;
    return val;
  } catch {
    return undefined;
  }
}

// ─── IPC registration ───────────────────────────────────────────────────────

// Every AI channel requires an authenticated session. Identity (companyId /
// userId) is ALWAYS derived from the session — never trusted from the payload —
// so one user can never read or tamper with another user's chats or keys.

export function registerAiHandlers() {
  installProviderDispatcher();
  // Get current AI configuration for the caller's company (key masked).
  // P3 fix: was `settings.view` while the route guard requires `ai.settings`
  // and chat callers only have `ai.use`. Allow either AI permission so both
  // the settings page and the chat widget can read the (masked) config,
  // but not an unrelated settings.view holder without AI access.
  ipcMain.handle('ai:get-config', async (event, { sessionToken } = {}) => {
    try {
      let auth = authenticateIpcSession(event, sessionToken, { permission: 'ai.use' });
      if (!auth.ok) {
        const alt = authenticateIpcSession(event, sessionToken, { permission: 'ai.settings' });
        if (!alt.ok) return { success: false, error: auth.error };
        auth = alt;
      }
      const companyId = auth.session.user.companyId;
      const settings = await readAiSettings(companyId);
      const envKey = process.env.AI_API_KEY || null;
      const storedRaw = settings[KEY_SETTING] || '';
      const storedKey = storedRaw ? decryptApiKey(storedRaw) : null;
      // Resolution priority (see resolveApiKey): the per-company stored key
      // wins over the shared env fallback — display must reflect that.
      const apiKey = storedKey || envKey;
      return {
        success: true,
        data: {
          // Match browserBridge's default — the default base URL IS Gemini's
          // OpenAI-compatible endpoint, so 'gemini' is the honest label.
          provider: settings[PROVIDER_SETTING] || 'gemini',
          baseUrl: settings[BASE_URL_SETTING] || DEFAULT_BASE_URL,
          model: resolveDefaultModelMain({
            model: settings[MODEL_SETTING],
            baseUrl: settings[BASE_URL_SETTING] || DEFAULT_BASE_URL,
            presetDefaults: PRESET_MODEL_BY_HOST,
            globalDefault: DEFAULT_MODEL,
          }),
          enabled: settings[ENABLED_SETTING] !== 'false',
          hasApiKey: Boolean(apiKey),
          maskedKey: maskKey(storedKey || envKey),
          keySource: storedKey ? 'db' : envKey ? 'env' : null,
          // Honest at-rest state: legacy plaintext rows are still readable and
          // must not be reported as encrypted (the UI warns accordingly).
          keyStorage: storedRaw
            ? (isForeignEnvelope(storedRaw)
                ? 'foreign-envelope'
                : storedRaw.startsWith(ENC_PREFIX) ? 'encrypted-device' : 'plaintext-legacy')
            : 'none',
          browserDisabled: settings['ai.browser_disabled'] === 'true',
          tokenBudget: (() => {
            const n = Number(settings['ai.token_budget_per_session']);
            return Number.isFinite(n) && n > 0 ? Math.floor(n) : null;
          })(),
          promptCacheEnabled: isPromptCacheEnabled(settings),
          hasFallbackKey: Boolean(decryptApiKey(settings[FALLBACK_KEY_SETTING])),
          maskedFallbackKey: maskKey(decryptApiKey(settings[FALLBACK_KEY_SETTING])),
          fallbackProvider: settings[FALLBACK_PROVIDER_SETTING] || null,
          fallbackBaseUrl: settings[FALLBACK_BASE_URL_SETTING] || null,
          fallbackModel: settings[FALLBACK_MODEL_SETTING] || null,
        },
      };
    } catch (err) {
      return { success: false, error: err.message };
    }
  });

  // Save AI configuration (ai.settings). apiKey optional — omitted means keep.
  ipcMain.handle('ai:save-config', async (event, payload = {}) => {
    try {
      let auth = authenticateIpcSession(event, payload.sessionToken, { permission: 'ai.settings' });
      if (!auth.ok) {
        const alt = authenticateIpcSession(event, payload.sessionToken, { permission: 'settings.edit' });
        if (!alt.ok) return { success: false, error: auth.error };
        auth = alt;
      }
      if (!auth.ok) return { success: false, error: auth.error };
      const companyId = auth.session.user.companyId;
      const { provider, baseUrl, model, apiKey, enabled, tokenBudget, promptCacheEnabled, revokeKey } = payload;

      // Phase-25 VALIDATE-FIRST (both transports): an invalid token budget
      // must reject BEFORE anything is written — the old ordering persisted
      // provider/baseUrl/model/etc. and then errored, corrupting a
      // previously-good config behind an error toast. Model names are FREE
      // text (2026-12-13): no client-side gate — the provider's own
      // test-connection ping is the only validator.
      if (tokenBudget !== undefined && tokenBudget !== null) {
        const n = Number(tokenBudget);
        if (!Number.isFinite(n) || n < 0) {
          return { success: false, error: 'ميزانية الـ tokens يجب أن تكون رقماً موجباً أو صفراً (غير محدود)' };
        }
      }
      if (typeof apiKey === 'string' && apiKey !== '' && !apiKey.trim()) {
        return { success: false, error: 'مفتاح API فارغ (مسافات فقط) — أدخل مفتاحاً صالحاً أو اترك الحقل فارغاً تماماً للإبقاء على الحالي' };
      }

      // Revocation deletes the stored key entirely (rotation = revoke here,
      // then paste the new provider-side key). Runs before apiKey handling.
      if (revokeKey) {
        await upsertAiSetting(companyId, KEY_SETTING, '');
        cachedApiKeys.delete(companyId);
      }
      // Fallback route (B3) — independent row, same vault. Revocation first
      // so one payload can rotate atomically from the UI's perspective.
      if (payload.fallbackProvider !== undefined) {
        await upsertAiSetting(companyId, FALLBACK_PROVIDER_SETTING, String(payload.fallbackProvider));
      }
      if (payload.fallbackBaseUrl !== undefined) {
        await upsertAiSetting(companyId, FALLBACK_BASE_URL_SETTING, String(payload.fallbackBaseUrl));
      }
      if (payload.fallbackModel !== undefined) {
        await upsertAiSetting(companyId, FALLBACK_MODEL_SETTING, String(payload.fallbackModel));
      }
      if (payload.revokeFallbackKey) {
        await upsertAiSetting(companyId, FALLBACK_KEY_SETTING, '');
      }
      if (typeof payload.fallbackApiKey === 'string' && payload.fallbackApiKey.trim()) {
        await upsertAiSetting(companyId, FALLBACK_KEY_SETTING, encryptApiKey(payload.fallbackApiKey.trim()));
      }

      if (provider !== undefined) await upsertAiSetting(companyId, PROVIDER_SETTING, String(provider));
      if (baseUrl !== undefined) await upsertAiSetting(companyId, BASE_URL_SETTING, normalizeBaseUrl(String(baseUrl || DEFAULT_BASE_URL)));
      if (model !== undefined) await upsertAiSetting(companyId, MODEL_SETTING, String(model || DEFAULT_MODEL));
      if (enabled !== undefined) await upsertAiSetting(companyId, ENABLED_SETTING, enabled ? 'true' : 'false');
      // Browser-mode kill-switch: get-config already reports it and the browser
      // bridge enforces it, but the desktop save path never persisted it — the
      // toggle silently reverted on the next load.
      if (payload.browserDisabled !== undefined) {
        await upsertAiSetting(companyId, 'ai.browser_disabled', payload.browserDisabled ? 'true' : 'false');
      }
      if (tokenBudget !== undefined) {
        // 0/null = unlimited. Validated above (validate-first) — plain write.
        const n = tokenBudget === null ? 0 : Math.floor(Number(tokenBudget));
        await upsertAiSetting(companyId, 'ai.token_budget_per_session', String(n));
      }
      if (promptCacheEnabled !== undefined) {
        await upsertAiSetting(companyId, PROMPT_CACHE_SETTING, promptCacheEnabled ? 'true' : 'false');
      }

      if (typeof apiKey === 'string' && apiKey.trim()) {
        await upsertAiSetting(companyId, KEY_SETTING, encryptApiKey(apiKey.trim()));
        cachedApiKeys.set(companyId, { key: apiKey.trim(), at: Date.now() });
      } else if (apiKey === '') {
        // Explicit empty string clears the key.
        await upsertAiSetting(companyId, KEY_SETTING, '');
        cachedApiKeys.delete(companyId);
      }
      // (whitespace-only apiKey already refused in validate-first above)

      return { success: true };
    } catch (err) {
      return { success: false, error: err.message };
    }
  });

  // Phase-25 live model catalog: GET {baseUrl}/models (free GET — NOT
  // metered, no completion is billed). Same auth pair as test-connection;
  // key = typed payload key or the stored one. Providers without a
  // /models endpoint answer honestly (the UI keeps freeform entry).
  ipcMain.handle('ai:list-models', async (event, payload = {}) => {
    try {
      let auth = authenticateIpcSession(event, payload.sessionToken, { permission: 'ai.settings' });
      if (!auth.ok) {
        const alt = authenticateIpcSession(event, payload.sessionToken, { permission: 'settings.edit' });
        if (!alt.ok) return { success: false, error: auth.error };
        auth = alt;
      }
      const companyId = auth.session.user.companyId;
      const key = (typeof payload.apiKey === 'string' && payload.apiKey.trim()) ? payload.apiKey.trim() : await resolveApiKey(companyId);
      if (!key) return { success: false, error: 'لا يوجد مفتاح API — أدخل المفتاح أولاّ' };
      const settings = await readAiSettings(companyId);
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
        return { success: true, data: extractModelIdsMain(data) };
      } finally {
        clearTimeout(timer);
      }
    } catch (err) {
      return { success: false, error: err.message };
    }
  });

  // Test connectivity with the configured (or provided) credentials.
  ipcMain.handle('ai:test-connection', async (event, payload = {}) => {
    try {
      // Phase-25: same permission pair as save-config + browser bridge —
      // settings.edit alone locked out ai.settings-only admins who can open
      // the page but could not test on desktop-PG.
      let auth = authenticateIpcSession(event, payload.sessionToken, { permission: 'ai.settings' });
      if (!auth.ok) {
        const alt = authenticateIpcSession(event, payload.sessionToken, { permission: 'settings.edit' });
        if (!alt.ok) return { success: false, error: auth.error };
        auth = alt;
      }
      const companyId = auth.session.user.companyId;
      const { baseUrl, model, apiKey } = payload;
      // Free model choice: no client-side name gate — the ping below asks
      // the real provider, which answers honestly for unknown models.
      const key = apiKey || (await resolveApiKey(companyId));
      if (!key) return { success: false, error: 'لا يوجد مفتاح API — أدخل المفتاح أولاّ' };

      const settings = await readAiSettings(companyId);
      // Metered (Phase-0): test-connection is a paid provider ping and was
      // previously an unmetered free route.
      const testStamp = acquireProviderCall(auth.session.user.id, settings);
      if (testStamp === false) return { success: false, error: rateLimitMessage() };
      const effBaseUrl = baseUrl || settings[BASE_URL_SETTING] || DEFAULT_BASE_URL;
      const effModel = resolveDefaultModelMain({
        model: model || settings[MODEL_SETTING],
        baseUrl: effBaseUrl,
        presetDefaults: PRESET_MODEL_BY_HOST,
        globalDefault: DEFAULT_MODEL,
      });
      const result = await callChatCompletion({
        baseUrl: effBaseUrl,
        apiKey: key,
        model: effModel,
        messages: [{ role: 'user', content: 'ping' }],
        maxTokens: 1,
        timeoutMs: TEST_TIMEOUT_MS,
      });
      if (!result.success) {
        refundProviderCall(auth.session.user.id, testStamp);
        return result;
      }
      return { success: true, data: { model: effModel } };
    } catch (err) {
      return { success: false, error: err.message };
    }
  });

  // Main completion endpoint used by the chat engine.
  ipcMain.handle('ai:complete', async (event, payload = {}) => {
    let acquiredStamp = null;
    let meterUserId = null;
    try {
      const auth = authenticateIpcSession(event, payload.sessionToken, { permission: 'ai.use' });
      if (!auth.ok) return { success: false, error: auth.error };
      const companyId = auth.session.user.companyId;
      const { messages, tools, temperature, maxTokens } = payload;
      if (!isValidMessages(messages)) return { success: false, error: 'messages must be a non-empty array' };
      // Phase-0: THE shared payload gate (api/_lib/providerPolicy.js) — the
      // same limits the PGlite bridge now enforces, so the two transports
      // cannot drift again. Hard backstop only: the renderer's tool router
      // advertises ≤48 tools per cycle; this cap exists so a routing
      // regression can never push the full 295-tool registry to the
      // provider (which rejects oversized tool lists outright).
      // maxTokens ceiling is the renderer's unified MAX_COMPLETION_TOKENS
      // (10240) — long analytical reports legitimately need it, and the
      // provider enforces its own model maximum anyway.
      const payloadError = validateCallPayloadMain({ messages, tools, temperature, maxTokens });
      if (payloadError) return { success: false, error: payloadError };

      const settings = await readAiSettings(companyId);
      if (settings[ENABLED_SETTING] === 'false') {
        return { success: false, error: 'المساعد الذكي معطّل — فعّله من إعدادات الذكاء الاصطناعي' };
      }
      meterUserId = auth.session.user.id;
      acquiredStamp = acquireProviderCall(meterUserId, settings);
      if (acquiredStamp === false) {
        return { success: false, error: rateLimitMessage() };
      }

      const apiKey = await resolveApiKey(companyId);
      if (!apiKey) {
        refundProviderCall(meterUserId, acquiredStamp);
        return { success: false, error: 'لم يتم ضبط مفتاح API — افتح إعدادات الذكاء الاصطناعي' };
      }

      const primaryBaseUrl = settings[BASE_URL_SETTING] || DEFAULT_BASE_URL;
      const primaryModel = resolveDefaultModelMain({
        model: settings[MODEL_SETTING],
        baseUrl: primaryBaseUrl,
        presetDefaults: PRESET_MODEL_BY_HOST,
        globalDefault: DEFAULT_MODEL,
      });
      const completionStartedAt = Date.now();
      const completion = await callChatCompletion({
        baseUrl: primaryBaseUrl,
        apiKey,
        model: primaryModel,
        messages,
        tools,
        temperature,
        maxTokens,
        promptCache: isPromptCacheEnabled(settings),
      });
      if (completion.success) {
        return completion;
      }
      // B3 failover: ONE extra attempt on the fallback route when the
      // primary fails transiently. Anything else fails fast.
      if (!isTransientProviderFailureMain(completion)) {
        refundProviderCall(meterUserId, acquiredStamp);
        return completion;
      }
      // Phase-49 same-host retry: ONE bounded retry on the SAME route
      // (Retry-After honored ≤5s; skipped after slow first attempts)
      // before cross-host failover — mirror of browserBridge.ts.
      const retryDelayMs = sameHostRetryDelayMsMain({
        elapsedMs: Date.now() - completionStartedAt,
        retryAfterMs: completion.retryAfterMs ?? null,
      });
      if (retryDelayMs !== null) {
        console.warn(`[ai] same-host retry after transient failure (delay ${retryDelayMs}ms)`);
        await new Promise((resolve) => setTimeout(resolve, retryDelayMs));
        const retried = await callChatCompletion({
          baseUrl: primaryBaseUrl,
          apiKey,
          model: primaryModel,
          messages,
          tools,
          temperature,
          maxTokens,
          promptCache: isPromptCacheEnabled(settings),
        });
        if (retried.success) return retried;
        if (!isTransientProviderFailureMain(retried)) {
          refundProviderCall(meterUserId, acquiredStamp);
          return retried;
        }
      }
      const host = mainHostOf(primaryBaseUrl);
      const plan = await resolveFallbackTrip(companyId, settings, {
        baseUrl: primaryBaseUrl,
        model: primaryModel,
        apiKey,
      });
      if (!plan) {
        refundProviderCall(meterUserId, acquiredStamp);
        return completion;
      }
      console.warn(`[ai] failover: primary ${host} failed transiently — retrying once on ${plan.fallback.label}`);
      const second = await callChatCompletion({
        baseUrl: plan.fallback.baseUrl,
        apiKey: plan.fallback.apiKey,
        model: plan.fallback.model,
        messages,
        tools,
        temperature,
        maxTokens,
        promptCache: isPromptCacheEnabled(settings),
      });
      if (second.success) {
        return { success: true, data: { ...second.data, failoverFrom: host } };
      }
      refundProviderCall(meterUserId, acquiredStamp);
      return completion;
    } catch (err) {
      refundProviderCall(meterUserId, acquiredStamp);
      return { success: false, error: err.message };
    }
  });

  // JEV System One via the main process (no renderer CORS). The renderer
  // supplies its own decrypted JEV key (the main process cannot open the
  // browser device-vault envelope) — same trust precedent as the ai:test-
  // connection typed-key path. Identity + rate budget enforced here.
  ipcMain.handle('ai:jev-systemone', async (event, payload = {}) => {
    try {
      const auth = authenticateIpcSession(event, payload.sessionToken, { permission: 'ai.use' });
      if (!auth.ok) return { success: false, error: auth.error };
      const { state, questions, model, baseUrl, apiKey } = payload;
      const key = typeof apiKey === 'string' && apiKey.trim() ? apiKey.trim() : null;
      if (!key) return { success: false, error: 'JEV API key required — أدخل المفتاح في إعدادات JEV' };
      const settings = await readAiSettings(auth.session.user.companyId).catch(() => ({}));
      // Phase-27 kill-switch parity: ai.enabled gates JEV proxy calls too
      // (previously JEV bypassed both switches entirely while chat was off).
      if (settings[ENABLED_SETTING] === 'false') {
        return { success: false, error: 'المساعد الذكي معطّل — فعّله من إعدادات الذكاء الاصطناعي' };
      }
      const jevStamp = acquireProviderCall(auth.session.user.id, settings);
      if (jevStamp === false) {
        return { success: false, error: rateLimitMessage() };
      }
      const result = await callSystemOne({
        baseUrl: baseUrl || JEV_DEFAULT_BASE_URL,
        apiKey: key,
        model: model || JEV_DEFAULT_MODEL,
        state,
        questions,
        timeoutMs: 20000,
      });
      if (!result.success) refundProviderCall(auth.session.user.id, jevStamp);
      return result;
    } catch (err) {
      return { success: false, error: err.message };
    }
  });

  // Push-based streaming completion — chunks are sent individually so the
  // renderer can update the UI in real-time. Every stream carries a unique
  // renderer-generated id and talks on its OWN channels
  // (ai:stream-chunk:<id> / ai:stream-done:<id>): a stale or abandoned
  // stream (stop-then-resend, watchdog timeout) can never spray chunks into
  // — or end — a newer stream on the old shared channels.
  // Abandoned loops are stopped via 'ai:stop-stream' (checked per chunk)
  // instead of running to the provider timeout and wasting sockets.
  const cancelledStreams = new Set();
  // streamId → userId of the session that STARTED the stream. Cancellation
  // is ownership-checked: without this, ANY 'ai.use' session could kill
  // another user's (or another window's) in-flight stream — an in-app DoS.
  const streamOwners = new Map();
  function cancelStream(id, userId) {
    if (typeof id !== 'string' || id.length === 0 || id.length > 64) return false;
    const owner = streamOwners.get(id);
    if (owner !== undefined && owner !== userId) return false;
    cancelledStreams.add(id);
    return true;
  }
  function forgetStream(id) {
    streamOwners.delete(id);
    if (cancelledStreams.size > 200) {
      const oldest = cancelledStreams.values().next().value;
      cancelledStreams.delete(oldest);
    }
  }
  function isValidStreamId(id) {
    return typeof id === 'string' && /^[A-Za-z0-9-]{1,64}$/.test(id);
  }
  ipcMain.on('ai:stop-stream', (event, payload = {}) => {
    const auth = authenticateIpcSession(event, payload.sessionToken, { permission: 'ai.use' });
    if (!auth.ok) return;
    if (!cancelStream(payload.streamId, auth.session.user.id)) return;
    forgetStream(payload.streamId);
  });
  ipcMain.on('ai:start-stream', async (event, payload = {}) => {
    const streamId = isValidStreamId(payload.streamId) ? payload.streamId : null;
    const chunkCh = streamId ? `ai:stream-chunk:${streamId}` : 'ai:stream-chunk';
    const doneCh = streamId ? `ai:stream-done:${streamId}` : 'ai:stream-done';
    // P1 fix: the window can be destroyed mid-stream (close/navigate).
    // event.sender.send then throws "Object has been destroyed" — and the
    // old catch block called sendDone() again, throwing INSIDE the catch
    // (unhandled rejection on every mid-stream close + leaked provider
    // socket). Guard every send; a dead sender also ends the loop early
    // instead of spraying chunks into nobody.
    const senderAlive = () => { try { return !event.sender.isDestroyed(); } catch { return false; } };
    const sendChunk = (chunk) => { if (senderAlive()) event.sender.send(chunkCh, chunk); };
    const sendDone = (result) => {
      if (streamId) forgetStream(streamId);
      if (senderAlive()) event.sender.send(doneCh, result);
    };
    let acquiredStamp = null;
    let meterUserId = null;
    try {
      const auth = authenticateIpcSession(event, payload.sessionToken, { permission: 'ai.use' });
      if (!auth.ok) {
        sendDone({ success: false, error: auth.error });
        return;
      }
      // Register ownership BEFORE the first chunk so a stop request racing
      // the start is already covered by the ownership check.
      if (streamId) streamOwners.set(streamId, auth.session.user.id);
      const companyId = auth.session.user.companyId;
      const { messages, tools, temperature, maxTokens } = payload;
      if (!isValidMessages(messages)) {
        sendDone({ success: false, error: 'messages must be a non-empty array' });
        return;
      }
      // Phase-0: THE shared payload gate (see ai:complete) — identical to the
      // bridge's now-shared validation.
      const payloadError = validateCallPayloadMain({ messages, tools, temperature, maxTokens });
      if (payloadError) {
        sendDone({ success: false, error: payloadError });
        return;
      }

      const settings = await readAiSettings(companyId);
      if (settings[ENABLED_SETTING] === 'false') {
        sendDone({ success: false, error: 'المساعد الذكي معطّل — فعّله من إعدادات الذكاء الاصطناعي' });
        return;
      }
      meterUserId = auth.session.user.id;
      acquiredStamp = acquireProviderCall(meterUserId, settings);
      if (acquiredStamp === false) {
        sendDone({ success: false, error: rateLimitMessage() });
        return;
      }

      const apiKey = await resolveApiKey(companyId);
      if (!apiKey) {
        refundProviderCall(meterUserId, acquiredStamp);
        sendDone({ success: false, error: 'لم يتم ضبط مفتاح API — افتح إعدادات الذكاء الاصطناعي' });
        return;
      }

      const primaryBaseUrl = settings[BASE_URL_SETTING] || DEFAULT_BASE_URL;
      const primaryModel = resolveDefaultModelMain({
        model: settings[MODEL_SETTING],
        baseUrl: primaryBaseUrl,
        presetDefaults: PRESET_MODEL_BY_HOST,
        globalDefault: DEFAULT_MODEL,
      });
      // B3 failover needs the loop restartable: pre-chunk failures may
      // re-open on the fallback, post-chunk failures must not (no resume).
      let emitted = false;
      const runWith = async (cfg) => {
        const stream = callChatCompletionStream({
          baseUrl: cfg.baseUrl,
          apiKey: cfg.apiKey,
          model: cfg.model,
          messages,
          tools,
          temperature,
          maxTokens,
          promptCache: isPromptCacheEnabled(settings),
        });
        for await (const chunk of stream) {
          // Renderer moved on (stop button / watchdog timeout) or the window
          // died: stop provider traffic instead of spraying chunks into
          // nobody — or worse, into a NEWER stream sharing the channel.
          if (!senderAlive()) {
            if (streamId) forgetStream(streamId);
            return 'abandoned';
          }
          if (streamId && cancelledStreams.has(streamId)) {
            cancelledStreams.delete(streamId);
            forgetStream(streamId);
            return 'abandoned';
          }
          emitted = true;
          sendChunk(chunk);
        }
        return 'done';
      };

      const streamStartedAt = Date.now();
      try {
        const outcome = await runWith({ baseUrl: primaryBaseUrl, apiKey, model: primaryModel });
        if (outcome === 'abandoned') {
          refundProviderCall(meterUserId, acquiredStamp);
          return;
        }
      } catch (err) {
        // Phase-50 same-host retry (pre-chunk only, mirror of
        // browserBridge.ts): ONE bounded retry on the primary route —
        // honoring Retry-After ≤5s, skipped after slow attempts or if
        // the renderer stopped meanwhile — before cross-host failover.
        if (!emitted && isTransientProviderFailureMain(err)) {
          const retryDelayMs = sameHostRetryDelayMsMain({
            elapsedMs: Date.now() - streamStartedAt,
            retryAfterMs: err.retryAfterMs ?? null,
          });
          if (retryDelayMs !== null) {
            await new Promise((resolve) => setTimeout(resolve, retryDelayMs));
            if (!senderAlive()) {
              if (streamId) forgetStream(streamId);
              refundProviderCall(meterUserId, acquiredStamp);
              return;
            }
            if (streamId && cancelledStreams.has(streamId)) {
              cancelledStreams.delete(streamId);
              forgetStream(streamId);
              refundProviderCall(meterUserId, acquiredStamp);
              return;
            }
            console.warn(`[ai] same-host stream retry after transient failure (delay ${retryDelayMs}ms)`);
            try {
              const retryOutcome = await runWith({ baseUrl: primaryBaseUrl, apiKey, model: primaryModel });
              if (retryOutcome === 'abandoned') {
                refundProviderCall(meterUserId, acquiredStamp);
                return;
              }
              sendDone({ success: true });
              return;
            } catch (retryErr) {
              err = retryErr; // fall through to failover with the freshest failure
            }
          }
        }
        // Pre-chunk transient failure ⇒ ONE fallback attempt from scratch.
        const host = mainHostOf(primaryBaseUrl);
        const plan = !emitted && isTransientProviderFailureMain(err)
          ? await resolveFallbackTrip(companyId, settings, {
              baseUrl: primaryBaseUrl,
              model: primaryModel,
              apiKey,
            })
          : null;
        if (!plan) throw err;
        console.warn(`[ai] failover: primary ${host} failed pre-stream — retrying once on ${plan.fallback.label}`);
        const retry = await runWith(plan.fallback);
        if (retry === 'abandoned') {
          refundProviderCall(meterUserId, acquiredStamp);
          return;
        }
      }
      sendDone({ success: true });
    } catch (err) {
      refundProviderCall(meterUserId, acquiredStamp);
      sendDone({ success: false, error: err.message });
    }
  });

  // List chat sessions for the current user (newest first).
  ipcMain.handle('ai:list-sessions', async (event, { sessionToken } = {}) => {
    try {
      const auth = authenticateIpcSession(event, sessionToken, { permission: 'ai.use' });
      if (!auth.ok) return { success: false, error: auth.error };
      const companyId = auth.session.user.companyId;
      const userId = auth.session.user.id;
      const pool = getPool();
      if (!pool) return { success: false, error: 'Database not available' };
      const result = await pool.query(
        `SELECT id, title, message_count, created_at, updated_at
           FROM ai_chat_sessions
          WHERE company_id = $1::uuid AND user_id = $2::uuid
          ORDER BY updated_at DESC
          LIMIT 50`,
        [companyId, userId]
      );
      return {
        success: true,
        data: result.rows.map((r) => ({
          id: r.id,
          title: r.title,
          messageCount: Number(r.message_count) || 0,
          createdAt: r.created_at,
          updatedAt: r.updated_at,
        })),
      };
    } catch (err) {
      return { success: false, error: err.message };
    }
  });

  // Load all messages of one of the caller's own sessions.
  ipcMain.handle('ai:get-session-messages', async (event, { sessionToken, sessionId } = {}) => {
    try {
      const auth = authenticateIpcSession(event, sessionToken, { permission: 'ai.use' });
      if (!auth.ok) return { success: false, error: auth.error };
      const companyId = auth.session.user.companyId;
      const userId = auth.session.user.id;
      if (!sessionId) return { success: false, error: 'sessionId is required' };
      const pool = getPool();
      if (!pool) return { success: false, error: 'Database not available' };
      const result = await pool.query(
        `SELECT m.id, m.role, m.kind, m.content, m.tool_call, m.attachments, m.sort_order, m.created_at
           FROM ai_chat_messages m
           JOIN ai_chat_sessions s ON s.id = m.session_id
          WHERE m.session_id = $1::uuid AND m.company_id = $2::uuid AND s.user_id = $3::uuid
          ORDER BY m.sort_order ASC`,
        [sessionId, companyId, userId]
      );
      return {
        success: true,
        data: result.rows.map((r) => ({
          id: r.id,
          role: r.role,
          kind: r.kind,
          content: r.content || '',
          toolCall: r.tool_call || undefined,
          attachments: parseMessageAttachments(r.attachments),
          createdAt: new Date(r.created_at).getTime(),
        })),
      };
    } catch (err) {
      return { success: false, error: err.message };
    }
  });

  // Save (create or replace) a chat session with its messages.
  ipcMain.handle('ai:save-session', async (event, payload = {}) => {
    try {
      const auth = authenticateIpcSession(event, payload.sessionToken, { permission: 'ai.use' });
      if (!auth.ok) return { success: false, error: auth.error };
      const companyId = auth.session.user.companyId;
      const userId = auth.session.user.id;
      const { sessionId, title, messages, appendOnly } = payload;
      if (!isValidChatMessages(messages)) return { success: false, error: 'messages must be a valid chat array' };
      const safeTitle = typeof title === 'string' ? title.slice(0, 200) : null;
      // Phase-23 parity fix: appendOnly MUST reach persistSession. Dropping
      // it here meant desktop re-saved only the un-persisted TAIL and
      // DELETEd the whole transcript first — after the second turn a
      // reload showed just the last messages (web honored the flag). The
      // append-aware path in persistSession existed but was dead via IPC.
      const sid = await persistSession({ companyId, userId, sessionId, title: safeTitle, messages, appendOnly: appendOnly === true });
      return { success: true, data: { sessionId: sid } };
    } catch (err) {
      return { success: false, error: err.message };
    }
  });

  // PII retention: delete the caller's OWN sessions older than the retention
  // window (default 90 days, configurable via ai.retention_days, '0' = keep
  // forever). Transcripts carry customer names, balances and attachment
  // text — without a TTL they linger in the database indefinitely.
  ipcMain.handle('ai:purge-old-sessions', async (event, payload = {}) => {
    try {
      const auth = authenticateIpcSession(event, payload.sessionToken, { permission: 'ai.use' });
      if (!auth.ok) return { success: false, error: auth.error };
      const companyId = auth.session.user.companyId;
      const userId = auth.session.user.id;
      const pool = getPool();
      if (!pool) return { success: false, error: 'Database not available' };
      const settings = await readAiSettings(companyId);
      const days = Number(settings['ai.retention_days']);
      // P1 fix: the documented keep-forever opt-out. The old
      // `days > 0 ? days : 90` turned an explicit '0' into 90 and
      // deleted transcripts against the admin's stated intent.
      if (Number.isFinite(days) && days === 0) {
        return { success: true, data: { purged: 0, retentionDays: 0, keptForever: true } };
      }
      const retention = Number.isFinite(days) && days > 0 ? days : 90;
      const res = await pool.query(
        `DELETE FROM ai_chat_sessions
          WHERE company_id = $1::uuid AND user_id = $2::uuid
            AND updated_at < NOW() - ($3::int * INTERVAL '1 day')
         RETURNING id`,
        [companyId, userId, retention]
      );
      // Batch rows carry customer names, amounts and tool args. They are not
      // children of the session (session_id is SET NULL), so deleting
      // transcripts never removed them — a PII retention hole. Terminal
      // batches only: a live worker's rows must never be swept.
      const batchRes = await pool.query(
        `DELETE FROM ai_job_batches
          WHERE company_id = $1::uuid AND user_id = $2::uuid
            AND status IN ('done', 'partial', 'cancelled')
            AND updated_at < NOW() - ($3::int * INTERVAL '1 day')
         RETURNING id`,
        [companyId, userId, retention]
      );
      return {
        success: true,
        data: {
          purged: res.rows.length,
          purgedBatches: batchRes.rows.length,
          retentionDays: retention,
        },
      };
    } catch (err) {
      return { success: false, error: err.message };
    }
  });

  // Rename one of the caller's own sessions — title-only UPDATE. Never
  // rewrites messages (a full save here would be O(N) round-trips and risks
  // clobbering the session with another conversation's messages).
  ipcMain.handle('ai:rename-session', async (event, payload = {}) => {
    try {
      const auth = authenticateIpcSession(event, payload.sessionToken, { permission: 'ai.use' });
      if (!auth.ok) return { success: false, error: auth.error };
      const companyId = auth.session.user.companyId;
      const userId = auth.session.user.id;
      const { sessionId, title } = payload;
      if (!sessionId) return { success: false, error: 'sessionId is required' };
      if (typeof title !== 'string' || !title.trim()) return { success: false, error: 'title is required' };
      const pool = getPool();
      if (!pool) return { success: false, error: 'Database not available' };
      const result = await pool.query(
        `UPDATE ai_chat_sessions
            SET title = $3, updated_at = NOW()
          WHERE id = $1::uuid AND company_id = $2::uuid AND user_id = $4::uuid
        RETURNING id`,
        [sessionId, companyId, title.trim().slice(0, 200), userId]
      );
      if (result.rows.length === 0) return { success: false, error: 'Session not found' };
      return { success: true };
    } catch (err) {
      return { success: false, error: err.message };
    }
  });

  // Delete one of the caller's own sessions (messages cascade).
  ipcMain.handle('ai:delete-session', async (event, { sessionToken, sessionId } = {}) => {
    try {
      const auth = authenticateIpcSession(event, sessionToken, { permission: 'ai.use' });
      if (!auth.ok) return { success: false, error: auth.error };
      const companyId = auth.session.user.companyId;
      const userId = auth.session.user.id;
      if (!sessionId) return { success: false, error: 'sessionId is required' };
      const pool = getPool();
      if (!pool) return { success: false, error: 'Database not available' };
      await pool.query(
        'DELETE FROM ai_chat_sessions WHERE id = $1::uuid AND company_id = $2::uuid AND user_id = $3::uuid',
        [sessionId, companyId, userId]
      );
      return { success: true };
    } catch (err) {
      return { success: false, error: err.message };
    }
  });

  // ─── Job queue (ai_job_batches + ai_job_items) ──────────────────────────
  // Phase-23: EVERY statement lives in the shared core
  // (api/_lib/batchQueueCore.js) — the exact same implementation the web
  // bridge executes against PGlite. This section is session auth + IPC
  // shapes only; there is deliberately no SQL here any more. (The previous
  // ~660-line copy had drifted from the web copy in user-visible ways: a
  // 500-item "enqueue in chunks" rejection, a missing {{ref}} claim gate,
  // and diverged result truncation — see the core's header.)
  // Identity is session-derived, exactly like the chat channels above —
  // never trusted from the payload.

  function batchExec(pool) {
    return {
      query: (sql, params) => pool.query(sql, params).then((r) => r.rows),
      transaction: async (fn) => {
        const client = await pool.connect();
        try {
          await client.query('BEGIN');
          const out = await fn((sql, params) => client.query(sql, params).then((r) => r.rows));
          await client.query('COMMIT');
          return out;
        } catch (err) {
          await client.query('ROLLBACK').catch(() => {});
          throw err;
        } finally {
          client.release();
        }
      },
    };
  }

  function batchAuth(event, payload) {
    const auth = authenticateIpcSession(event, payload?.sessionToken, { permission: 'ai.use' });
    if (!auth.ok) return { error: auth.error };
    return { companyId: auth.session.user.companyId, userId: auth.session.user.id };
  }

  function batchPoolOrNull() {
    const pool = getPool();
    return pool || null;
  }

  ipcMain.handle('ai:batch-create', async (event, payload = {}) => {
    try {
      const ctx = batchAuth(event, payload);
      if (ctx.error) return { success: false, error: ctx.error };
      const pool = batchPoolOrNull();
      if (!pool) return { success: false, error: 'Database not available' };
      const data = await batchCore.createBatch(batchExec(pool), {
        companyId: ctx.companyId,
        userId: ctx.userId,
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
      return { success: false, error: err.message };
    }
  });

  // Phase-23 plan→append→commit: stage more items into a DRAFT batch.
  ipcMain.handle('ai:batch-append', async (event, payload = {}) => {
    try {
      const ctx = batchAuth(event, payload);
      if (ctx.error) return { success: false, error: ctx.error };
      const pool = batchPoolOrNull();
      if (!pool) return { success: false, error: 'Database not available' };
      if (!payload.batchId) return { success: false, error: 'batchId is required' };
      const data = await batchCore.appendBatchItems(batchExec(pool), {
        companyId: ctx.companyId,
        userId: ctx.userId,
        batchId: payload.batchId,
        items: payload.items,
      });
      return { success: true, data };
    } catch (err) {
      return { success: false, error: err.message };
    }
  });

  // Phase-23: seal a draft (draft → pending) — the one approval point.
  ipcMain.handle('ai:batch-commit', async (event, payload = {}) => {
    try {
      const ctx = batchAuth(event, payload);
      if (ctx.error) return { success: false, error: ctx.error };
      const pool = batchPoolOrNull();
      if (!pool) return { success: false, error: 'Database not available' };
      if (!payload.batchId) return { success: false, error: 'batchId is required' };
      const data = await batchCore.commitBatch(batchExec(pool), {
        companyId: ctx.companyId,
        userId: ctx.userId,
        batchId: payload.batchId,
      });
      return { success: true, data };
    } catch (err) {
      return { success: false, error: err.message };
    }
  });

  ipcMain.handle('ai:batch-claim', async (event, payload = {}) => {
    try {
      const ctx = batchAuth(event, payload);
      if (ctx.error) return { success: false, error: ctx.error };
      const pool = batchPoolOrNull();
      if (!pool) return { success: false, error: 'Database not available' };
      if (!payload.batchId) return { success: false, error: 'batchId is required' };
      const data = await batchCore.claimBatch(batchExec(pool), {
        companyId: ctx.companyId,
        userId: ctx.userId,
        batchId: payload.batchId,
        limit: payload.limit,
        workerId: payload.workerId,
      });
      return { success: true, data };
    } catch (err) {
      return { success: false, error: err.message };
    }
  });

  ipcMain.handle('ai:batch-item-done', async (event, payload = {}) => {
    try {
      const ctx = batchAuth(event, payload);
      if (ctx.error) return { success: false, error: ctx.error };
      const pool = batchPoolOrNull();
      if (!pool) return { success: false, error: 'Database not available' };
      const { batchId, itemId, resultRef, resultData } = payload;
      if (!batchId || !itemId) return { success: false, error: 'batchId and itemId are required' };
      const data = await batchCore.itemDone(batchExec(pool), {
        companyId: ctx.companyId, userId: ctx.userId, batchId, itemId, resultRef, resultData,
      });
      return { success: true, data };
    } catch (err) {
      return { success: false, error: err.message };
    }
  });

  ipcMain.handle('ai:batch-item-fail', async (event, payload = {}) => {
    try {
      const ctx = batchAuth(event, payload);
      if (ctx.error) return { success: false, error: ctx.error };
      const pool = batchPoolOrNull();
      if (!pool) return { success: false, error: 'Database not available' };
      const { batchId, itemId, error, errorCode, retryable } = payload;
      if (!batchId || !itemId) return { success: false, error: 'batchId and itemId are required' };
      const data = await batchCore.itemFail(batchExec(pool), {
        companyId: ctx.companyId, userId: ctx.userId, batchId, itemId, error, errorCode, retryable,
      });
      return { success: true, data };
    } catch (err) {
      return { success: false, error: err.message };
    }
  });

  ipcMain.handle('ai:batch-set-status', async (event, payload = {}) => {
    try {
      const ctx = batchAuth(event, payload);
      if (ctx.error) return { success: false, error: ctx.error };
      const pool = batchPoolOrNull();
      if (!pool) return { success: false, error: 'Database not available' };
      if (!payload.batchId) return { success: false, error: 'batchId is required' };
      const data = await batchCore.setBatchStatus(batchExec(pool), {
        companyId: ctx.companyId, userId: ctx.userId,
        batchId: payload.batchId, status: payload.status,
      });
      return { success: true, data };
    } catch (err) {
      return { success: false, error: err.message };
    }
  });

  ipcMain.handle('ai:batch-clear', async (event, payload = {}) => {
    try {
      const ctx = batchAuth(event, payload);
      if (ctx.error) return { success: false, error: ctx.error };
      const pool = batchPoolOrNull();
      if (!pool) return { success: false, error: 'Database not available' };
      const data = await batchCore.clearQueue(batchExec(pool), {
        companyId: ctx.companyId, userId: ctx.userId,
      });
      return { success: true, data };
    } catch (err) {
      return { success: false, error: err.message };
    }
  });

  ipcMain.handle('ai:batch-retry-failed', async (event, payload = {}) => {
    try {
      const ctx = batchAuth(event, payload);
      if (ctx.error) return { success: false, error: ctx.error };
      const pool = batchPoolOrNull();
      if (!pool) return { success: false, error: 'Database not available' };
      if (!payload.batchId) return { success: false, error: 'batchId is required' };
      const data = await batchCore.retryFailedBatch(batchExec(pool), {
        companyId: ctx.companyId, userId: ctx.userId, batchId: payload.batchId,
      });
      return { success: true, data };
    } catch (err) {
      return { success: false, error: err.message };
    }
  });

  ipcMain.handle('ai:batch-recover', async (event, payload = {}) => {
    try {
      const ctx = batchAuth(event, payload);
      if (ctx.error) return { success: false, error: ctx.error };
      const pool = batchPoolOrNull();
      if (!pool) return { success: false, error: 'Database not available' };
      if (!payload.batchId) return { success: false, error: 'batchId is required' };
      const data = await batchCore.recoverBatch(batchExec(pool), {
        companyId: ctx.companyId, userId: ctx.userId, batchId: payload.batchId,
      });
      return { success: true, data };
    } catch (err) {
      return { success: false, error: err.message };
    }
  });

  // Release claimed-but-unstarted items back to `queued` WITHOUT burning an
  // attempt (cooperative stop) — scoped to the caller's workerId in core.
  ipcMain.handle('ai:batch-release', async (event, payload = {}) => {
    try {
      const ctx = batchAuth(event, payload);
      if (ctx.error) return { success: false, error: ctx.error };
      const pool = batchPoolOrNull();
      if (!pool) return { success: false, error: 'Database not available' };
      if (!payload.batchId) return { success: false, error: 'batchId is required' };
      const data = await batchCore.releaseBatchItems(batchExec(pool), {
        companyId: ctx.companyId, userId: ctx.userId,
        batchId: payload.batchId, workerId: payload.workerId, itemIds: payload.itemIds,
      });
      return { success: true, data };
    } catch (err) {
      return { success: false, error: err.message };
    }
  });

  // Lightweight append index (seq/ref/key only — no args payloads).
  ipcMain.handle('ai:batch-index', async (event, payload = {}) => {
    try {
      const ctx = batchAuth(event, payload);
      if (ctx.error) return { success: false, error: ctx.error };
      const pool = batchPoolOrNull();
      if (!pool) return { success: false, error: 'Database not available' };
      if (!payload.batchId) return { success: false, error: 'batchId is required' };
      const data = await batchCore.batchIndex(batchExec(pool), {
        companyId: ctx.companyId, userId: ctx.userId, batchId: payload.batchId,
      });
      return { success: true, data };
    } catch (err) {
      return { success: false, error: err.message };
    }
  });

  // Cross-batch twin lookup for the re-entry guard (same request_hash).
  ipcMain.handle('ai:batch-find-twin', async (event, payload = {}) => {
    try {
      const ctx = batchAuth(event, payload);
      if (ctx.error) return { success: false, error: ctx.error };
      const pool = batchPoolOrNull();
      if (!pool) return { success: false, error: 'Database not available' };
      const data = await batchCore.findDoneTwin(batchExec(pool), {
        companyId: ctx.companyId,
        requestHash: payload.requestHash ?? null,
        postRequested: payload.postRequested === true,
        idempotencyKey: payload.idempotencyKey ?? null,
        excludeBatchId: payload.excludeBatchId,
      });
      return { success: true, data };
    } catch (err) {
      return { success: false, error: err.message };
    }
  });

  ipcMain.handle('ai:batch-get', async (event, payload = {}) => {
    try {
      const ctx = batchAuth(event, payload);
      if (ctx.error) return { success: false, error: ctx.error };
      const pool = batchPoolOrNull();
      if (!pool) return { success: false, error: 'Database not available' };
      if (!payload.batchId) return { success: false, error: 'batchId is required' };
      const data = await batchCore.getBatch(batchExec(pool), {
        companyId: ctx.companyId, userId: ctx.userId, batchId: payload.batchId,
      });
      return { success: true, data };
    } catch (err) {
      return { success: false, error: err.message };
    }
  });

  ipcMain.handle('ai:batch-list', async (event, payload = {}) => {
    try {
      const ctx = batchAuth(event, payload);
      if (ctx.error) return { success: false, error: ctx.error };
      const pool = batchPoolOrNull();
      if (!pool) return { success: false, error: 'Database not available' };
      const data = await batchCore.listBatches(batchExec(pool), {
        companyId: ctx.companyId, userId: ctx.userId, status: payload.status,
      });
      return { success: true, data };
    } catch (err) {
      return { success: false, error: err.message };
    }
  });
}

import { ipcMain, safeStorage } from 'electron';
import { getPool, authenticateIpcSession } from './dbHandler.js';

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

const DEFAULT_BASE_URL = 'https://generativelanguage.googleapis.com/v1beta/openai/';
// Default model (kept in sync with src/modules/ai/api/browserBridge.ts and
// the gemini preset in providers.ts — enforced by providerDefaults.test.ts).
const DEFAULT_MODEL = 'gemini-3.5-flash-lite';
const REQUEST_TIMEOUT_MS = 90000;
// Streaming gets a longer budget than a single completion because a legitimate
// long report streams for minutes. Must stay BELOW the renderer watchdog
// (STREAM_TOTAL_TIMEOUT_MS = 120s) so the transport aborts first and the
// engine's non-streaming fallback still has time to run.
const STREAM_TIMEOUT_MS = 110000;
const TEST_TIMEOUT_MS = 30000;

const ENC_PREFIX = 'enc:v1:';

// Do not let a renderer turn the AI proxy into an SSRF primitive or exfiltrate
// its API key to an arbitrary endpoint. Self-hosted providers can be enabled
// explicitly through AI_ALLOWED_HOSTS (comma-separated).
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
const configuredProviderHosts = (process.env.AI_ALLOWED_HOSTS || '')
  .split(',')
  .map((host) => host.trim().toLowerCase())
  .filter(Boolean);
for (const host of configuredProviderHosts) DEFAULT_PROVIDER_HOSTS.add(host);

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
  // Phase-0 fix: '0' must disable — `Number(x) || 120` turned '0' into 120.
  const raw = Number(settings['ai.rate_limit_hour']);
  if (!Number.isFinite(raw)) return AI_RATE_LIMIT_HOUR;
  return Math.floor(raw);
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

function decryptApiKey(stored) {
  if (!stored) return null;
  try {
    if (stored.startsWith(ENC_PREFIX)) {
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
// Mirrors src/modules/ai/api/providers.ts (isTransientProviderError +
// buildFailoverPlan) — duplicated here because the main process cannot
// import the renderer's TS module. Keep the two in sync: transient means
// 429/503/529/timeout/overload ONLY; auth/model/validation fail fast.
const TRANSIENT_TEXT_RE_MAIN =
  /\b(429|503|529)\b|انتهت\s+مهلة|انتهت\s+المهلة|مهلة|timeout|timed\s*out|انتهت\s+حصة|انتهت\s+الحصة|overloaded|مهلة\s+الاتصال|مثقل|fetch\s+failed|ECONNRESET|ETIMEDOUT|EAI_AGAIN|socket\s+hang\s+up|network\s+error|Failed\s+to\s+fetch|temporarily\s+unavailable/i;

function isTransientProviderErrorMain(message) {
  if (!message) return false;
  return TRANSIENT_TEXT_RE_MAIN.test(message);
}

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
  const sameEndpoint =
    baseUrl.toLowerCase() === String(primary.baseUrl || '').replace(/\/+$/, '').toLowerCase() &&
    model === primary.model;
  if (sameEndpoint) return null;
  let host = baseUrl;
  try {
    host = new URL(baseUrl).hostname;
  } catch { /* keep raw */ }
  return { baseUrl, model, apiKey, label: host };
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
  const localProvider = DEFAULT_PROVIDER_HOSTS.has(parsed.hostname.toLowerCase())
    && ['localhost', '127.0.0.1', '::1'].includes(parsed.hostname.toLowerCase());
  if (parsed.protocol !== 'https:' && !(localProvider && parsed.protocol === 'http:')) {
    throw new Error('يجب أن يستخدم مزود الذكاء الاصطناعي HTTPS');
  }
  if (!DEFAULT_PROVIDER_HOSTS.has(parsed.hostname.toLowerCase())) {
    throw new Error('مزود الذكاء الاصطناعي غير مسموح به');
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

async function callChatCompletion({ baseUrl, apiKey, model, messages, tools, temperature, maxTokens, timeoutMs }) {
  const body = {
    model,
    messages,
    temperature: temperature ?? 0.2,
    max_tokens: maxTokens ?? 2048,
  };
  if (Array.isArray(tools) && tools.length > 0) {
    body.tools = tools;
    body.tool_choice = 'auto';
  }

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
          // Preserve ONLY extra function props (e.g. Gemini thought_signature).
          // name/arguments live at top level so the chat engine can read them directly.
          const extras = {};
          if (tc?.function && typeof tc.function === 'object') {
            for (const key of Object.keys(tc.function)) {
              if (key !== 'name' && key !== 'arguments') extras[key] = tc.function[key];
            }
          }
          return {
            id: tc.id,
            name: tc?.function?.name,
            arguments: safeParseArgs(tc?.function?.arguments),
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
  if (typeof raw !== 'string' || !raw.trim()) return {};
  try { return JSON.parse(raw); } catch { return {}; }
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
  timeoutMs,
}) {
  const body = {
    model,
    messages,
    temperature: temperature ?? 0.2,
    max_tokens: maxTokens ?? 2048,
    stream: true,
    stream_options: { include_usage: true },
  };
  if (Array.isArray(tools) && tools.length > 0) {
    body.tools = tools;
    body.tool_choice = 'auto';
  }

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
      const text = await res.text().catch(() => '');
      const msg = text?.slice(0, 300) || `HTTP ${res.status}`;
      throw new Error(`LLM provider error (${res.status}): ${msg}`);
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
            const choice = chunk.choices?.[0];
            if (!choice) continue;

            const delta = choice.delta || {};
            const finishReason = choice.finish_reason;

            // Usage can appear in the final chunk (OpenAI stream_options)
            if (chunk.usage) finalUsage = chunk.usage;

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
  const SYSTEM_MESSAGE_MAX = 48_000;
  return (
    Array.isArray(messages) &&
    messages.length > 0 && messages.length <= 100 &&
    messages.every((m) => m && typeof m.role === 'string' &&
      (typeof m.content !== 'string' ||
        m.content.length <= (m.role === 'system' ? SYSTEM_MESSAGE_MAX : 20_000)))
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
          model: settings[MODEL_SETTING] || DEFAULT_MODEL,
          enabled: settings[ENABLED_SETTING] !== 'false',
          hasApiKey: Boolean(apiKey),
          maskedKey: maskKey(storedKey || envKey),
          keySource: storedKey ? 'db' : envKey ? 'env' : null,
          // Honest at-rest state: legacy plaintext rows are still readable and
          // must not be reported as encrypted (the UI warns accordingly).
          keyStorage: storedRaw
            ? (storedRaw.startsWith(ENC_PREFIX) ? 'encrypted-device' : 'plaintext-legacy')
            : 'none',
          browserDisabled: settings['ai.browser_disabled'] === 'true',
          tokenBudget: (() => {
            const n = Number(settings['ai.token_budget_per_session']);
            return Number.isFinite(n) && n > 0 ? Math.floor(n) : null;
          })(),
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
      const { provider, baseUrl, model, apiKey, enabled, tokenBudget, revokeKey } = payload;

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
        // 0/null = unlimited. Reject NaN/negatives loudly (mirror browserBridge).
        if (tokenBudget !== null) {
          const n = Number(tokenBudget);
          if (!Number.isFinite(n) || n < 0) {
            return { success: false, error: 'ميزانية الـ tokens يجب أن تكون رقماً موجباً أو صفراً (غير محدود)' };
          }
          await upsertAiSetting(companyId, 'ai.token_budget_per_session', String(Math.floor(n)));
        } else {
          await upsertAiSetting(companyId, 'ai.token_budget_per_session', '0');
        }
      }

      if (typeof apiKey === 'string' && apiKey.trim()) {
        await upsertAiSetting(companyId, KEY_SETTING, encryptApiKey(apiKey.trim()));
        cachedApiKeys.set(companyId, { key: apiKey.trim(), at: Date.now() });
      } else if (apiKey === '') {
        // Explicit empty string clears the key.
        await upsertAiSetting(companyId, KEY_SETTING, '');
        cachedApiKeys.delete(companyId);
      } else if (typeof apiKey === 'string') {
        // Whitespace-only: ambiguous between save and clear — refuse
        // loudly instead of silently doing nothing.
        return { success: false, error: 'مفتاح API فارغ (مسافات فقط) — أدخل مفتاحاً صالحاً أو اترك الحقل فارغاً تماماً للإبقاء على الحالي' };
      }

      return { success: true };
    } catch (err) {
      return { success: false, error: err.message };
    }
  });

  // Test connectivity with the configured (or provided) credentials.
  ipcMain.handle('ai:test-connection', async (event, payload = {}) => {
    try {
      const auth = authenticateIpcSession(event, payload.sessionToken, { permission: 'settings.edit' });
      if (!auth.ok) return { success: false, error: auth.error };
      const companyId = auth.session.user.companyId;
      const { baseUrl, model, apiKey } = payload;
      const key = apiKey || (await resolveApiKey(companyId));
      if (!key) return { success: false, error: 'لا يوجد مفتاح API — أدخل المفتاح أولاّ' };

      const settings = await readAiSettings(companyId);
      // Metered (Phase-0): test-connection is a paid provider ping and was
      // previously an unmetered free route.
      const testStamp = acquireProviderCall(auth.session.user.id, settings);
      if (testStamp === false) return { success: false, error: rateLimitMessage() };
      const result = await callChatCompletion({
        baseUrl: baseUrl || settings[BASE_URL_SETTING] || DEFAULT_BASE_URL,
        apiKey: key,
        model: model || settings[MODEL_SETTING] || DEFAULT_MODEL,
        messages: [{ role: 'user', content: 'ping' }],
        maxTokens: 1,
        timeoutMs: TEST_TIMEOUT_MS,
      });
      if (!result.success) {
        refundProviderCall(auth.session.user.id, testStamp);
        return result;
      }
      return { success: true, data: { model: model || settings[MODEL_SETTING] || DEFAULT_MODEL } };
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
      // Hard backstop only — the renderer's tool router advertises ≤48 tools
      // per cycle; this cap exists so a routing regression can never push
      // the full ~250-tool registry to the provider (which rejects oversized
      // tool lists outright).
      if (Array.isArray(tools) && tools.length > 128) return { success: false, error: 'too many tools' };
      if (temperature !== undefined && (!Number.isFinite(temperature) || temperature < 0 || temperature > 2)) return { success: false, error: 'invalid temperature' };
      // Aligned with the renderer's unified MAX_COMPLETION_TOKENS (10240):
      // long analytical reports legitimately need it; the provider enforces
      // its own model maximum anyway.
      if (maxTokens !== undefined && (!Number.isInteger(maxTokens) || maxTokens < 1 || maxTokens > 10240)) return { success: false, error: 'invalid maxTokens' };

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
      const primaryModel = settings[MODEL_SETTING] || DEFAULT_MODEL;
      const completion = await callChatCompletion({
        baseUrl: primaryBaseUrl,
        apiKey,
        model: primaryModel,
        messages,
        tools,
        temperature,
        maxTokens,
      });
      if (completion.success) {
        return completion;
      }
      // B3 failover: ONE extra attempt on the fallback route when the
      // primary fails transiently. Anything else fails fast.
      if (!isTransientProviderErrorMain(completion.error)) {
        refundProviderCall(meterUserId, acquiredStamp);
        return completion;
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
      // Hard backstop (see ai:complete) — renderer tool router caps at 48.
      if (Array.isArray(tools) && tools.length > 128) {
        sendDone({ success: false, error: 'too many tools' });
        return;
      }
      if (temperature !== undefined && (!Number.isFinite(temperature) || temperature < 0 || temperature > 2)) {
        sendDone({ success: false, error: 'invalid temperature' });
        return;
      }
      // Aligned with the renderer's unified MAX_COMPLETION_TOKENS (10240):
      // long analytical reports legitimately need it; the provider enforces
      // its own model maximum anyway.
      if (maxTokens !== undefined && (!Number.isInteger(maxTokens) || maxTokens < 1 || maxTokens > 10240)) {
        sendDone({ success: false, error: 'invalid maxTokens' });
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
      const primaryModel = settings[MODEL_SETTING] || DEFAULT_MODEL;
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

      try {
        const outcome = await runWith({ baseUrl: primaryBaseUrl, apiKey, model: primaryModel });
        if (outcome === 'abandoned') {
          refundProviderCall(meterUserId, acquiredStamp);
          return;
        }
      } catch (err) {
        // Pre-chunk transient failure ⇒ ONE fallback attempt from scratch.
        const host = mainHostOf(primaryBaseUrl);
        const plan = !emitted && isTransientProviderErrorMain(err.message)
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
      const { sessionId, title, messages } = payload;
      if (!isValidChatMessages(messages)) return { success: false, error: 'messages must be a valid chat array' };
      const safeTitle = typeof title === 'string' ? title.slice(0, 200) : null;
      const sid = await persistSession({ companyId, userId, sessionId, title: safeTitle, messages });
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
  // Batches group many tool calls under ONE user approval. The renderer
  // worker claims queued items (FOR UPDATE SKIP LOCKED) and executes each
  // through the normal tool executor. Identity is session-derived, exactly
  // like the chat channels above — never trusted from the payload.

  // Flip a running batch to done/partial once nothing is queued or running.
  // P3 defense-in-depth: the terminal flip is additionally scoped to the
  // caller's own row. All callers verified company+user already; this only
  // makes a cross-user flip impossible rather than merely unreachable.
  async function finalizeBatch(pool, batchId, companyId, userId) {
    const res = await pool.query(
      `UPDATE ai_job_batches
          SET status = CASE WHEN (failed_count + skipped_count) > 0 THEN 'partial' ELSE 'done' END,
              updated_at = NOW()
        WHERE id = $1::uuid AND company_id = $2::uuid AND user_id = $3::uuid AND status = 'running'
          AND NOT EXISTS (
            SELECT 1 FROM ai_job_items
            WHERE batch_id = $1::uuid AND status IN ('queued', 'running')
          )
        RETURNING status`,
      [batchId, companyId, userId || null]
    );
    return res.rows.length > 0 ? res.rows[0].status : null;
  }

  function isValidBatchItem(it) {
    return (
      it &&
      typeof it.tool_name === 'string' && it.tool_name.trim() &&
      it.args !== null && typeof it.args === 'object' && !Array.isArray(it.args) &&
      typeof it.idempotency_key === 'string' && it.idempotency_key.trim() &&
      (it.after_seq === null || it.after_seq === undefined || Number.isInteger(it.after_seq)) &&
      (it.label === undefined || it.label === null || typeof it.label === 'string') &&
      (it.ref === undefined || it.ref === null || typeof it.ref === 'string')
    );
  }

  // Create a batch header + its items atomically (idempotent re-enqueue via
  // ON CONFLICT on (batch_id, idempotency_key)).
  ipcMain.handle('ai:batch-create', async (event, payload = {}) => {
    try {
      const auth = authenticateIpcSession(event, payload.sessionToken, { permission: 'ai.use' });
      if (!auth.ok) return { success: false, error: auth.error };
      const companyId = auth.session.user.companyId;
      const userId = auth.session.user.id;
      const { title, kind, sessionId, items } = payload;
      if (!Array.isArray(items) || items.length === 0) {
        return { success: false, error: 'items must be a non-empty array' };
      }
      if (items.length > 500) {
        return { success: false, error: 'items exceeds 500 per call — enqueue in chunks' };
      }
      if (!items.every(isValidBatchItem)) {
        return { success: false, error: 'every item needs tool_name, args object and idempotency_key' };
      }
      const pool = getPool();
      if (!pool) return { success: false, error: 'Database not available' };
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        const header = await client.query(
          `INSERT INTO ai_job_batches (company_id, user_id, session_id, kind, title, total_count, status)
           VALUES ($1::uuid, $2::uuid, $3::uuid, $4, $5, $6, 'pending')
           RETURNING id`,
          [
            companyId,
            userId,
            typeof sessionId === 'string' && sessionId ? sessionId : null,
            typeof kind === 'string' ? kind.slice(0, 40) : 'mixed',
            typeof title === 'string' ? title.slice(0, 200) : null,
            items.length,
          ]
        );
        const batchId = header.rows[0].id;
        const placeholders = [];
        const params = [batchId, companyId];
        items.forEach((it, i) => {
          const base = 2 + i * 7;
          placeholders.push(
            `($2::uuid, $1::uuid, $${base + 1}, $${base + 2}, $${base + 3}::jsonb, $${base + 4}, $${base + 5}, $${base + 6}, $${base + 7})`
          );
          params.push(
            i,
            String(it.tool_name).slice(0, 120),
            JSON.stringify(it.args),
            it.after_seq === null || it.after_seq === undefined ? null : it.after_seq,
            String(it.idempotency_key).slice(0, 200),
            typeof it.label === 'string' && it.label ? it.label.slice(0, 200) : null,
            typeof it.ref === 'string' && it.ref ? it.ref.slice(0, 100) : null
          );
        });
        const ins = await client.query(
          `INSERT INTO ai_job_items
             (company_id, batch_id, seq, tool_name, args, after_seq, idempotency_key, label, ref)
           VALUES ${placeholders.join(', ')}
           ON CONFLICT (batch_id, idempotency_key) DO NOTHING
           RETURNING id`,
          params
        );
        // P2 fix: total_count must equal the DEDUPED insert count, not
        // items.length. Intra-payload idempotency collisions (same
        // tool+args twice) silently dropped the duplicate while the header
        // kept the pre-dedupe count — progress math then showed phantom
        // 'remaining' on a done batch forever.
        await client.query(
          `UPDATE ai_job_batches SET total_count = $2, updated_at = NOW() WHERE id = $1::uuid`,
          [batchId, ins.rows.length]
        );
        await client.query('COMMIT');
        return { success: true, data: { batchId, total: ins.rows.length, inserted: ins.rows.length } };
      } catch (err) {
        await client.query('ROLLBACK').catch(() => {});
        throw err;
      } finally {
        client.release();
      }
    } catch (err) {
      return { success: false, error: err.message };
    }
  });

  // Claim the next ready items (deps satisfied) and mark them running.
  // SKIP LOCKED keeps concurrent workers from stepping on each other.
  ipcMain.handle('ai:batch-claim', async (event, payload = {}) => {
    try {
      const auth = authenticateIpcSession(event, payload.sessionToken, { permission: 'ai.use' });
      if (!auth.ok) return { success: false, error: auth.error };
      const companyId = auth.session.user.companyId;
      const userId = auth.session.user.id;
      const { batchId, limit } = payload;
      if (!batchId) return { success: false, error: 'batchId is required' };
      // P1 parity fix (mirrors browserBridge + BATCH_CLAIM_LIMIT=10): was 100,
      // silently breaking the "cancel honored within ~9 items" guarantee and
      // leaving 100-row running windows for recover on this transport only.
      const take = Math.max(1, Math.min(Number(limit) || 10, 10));
      const pool = getPool();
      if (!pool) return { success: false, error: 'Database not available' };
      const res = await pool.query(
        `WITH claimed AS (
           SELECT i.id FROM ai_job_items i
           WHERE i.batch_id = $1::uuid AND i.company_id = $2::uuid AND i.status = 'queued'
             AND i.attempts < 4
              AND (i.after_seq IS NULL OR i.after_seq IN (
                SELECT seq FROM ai_job_items WHERE batch_id = $1::uuid AND company_id = $2::uuid AND status = 'done'
              ))
             AND EXISTS (
               SELECT 1 FROM ai_job_batches b
               WHERE b.id = $1::uuid AND b.company_id = $2::uuid
                 AND b.user_id = $4::uuid AND b.status IN ('pending', 'running')
             )
           ORDER BY i.seq LIMIT $3
           FOR UPDATE SKIP LOCKED
         ),
         -- Lease protocol (migration 0028): touched refreshes THIS
         -- worker's own running leases every round (no extra channel);
         -- updated stamps new claims with (workerId, +30min). Recover
         -- only fails EXPIRED leases, never a live worker's items.
    touched AS (
           UPDATE ai_job_items SET claim_expires_at = NOW() + INTERVAL '30 minutes', updated_at = NOW()
           WHERE batch_id = $1::uuid AND company_id = $2::uuid AND status = 'running'
             AND $5::varchar IS NOT NULL AND claimed_by = $5::varchar
         ),
    updated AS (
           UPDATE ai_job_items u SET status = 'running', attempts = u.attempts + 1,
             claimed_by = $5::varchar,
             claim_expires_at = CASE WHEN $5::varchar IS NULL THEN NULL ELSE NOW() + INTERVAL '30 minutes' END,
             updated_at = NOW()
           FROM claimed WHERE u.id = claimed.id
           RETURNING u.id
         ),
         bh AS (
           UPDATE ai_job_batches SET status = 'running', updated_at = NOW()
           WHERE id = $1::uuid AND company_id = $2::uuid AND user_id = $4::uuid AND status = 'pending'
           RETURNING id
         )
         SELECT i.id, i.seq, i.tool_name, i.args, i.after_seq, i.label, i.ref, i.attempts
           FROM ai_job_items i JOIN updated ON updated.id = i.id
          ORDER BY i.seq`,
        (()=>{ const w = typeof payload.workerId === 'string' && payload.workerId ? String(payload.workerId).slice(0, 64) : null; return [batchId, companyId, take, userId, w]; })()
      );
      return {
        success: true,
        data: res.rows.map((r) => ({
          id: r.id,
          seq: Number(r.seq),
          toolName: r.tool_name,
          args: parseItemArgs(r.args),
          afterSeq: r.after_seq === null ? null : Number(r.after_seq),
          label: r.label || null,
          ref: r.ref || null,
          resultData: null,
          status: 'running',
          lastError: null,
          errorCode: null,
          resultRef: null,
          attempts: Number(r.attempts) || 0,
        })),
      };
    } catch (err) {
      return { success: false, error: err.message };
    }
  });

  // Mark one claimed item done and bump the batch counter.
  ipcMain.handle('ai:batch-item-done', async (event, payload = {}) => {
    try {
      const auth = authenticateIpcSession(event, payload.sessionToken, { permission: 'ai.use' });
      if (!auth.ok) return { success: false, error: auth.error };
      const companyId = auth.session.user.companyId;
      const userId = auth.session.user.id;
      const { batchId, itemId, resultRef, resultData } = payload;
      if (!batchId || !itemId) return { success: false, error: 'batchId and itemId are required' };
      const pool = getPool();
      if (!pool) return { success: false, error: 'Database not available' };
      // P3 fix: truncate (ids first) instead of nulling oversized payloads.
      // Mirrors truncateScalarsForPersist() in src/modules/ai/engine/
      // batchQueue.ts (the canonical version — keep the two in sync).
      // NULL result_data orphaned dependents on resume (UNRESOLVED_REF
      // despite a succeeded parent).
      let resultJson = null;
      try {
        const srcObj = typeof resultData === 'string' ? JSON.parse(resultData) : (resultData ?? null);
        const rankKey = (k) => (k === 'id' ? 0 : /Id$/.test(k) ? 1 : /Number$/.test(k) ? 2 : 3);
        const entries = (srcObj && typeof srcObj === 'object' && !Array.isArray(srcObj)) ? Object.entries(srcObj) : [];
        entries.sort((a, b) => rankKey(a[0]) - rankKey(b[0]) || String(a[1]).length - String(b[1]).length);
        const shrunk = {};
        for (const [k, v] of entries) {
          const trial = JSON.stringify({ ...shrunk, [k]: v });
          if (trial.length <= 2000) { shrunk[k] = v; continue; }
          if (typeof v === 'string' && rankKey(k) <= 2) {
            const room = 2000 - JSON.stringify(shrunk).length - k.length - 8;
            if (room > 12) shrunk[k] = v.slice(0, room);
          }
        }
        const raw = Object.keys(shrunk).length > 0 ? JSON.stringify(shrunk) : null;
        resultJson = raw && raw.length <= 2000 ? raw : null;
      } catch { resultJson = null; }
      const upd = await pool.query(
        `WITH upd AS (
           UPDATE ai_job_items SET status = 'done', result_ref = $4, result_data = $6::jsonb, updated_at = NOW()
           WHERE id = $1::uuid AND batch_id = $2::uuid AND company_id = $3::uuid AND status = 'running'
           RETURNING id
         )
         UPDATE ai_job_batches b SET done_count = done_count + (SELECT COUNT(*) FROM upd), updated_at = NOW()
         WHERE b.id = $2::uuid AND b.company_id = $3::uuid AND b.user_id = $5::uuid
         RETURNING (SELECT COUNT(*) FROM upd) AS updated`,
        [itemId, batchId, companyId, typeof resultRef === 'string' ? resultRef.slice(0, 200) : null, userId, resultJson]
      );
      if (!upd.rows.length || Number(upd.rows[0].updated) === 0) {
        return { success: false, error: 'Item not found or not running' };
      }
      const finalStatus = await finalizeBatch(pool, batchId, companyId, userId);
      return { success: true, data: { finalStatus } };
    } catch (err) {
      return { success: false, error: err.message };
    }
  });

  // Mark one claimed item failed (or requeue for retry) and skip everything
  // downstream of it — dependents can never become ready once their parent
  // fails permanently, so they must not linger as queued forever.
  ipcMain.handle('ai:batch-item-fail', async (event, payload = {}) => {
    try {
      const auth = authenticateIpcSession(event, payload.sessionToken, { permission: 'ai.use' });
      if (!auth.ok) return { success: false, error: auth.error };
      const companyId = auth.session.user.companyId;
      const userId = auth.session.user.id;
      const { batchId, itemId, error, errorCode, retryable } = payload;
      if (!batchId || !itemId) return { success: false, error: 'batchId and itemId are required' };
      const pool = getPool();
      if (!pool) return { success: false, error: 'Database not available' };
      const cur = await pool.query(
        `SELECT i.seq, i.attempts FROM ai_job_items i
          JOIN ai_job_batches b ON b.id = i.batch_id
         WHERE i.id = $1::uuid AND i.batch_id = $2::uuid AND i.company_id = $3::uuid
           AND b.user_id = $4::uuid AND i.status = 'running'`,
        [itemId, batchId, companyId, userId]
      );
      if (cur.rows.length === 0) return { success: false, error: 'Item not found or not running' };
      const attempts = Number(cur.rows[0].attempts) || 0;
      const safeError = typeof error === 'string' ? error.slice(0, 2000) : 'خطأ غير معروف';
      const safeCode = typeof errorCode === 'string' ? errorCode.slice(0, 40) : null;
      if (retryable !== false && attempts < 4) {
        await pool.query(
          `UPDATE ai_job_items SET status = 'queued', last_error = $2, error_code = $3, updated_at = NOW()
           WHERE id = $1::uuid AND company_id = $4::uuid`,
          [itemId, safeError, safeCode, companyId]
        );
        return { success: true, data: { retried: true, attempts } };
      }
      // P2 fix: fail + doomed-skip + counters in ONE statement (was three
      // separate queries — a crash between the fail UPDATE and the skip
      // left queued orphans with a failed parent that nothing could ever
      // clean: unclaimable, invisible to recover, stuck running forever).
      // The embedded status guard + failed_n check preserve the
      // 'not running' contract when a concurrent actor moved the row.
      const doneRes = await pool.query(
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
        [itemId, safeError, safeCode, companyId, batchId, userId]
      );
      const failedN = Number(doneRes.rows?.[0]?.failed_n || 0);
      const skippedN = Number(doneRes.rows?.[0]?.skipped_n || 0);
      if (failedN === 0) return { success: false, error: 'Item not found or not running' };
      const finalStatus = await finalizeBatch(pool, batchId, companyId, userId);
      return { success: true, data: { retried: false, skipped: skippedN, finalStatus } };
    } catch (err) {
      return { success: false, error: err.message };
    }
  });

  // Pause / resume / cancel a batch. Cancel also parks every queued item as
  // skipped so no worker can pick them up afterwards.
  ipcMain.handle('ai:batch-set-status', async (event, payload = {}) => {
    try {
      const auth = authenticateIpcSession(event, payload.sessionToken, { permission: 'ai.use' });
      if (!auth.ok) return { success: false, error: auth.error };
      const companyId = auth.session.user.companyId;
      const userId = auth.session.user.id;
      const { batchId, status } = payload;
      if (!batchId) return { success: false, error: 'batchId is required' };
      const allowed = {
        paused: ['pending', 'running'],
        running: ['paused'],
        cancelled: ['pending', 'running', 'paused'],
      };
      if (!allowed[status]) return { success: false, error: 'status must be paused, running or cancelled' };
      const pool = getPool();
      if (!pool) return { success: false, error: 'Database not available' };
      const upd = await pool.query(
        `UPDATE ai_job_batches SET status = $3, updated_at = NOW()
         WHERE id = $1::uuid AND company_id = $2::uuid AND user_id = $4::uuid
           AND status = ANY ($5)
         RETURNING status`,
        [batchId, companyId, status, userId, allowed[status]]
      );
      if (upd.rows.length === 0) return { success: false, error: 'Batch not found or transition not allowed' };
      let skipped = 0;
      if (status === 'cancelled') {
        // P1 fix: park QUEUED items only — running items belong to a live
        // worker's in-flight chunk; flipping them to skipped while the write
        // executes produced ledger-vs-record lies. In-flight items finish
        // honestly via itemDone (bounded: 10-item chunks).
        const res = await pool.query(
          `UPDATE ai_job_items SET status = 'skipped',
             last_error = 'تخطي: أُلغيت الدفعة', updated_at = NOW()
           WHERE batch_id = $1::uuid AND company_id = $2::uuid AND status = 'queued'
           RETURNING seq`,
          [batchId, companyId]
        );
        skipped = res.rows.length;
        await pool.query(
          `UPDATE ai_job_batches SET skipped_count = skipped_count + $2, updated_at = NOW()
           WHERE id = $1::uuid AND company_id = $3::uuid`,
          [batchId, skipped, companyId]
        );
      }
      return { success: true, data: { status, skipped } };
    } catch (err) {
      return { success: false, error: err.message };
    }
  });

  // Zero the whole queue: cancel every live batch (pending/running/paused),
  // park their queued items as skipped, and close stuck partial batches.
  // Failed/done item rows are preserved as history — only their actionability
  // ends (no more resume banners, no orphan workers: the claim gate refuses
  // cancelled batches and live loops exit on the header flip).
  ipcMain.handle('ai:batch-clear', async (event, payload = {}) => {
    try {
      const auth = authenticateIpcSession(event, payload.sessionToken, { permission: 'ai.use' });
      if (!auth.ok) return { success: false, error: auth.error };
      const companyId = auth.session.user.companyId;
      const userId = auth.session.user.id;
      const pool = getPool();
      if (!pool) return { success: false, error: 'Database not available' };
      const cleared = await pool.query(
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
        [companyId, userId]
      );
      const stuck = await pool.query(
        `UPDATE ai_job_batches SET status = 'cancelled', updated_at = NOW()
         WHERE company_id = $1::uuid AND user_id = $2::uuid AND status = 'partial'
         RETURNING id`,
        [companyId, userId]
      );
      return {
        success: true,
        data: {
          cancelled: Number(cleared.rows?.[0]?.cancelled || 0),
          skipped: Number(cleared.rows?.[0]?.skipped || 0),
          cleared: stuck.rows.length,
        },
      };
    } catch (err) {
      return { success: false, error: err.message };
    }
  });

  // Requeue failed items of a partial batch (attempts reset) and reopen it.
  ipcMain.handle('ai:batch-retry-failed', async (event, payload = {}) => {
    try {
      const auth = authenticateIpcSession(event, payload.sessionToken, { permission: 'ai.use' });
      if (!auth.ok) return { success: false, error: auth.error };
      const companyId = auth.session.user.companyId;
      const userId = auth.session.user.id;
      const { batchId } = payload;
      if (!batchId) return { success: false, error: 'batchId is required' };
      const pool = getPool();
      if (!pool) return { success: false, error: 'Database not available' };
      const requeued = await pool.query(
        `UPDATE ai_job_items SET status = 'queued', attempts = 0,
           last_error = NULL, error_code = NULL, updated_at = NOW()
         WHERE batch_id = $1::uuid AND company_id = $2::uuid AND status = 'failed'
         RETURNING seq`,
        [batchId, companyId]
      );
      if (requeued.rows.length === 0) return { success: false, error: 'No failed items to retry' };
      // P2 fix: reverse the doomed cascade. The fail path transitively
      // SKIPPED every dependent of the failed items; requeueing the failed
      // ones alone left the whole downstream chain skipped FOREVER (the
      // user had to rebuild the batch by hand). Un-skip every skipped item
      // whose dependency chain now resolves to done-or-queued (all failed
      // ancestors were just requeued above, so only genuinely-blocked
      // items — e.g. depending on a still-running row — stay skipped).
      const unskipped = await pool.query(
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
        [batchId, companyId]
      );
      await pool.query(
        `UPDATE ai_job_batches SET status = 'running',
           failed_count = failed_count - $2, skipped_count = skipped_count - $3, updated_at = NOW()
         WHERE id = $1::uuid AND company_id = $4::uuid AND user_id = $5::uuid
           AND status IN ('partial', 'paused')`,
        [batchId, requeued.rows.length, unskipped.rows.length, companyId, userId]
      );
      return { success: true, data: { requeued: requeued.rows.length, unskipped: unskipped.rows.length } };
    } catch (err) {
      return { success: false, error: err.message };
    }
  });

  // Crash recovery: items stuck 'running' belong to a dead worker (reload /
  // crash / killed tab). They are FAILED — never silently requeued, so a
  // half-executed financial write can never run twice — and their transitive
  // dependents skip via the standard cascade. No-op when nothing is stale.
  // Called by the worker before every run (cheap when clean).
  ipcMain.handle('ai:batch-recover', async (event, payload = {}) => {
    try {
      const auth = authenticateIpcSession(event, payload.sessionToken, { permission: 'ai.use' });
      if (!auth.ok) return { success: false, error: auth.error };
      const companyId = auth.session.user.companyId;
      const userId = auth.session.user.id;
      const { batchId } = payload;
      if (!batchId) return { success: false, error: 'batchId is required' };
      const pool = getPool();
      if (!pool) return { success: false, error: 'Database not available' };
      const res = await pool.query(
        `WITH RECURSIVE stale AS (
           UPDATE ai_job_items SET status = 'failed',
             last_error = 'توقف التنفيذ — انقطع الـ worker (تعطل الجلسة أو إغلاق التطبيق)',
             error_code = 'INTERRUPTED', updated_at = NOW()
           WHERE batch_id = $1::uuid AND company_id = $2::uuid AND status = 'running'
            -- Lease gate (migration 0028): only EXPIRED leases are dead workers.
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
        [batchId, companyId, userId]
      );
      const row = res.rows[0] || { failed: '0', skipped: '0' };
      const finalStatus = await finalizeBatch(pool, batchId, companyId, userId);
      return {
        success: true,
        data: {
          recoveredFailed: Number(row.failed) || 0,
          recoveredSkipped: Number(row.skipped) || 0,
          finalStatus,
        },
      };
    } catch (err) {
      return { success: false, error: err.message };
    }
  });

  // P1 stop-wedge fix: release claimed-but-unstarted items back to `queued`
  // WITHOUT burning an attempt (mirrors browserBridge.batchRelease). Scoped
  // to OUR workerId — a concurrent live worker's leases are never touched.
  // The renderer worker calls this on cooperative stop so the next resume
  // claims immediately instead of wedging behind live 30-minute leases.
  ipcMain.handle('ai:batch-release', async (event, payload = {}) => {
    try {
      const auth = authenticateIpcSession(event, payload.sessionToken, { permission: 'ai.use' });
      if (!auth.ok) return { success: false, error: auth.error };
      const companyId = auth.session.user.companyId;
      const userId = auth.session.user.id;
      const { batchId, workerId, itemIds } = payload;
      if (!batchId) return { success: false, error: 'batchId is required' };
      const ids = Array.isArray(itemIds) ? itemIds.filter((x) => typeof x === 'string' && x) : [];
      if (ids.length === 0) return { success: true, data: { released: 0 } };
      if (ids.length > 10) return { success: false, error: 'too many itemIds' };
      const pool = getPool();
      if (!pool) return { success: false, error: 'Database not available' };
      const inList = ids.map((_, i) => `$${i + 5}::uuid`).join(', ');
      const res = await pool.query(
        `UPDATE ai_job_items SET status = 'queued', claimed_by = NULL,
           claim_expires_at = NULL, updated_at = NOW()
         WHERE batch_id = $1::uuid AND company_id = $2::uuid AND status = 'running'
           AND claimed_by = $4::varchar
           AND id IN (${inList})
           AND EXISTS (
             SELECT 1 FROM ai_job_batches b
             WHERE b.id = $1::uuid AND b.company_id = $2::uuid AND b.user_id = $3::uuid
           )
         RETURNING id`,
        [batchId, companyId, userId, typeof workerId === 'string' ? workerId.slice(0, 64) : null, ...ids]
      );
      return { success: true, data: { released: res.rows.length } };
    } catch (err) {
      return { success: false, error: err.message };
    }
  });

  // Full batch state (header + items in seq order) for progress UI + resume.
  ipcMain.handle('ai:batch-get', async (event, payload = {}) => {
    try {
      const auth = authenticateIpcSession(event, payload.sessionToken, { permission: 'ai.use' });
      if (!auth.ok) return { success: false, error: auth.error };
      const companyId = auth.session.user.companyId;
      const userId = auth.session.user.id;
      const { batchId } = payload;
      if (!batchId) return { success: false, error: 'batchId is required' };
      const pool = getPool();
      if (!pool) return { success: false, error: 'Database not available' };
      const header = await pool.query(
        `SELECT id, kind, title, total_count, done_count, failed_count, skipped_count,
                status, created_at, updated_at
           FROM ai_job_batches
          WHERE id = $1::uuid AND company_id = $2::uuid AND user_id = $3::uuid`,
        [batchId, companyId, userId]
      );
      if (header.rows.length === 0) return { success: false, error: 'Batch not found' };
      const items = await pool.query(
        `SELECT id, seq, tool_name, args, after_seq, label, ref, status, attempts,
                last_error, error_code, result_ref, result_data
           FROM ai_job_items
          WHERE batch_id = $1::uuid AND company_id = $2::uuid
          ORDER BY seq ASC`,
        [batchId, companyId]
      );
      const h = header.rows[0];
      return {
        success: true,
        data: {
          id: h.id,
          kind: h.kind,
          title: h.title,
          totalCount: Number(h.total_count) || 0,
          doneCount: Number(h.done_count) || 0,
          failedCount: Number(h.failed_count) || 0,
          skippedCount: Number(h.skipped_count) || 0,
          status: h.status,
          createdAt: h.created_at,
          updatedAt: h.updated_at,
          items: items.rows.map((r) => ({
            id: r.id,
            seq: Number(r.seq),
            toolName: r.tool_name,
            args: parseItemArgs(r.args),
            afterSeq: r.after_seq === null ? null : Number(r.after_seq),
            label: r.label || null,
            ref: r.ref || null,
            status: r.status,
            attempts: Number(r.attempts) || 0,
            lastError: r.last_error,
            errorCode: r.error_code,
            resultRef: r.result_ref,
            resultData: parseResultData(r.result_data),
          })),
        },
      };
    } catch (err) {
      return { success: false, error: err.message };
    }
  });

  // Batches of the caller (newest first) — powers resume-after-restart.
  ipcMain.handle('ai:batch-list', async (event, payload = {}) => {
    try {
      const auth = authenticateIpcSession(event, payload.sessionToken, { permission: 'ai.use' });
      if (!auth.ok) return { success: false, error: auth.error };
      const companyId = auth.session.user.companyId;
      const userId = auth.session.user.id;
      const { status } = payload || {};
      const pool = getPool();
      if (!pool) return { success: false, error: 'Database not available' };
      const params = [companyId, userId];
      let where = 'WHERE company_id = $1::uuid AND user_id = $2::uuid';
      if (typeof status === 'string' && status) {
        params.push(status.slice(0, 20));
        where += ` AND status = $3`;
      }
      const res = await pool.query(
        `SELECT id, kind, title, total_count, done_count, failed_count, skipped_count,
                status, created_at, updated_at
           FROM ai_job_batches ${where}
          ORDER BY updated_at DESC
          LIMIT 20`,
        params
      );
      return {
        success: true,
        data: res.rows.map((h) => ({
          id: h.id,
          kind: h.kind,
          title: h.title,
          totalCount: Number(h.total_count) || 0,
          doneCount: Number(h.done_count) || 0,
          failedCount: Number(h.failed_count) || 0,
          skippedCount: Number(h.skipped_count) || 0,
          status: h.status,
          createdAt: h.created_at,
          updatedAt: h.updated_at,
        })),
      };
    } catch (err) {
      return { success: false, error: err.message };
    }
  });
}

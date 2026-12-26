/**
 * providerPolicy — SINGLE SOURCE for the transport-agnostic provider-call
 * policy (Phase-2 shared core).
 *
 * This is plain JS (no TS syntax) so BOTH runtimes import the exact same
 * implementation:
 *   - Electron main process (electron/aiHandler.js) via relative import
 *   - Renderer/bundler (browserBridge.ts, providers.ts, engine/transientProvider.ts)
 * The .d.ts sibling carries the types; Node ignores it.
 *
 * Location note (packaging): this file lives in api/_lib/ — alongside
 * dbCore.js/dbPasswords.js, the other single-source modules the Electron
 * main process imports — because package.json `build.files` ships those
 * explicit files into the asar. It previously lived under src/, which the
 * packager never includes, so the packaged app died at startup with
 * ERR_MODULE_NOT_FOUND (the aiHandler import below resolved in dev only).
 * electron/packagingGate.test.js now pins that invariant.
 *
 * Before this module, failover/transient/timeout/cap logic existed as two
 * hand-mirrored copies ("keep the two in sync" comments) whose parity was
 * guarded only by substring tests — and had already drifted (browser
 * streaming failover shipped the primary model to the fallback host).
 * One source now: timeouts, transient classification, hourly cap math,
 * and the failover plan builder.
 */

/** Plain completion budget (must stay below renderer watchdog 120s). */
export const REQUEST_TIMEOUT_MS = 90000;
/** Streaming budget: longer than completion, below the 120s engine watchdog. */
export const STREAM_TIMEOUT_MS = 110000;
/** test-connection ping budget. */
export const TEST_TIMEOUT_MS = 30000;

/** Default per-user hourly provider-call cap when the setting is absent/invalid. */
export const AI_RATE_LIMIT_DEFAULT_HOUR = 120;

export const TRANSIENT_TEXT_RE =
  /\b(429|503|529)\b|انتهت\s+مهلة|انتهت\s+المهلة|مهلة|timeout|timed\s*out|انتهت\s+حصة|انتهت\s+الحصة|overloaded|مهلة\s+الاتصال|مثقل|fetch\s+failed|ECONNRESET|ETIMEDOUT|EAI_AGAIN|socket\s+hang\s+up|network\s+error|Failed\s+to\s+fetch|temporarily\s+unavailable/i;

export function isTransientProviderError(message) {
  if (!message) return false;
  return TRANSIENT_TEXT_RE.test(String(message));
}

export function isTransientProviderStatus(status) {
  return status === 429 || status === 500 || status === 502 || status === 503 || status === 524 || status === 529;
}

/**
 * Honest Arabic message for a transient HTTP status (Phase-27), shared by
 * both transports so complete/stream/test classify IDENTICALLY by status
 * (previously only complete got the 429/503 mapping; streaming surfaced
 * raw `LLM provider error (503): ...` text and relied on regex luck).
 * Returns null for non-transient statuses (caller keeps its own mapping).
 */
/**
 * Same-host retry policy (Phase-49): ONE bounded retry on the SAME route
 * for transient failures, before the cross-host failover attempt. A 429
 * blip on a single-host setup used to fail the whole turn; a retry after
 * a short pause (or the provider's Retry-After) usually lands. Guardrails
 * keep it latency-honest: slow failures (attempt already consumed >20s
 * of the 120s watchdog budget) and Retry-After demands beyond the 5s cap
 * skip the retry entirely and fall through to failover/failure.
 */
export const SAME_HOST_RETRY_DELAY_MS = 800;
export const SAME_HOST_RETRY_MAX_DELAY_MS = 5000;
export const SAME_HOST_RETRY_FAST_FAIL_MS = 20000;

/** Parse a Retry-After header (delta-seconds or HTTP-date) to ms. */
export function parseRetryAfterMs(value, nowMs = Date.now()) {
  if (value === null || value === undefined) return null;
  const text = String(value).trim();
  if (!text) return null;
  const seconds = Number(text);
  if (Number.isFinite(seconds)) return Math.max(0, Math.round(seconds * 1000));
  const dateMs = Date.parse(text);
  if (Number.isFinite(dateMs)) return Math.max(0, dateMs - nowMs);
  return null;
}

/**
 * Delay before the single same-host retry, or null to skip it.
 * `elapsedMs` is how long the first attempt already took.
 */
export function sameHostRetryDelayMs({ elapsedMs = 0, retryAfterMs = null } = {}) {
  if (elapsedMs > SAME_HOST_RETRY_FAST_FAIL_MS) return null;
  if (retryAfterMs !== null && retryAfterMs !== undefined) {
    return retryAfterMs <= SAME_HOST_RETRY_MAX_DELAY_MS ? Math.max(0, retryAfterMs) : null;
  }
  return SAME_HOST_RETRY_DELAY_MS;
}

/** Status-first transient classification for a failed completion result. */
export function isTransientProviderFailure(result) {
  if (!result || typeof result !== 'object') return false;
  if (typeof result.status === 'number') return isTransientProviderStatus(result.status);
  return isTransientProviderError(result.error);
}

export function transientStatusMessage(status) {
  if (status === 429) {
    return 'انتهت حصة الذكاء الاصطناعي مؤقتاً (429) — انتظر دقيقة ثم قل "تابع". الدفعات الجارية محفوظة وتُستأنف من حيث توقفت.';
  }
  if (isTransientProviderStatus(status)) {
    return `مزود الذكاء الاصطناعي مثقل حالياً (${status}) — انتظر قليلاً ثم أعد المحاولة. لا شيء نُفِّذ أو فُقد.`;
  }
  return null;
}

/**
 * Reasoning-class model detection (Phase-25): OpenAI o-series and gpt-5
 * family reject the legacy `max_tokens` parameter (they require
 * `max_completion_tokens`) and reject a non-default `temperature`.
 * Sending the classic shape to them 400s on every call — the shared body
 * builder below adapts per model instead of per provider.
 */
export function isReasoningModel(model) {
  const m = String(model || '').trim().toLowerCase();
  if (!m) return false;
  const bare = m.includes('/') ? m.slice(m.lastIndexOf('/') + 1) : m;
  return /^o\d/.test(bare) || /^gpt-5/.test(bare);
}

/**
 * THE shared chat-completions body builder (both transports).
 *
 * Legacy shape (gpt-4o/Gemini/Groq/Ollama/OpenRouter chat): max_tokens +
 * temperature as given. Reasoning shape (o-series / gpt-5): max_completion_tokens
 * and NO temperature (the API rejects non-default values there), plus
 * reasoning_effort passthrough when the caller supplies one. Streaming
 * adds stream/stream_options ONLY when the preset supports it (some
 * OpenAI-compatible gateways 400 on unknown stream_options).
 *
 * options: { model, messages, tools?, temperature?, maxTokens?,
 *   reasoningEffort?, stream?, supportsStreamOptions?, baseUrl?,
 *   promptCache?, promptCacheKey? }
 *
 * Prompt caching (Phase-1) is endpoint-gated by resolvePromptCacheMode:
 * only known Anthropic/OpenRouter/OpenAI hosts receive cache fields, so
 * arbitrary custom gateways keep the plain body byte-for-byte.
 */
/**
 * Provider-aware default model (Phase-25): the OLD fallback chain ended
 * in the global Gemini DEFAULT_MODEL on EVERY host, so an empty model
 * field paired an OpenAI key with a Gemini name and 404'd. Resolution
 * order: explicit model → provider's catalog default (by baseUrl host) →
 * the supplied global default (only correct for the Gemini host itself).
 * `presetDefaults` is injected by each transport (its preset table) so
 * this stays a single implementation with per-transport tables.
 */
export function resolveDefaultModel({ model, baseUrl, presetDefaults, globalDefault }) {
  const explicit = (model || '').trim();
  if (explicit) return explicit;
  let host = '';
  try { host = new URL(baseUrl || '').hostname.toLowerCase(); } catch { /* keep '' */ }
  const byHost = presetDefaults && host ? presetDefaults[host] : undefined;
  return byHost || globalDefault || '';
}

// NOTE (2026-12-13): the Phase-25 ghostModelFamily name gate was REMOVED —
// model choice is fully free-form now; the provider's own test ping is the
// only validator. (extractModelIds below stays: it powers the optional
// live-catalog datalist suggestions, never a restriction.)

/**
 * Normalize a provider's GET /models payload into a flat id list
 * (Phase-25 live catalog). OpenAI/Groq/OpenRouter/Ollama/Gemini-openai
 * all answer { data: [{ id }] }; some gateways answer a bare array or
 * { models: [...] } — accept all three shapes, dedupe, cap at 500.
 */
export function extractModelIds(payload) {
  if (!payload || typeof payload !== 'object') return [];
  const list = Array.isArray(payload) ? payload : (Array.isArray(payload.data) ? payload.data : (Array.isArray(payload.models) ? payload.models : []));
  const ids = [];
  for (const m of list) {
    const id = typeof m === 'string' ? m : (m && typeof m.id === 'string' ? m.id : '');
    if (id && !ids.includes(id)) ids.push(id);
    if (ids.length >= 500) break;
  }
  return ids;
}

/**
 * Prompt-cache boundary shared with the renderer's system prompt.
 *
 * Phase-1: buildSystemPrompt puts every stable instruction block FIRST and
 * the per-request context (company/VAT/date/user, task ledger, pinned
 * facts, triggered skills) AFTER this boundary. Providers cache by exact
 * prefix, so a dynamic date at character 200 used to invalidate the entire
 * ~22K-char system prompt on every turn. The boundary lets the body builder
 * below mark exactly the stable prefix for explicit caching dialects while
 * leaving the dynamic tail uncached — and lets implicit-cache providers
 * (OpenAI/Gemini/DeepSeek) reuse the longest unchanged prefix naturally.
 */
export const PROMPT_CACHE_BOUNDARY = '\n\n--- السياق الديناميكي الحالي ---\n';

/**
 * Below this many characters a cache breakpoint is not worth the write cost
 * (provider minimums are ~512–4,096 tokens depending on model).
 */
export const PROMPT_CACHE_MIN_CHARS = 2048;

function promptCacheHost(baseUrl) {
  try {
    return new URL(String(baseUrl || '')).hostname.toLowerCase();
  } catch {
    return '';
  }
}

/**
 * Resolve the explicit prompt-caching dialect for an endpoint, or null when
 * the endpoint should get the plain body (the safe default for arbitrary
 * custom gateways, which may 400 on unknown fields).
 *
 * - 'anthropic-control': Anthropic's OpenAI-compatibility endpoint and
 *   OpenRouter. OpenRouter also translates `cache_control` to
 *   `prompt_cache_breakpoint` for OpenAI models and uses it natively for
 *   Anthropic/Gemini/Alibaba, so one dialect covers the router.
 * - 'openai-key': OpenAI direct. Caching is automatic there; a stable
 *   prompt_cache_key only steers routing toward the warm machine.
 *
 * `promptCache: false` always disables; an explicit mode string wins;
 * `promptCache: true` still resolves by endpoint (unknown hosts stay plain).
 */
export function resolvePromptCacheMode({ baseUrl, promptCache } = {}) {
  if (promptCache === false) return null;
  if (promptCache === 'anthropic-control' || promptCache === 'openai-key') return promptCache;
  const host = promptCacheHost(baseUrl);
  if (host === 'api.anthropic.com' || host === 'openrouter.ai') return 'anthropic-control';
  if (host === 'api.openai.com') return 'openai-key';
  return null;
}

function stablePromptHash(input) {
  // FNV-1a over UTF-16 code units — routing hint only, never a security hash.
  let h = 0x811c9dc5;
  const s = String(input || '');
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return (h >>> 0).toString(16).padStart(8, '0');
}

function derivePromptCacheKey({ baseUrl, model, messages }) {
  const host = promptCacheHost(baseUrl).replace(/[^a-z0-9.-]+/g, '-') || 'provider';
  const firstSystem = Array.isArray(messages)
    ? messages.find((m) => m && (m.role === 'system' || m.role === 'developer') && typeof m.content === 'string')
    : null;
  const prefix = firstSystem ? firstSystem.content.slice(0, 8192) : '';
  return `maghz-${host}-${stablePromptHash(`${baseUrl || ''}|${model || ''}|${prefix}`)}`.slice(0, 128);
}

function applyAnthropicCacheControl(messages) {
  if (!Array.isArray(messages)) return messages;
  const idx = messages.findIndex(
    (m) => m && (m.role === 'system' || m.role === 'developer') && typeof m.content === 'string',
  );
  if (idx < 0) return messages;
  const content = messages[idx].content;
  const marker = PROMPT_CACHE_BOUNDARY.trim();
  const at = content.indexOf(marker);
  let blocks = null;
  if (at >= 0) {
    const prefix = content.slice(0, at).replace(/\s+$/, '');
    const suffix = content.slice(at).replace(/^\s+/, '');
    if (prefix.length >= PROMPT_CACHE_MIN_CHARS) {
      blocks = [{ type: 'text', text: prefix, cache_control: { type: 'ephemeral' } }];
      if (suffix) blocks.push({ type: 'text', text: suffix });
    }
  } else if (content.length >= PROMPT_CACHE_MIN_CHARS) {
    blocks = [{ type: 'text', text: content, cache_control: { type: 'ephemeral' } }];
  }
  if (!blocks) return messages;
  const next = messages.slice();
  next[idx] = { ...messages[idx], content: blocks };
  return next;
}

export function buildChatCompletionBody(opts) {
  const {
    model, messages, tools,
    temperature, maxTokens,
    reasoningEffort, stream, supportsStreamOptions,
    baseUrl, promptCache, promptCacheKey,
  } = opts || {};
  const cacheMode = resolvePromptCacheMode({ baseUrl, promptCache });
  const body = {
    model,
    messages: cacheMode === 'anthropic-control' ? applyAnthropicCacheControl(messages) : messages,
    ...(tools && tools.length ? { tools, tool_choice: 'auto' } : {}),
  };
  if (cacheMode === 'openai-key') {
    const supplied = typeof promptCacheKey === 'string' ? promptCacheKey.trim().slice(0, 256) : '';
    body.prompt_cache_key = supplied || derivePromptCacheKey({ baseUrl, model, messages });
  }
  if (isReasoningModel(model)) {
    if (maxTokens !== undefined && maxTokens !== null) body.max_completion_tokens = maxTokens;
    if (reasoningEffort) body.reasoning_effort = reasoningEffort;
  } else {
    body.temperature = temperature ?? 0.2;
    body.max_tokens = maxTokens ?? 2048;
  }
  if (stream) {
    body.stream = true;
    if (supportsStreamOptions !== false) body.stream_options = { include_usage: true };
  }
  return body;
}

/**
 * THE shared request-payload gate (Phase-0). Both transports must enforce the
 * SAME limits or the transports silently ship different contracts: Electron
 * main applied these four checks, the PGlite bridge applied NONE — so in
 * browser/PGlite mode a routing regression could push the full 295-tool
 * registry at a provider (which rejects oversized tool lists outright) or
 * maxTokens=1e9 to a paid endpoint. One implementation, called by both.
 *
 * Limits mirror the renderer's own constants:
 *   tools ≤ 128  (the main-process cap; the router advertises ≤48)
 *   temperature in [0,2]  (OpenAI-compatible range)
 *   maxTokens in [1,10240]  (the unified MAX_COMPLETION_TOKENS)
 * Returns an Arabic error string, or null when the payload is acceptable.
 */
export const MAX_TOOLS_PER_CALL = 128;
export const MAX_TOKEN_BUDGET = 10240;
/**
 * Message-count ceiling (2026-12-26): raised from 100 to 2000 — matches the
 * transport guards in electron/aiHandler.js and browserBridge.ts. The old
 * 100 cap rejected legitimate long sessions before any provider limit was
 * approached; real budgeting is the engine's context pruning. Char ceilings
 * live in the transport guards (512K per message role).
 */
export const MAX_MESSAGES_PER_CALL = 2000;

export function validateCallPayload({ messages, tools, temperature, maxTokens }) {
  if (!Array.isArray(messages) || messages.length === 0) return 'messages must be a non-empty array';
  if (messages.length > MAX_MESSAGES_PER_CALL) return `messages must contain at most ${MAX_MESSAGES_PER_CALL} items`;
  if (Array.isArray(tools) && tools.length > MAX_TOOLS_PER_CALL) {
    return `too many tools — ${tools.length} exceeds the ${MAX_TOOLS_PER_CALL} cap`;
  }
  if (temperature !== undefined && temperature !== null
      && (!Number.isFinite(temperature) || temperature < 0 || temperature > 2)) {
    return 'invalid temperature — must be a number in [0, 2]';
  }
  if (maxTokens !== undefined && maxTokens !== null
      && (!Number.isInteger(maxTokens) || maxTokens < 1 || maxTokens > MAX_TOKEN_BUDGET)) {
    return `invalid maxTokens — must be an integer in [1, ${MAX_TOKEN_BUDGET}]`;
  }
  return null;
}

/**
 * Hourly cap from the raw `ai.rate_limit_hour` setting value.
 * '0' (or any value <= 0) DISABLES the limiter — the historic
 * `Number(x) || 120` bug turned '0' into 120. Non-numeric/missing → fallback.
 */
export function providerCallCap(rawValue, fallback = AI_RATE_LIMIT_DEFAULT_HOUR) {
  // Unset (null/undefined/empty) → fallback; explicit '0' → disabled.
  // (Number('') === 0 would otherwise silently disable on an unset row.)
  if (rawValue === null || rawValue === undefined || String(rawValue).trim() === '') return fallback;
  const raw = Number(rawValue);
  if (!Number.isFinite(raw)) return fallback;
  return Math.floor(raw);
}

/**
 * Build the failover plan from resolved configs. Returns null (no failover)
 * when the fallback is unconfigured OR identical to the primary endpoint —
 * retrying the same URL+model is the engine's retry job, not failover's.
 * Key comparison is the caller's job (keys are secret); endpoint equality
 * here covers host+model.
 */
export function buildFailoverPlan(primary, fallback) {
  if (!primary || !primary.baseUrl || !primary.model || !primary.apiKey) return null;
  const baseUrl = (fallback?.baseUrl || '').replace(/\/+$/, '');
  const model = (fallback?.model || '').trim();
  const apiKey = fallback?.apiKey || '';
  if (!baseUrl || !model || !apiKey) return null;
  const sameEndpoint =
    baseUrl.toLowerCase() === primary.baseUrl.replace(/\/+$/, '').toLowerCase() &&
    model === primary.model;
  if (sameEndpoint) return null;
  let host = baseUrl;
  try {
    host = new URL(baseUrl).hostname;
  } catch { /* keep raw */ }
  return { primary, fallback: { baseUrl, model, apiKey, label: host } };
}

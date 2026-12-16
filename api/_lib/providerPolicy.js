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
 *   reasoningEffort?, stream?, supportsStreamOptions? }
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

export function buildChatCompletionBody(opts) {
  const {
    model, messages, tools,
    temperature, maxTokens,
    reasoningEffort, stream, supportsStreamOptions,
  } = opts || {};
  const body = {
    model,
    messages,
    ...(tools && tools.length ? { tools, tool_choice: 'auto' } : {}),
  };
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

export function validateCallPayload({ messages, tools, temperature, maxTokens }) {
  if (!Array.isArray(messages) || messages.length === 0) return 'messages must be a non-empty array';
  if (messages.length > 100) return 'messages must contain at most 100 items';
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

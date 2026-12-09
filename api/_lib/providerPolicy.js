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
  return status === 429 || status === 503 || status === 529;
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

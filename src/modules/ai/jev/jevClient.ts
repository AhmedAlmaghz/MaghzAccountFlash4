/**
 * JEV client singleton — TypeSafe AI System One API.
 *
 * Wraps `@typesafe-ai/sdk` TypeSafeClient with deadline, fallback and
 * PII-free diagnostics. Single client per process; key rotation requires
 * `resetJevClient()`.
 *
 * Design:
 *  - Reads apiKey from JevConfig (DB → env fallback) on first use per company.
 *  - `deadlineOr 2s` on preamble — never hangs the chat.
 *  - On failure returns null → caller falls back to Gemini/toolRouter.
 *  - `dangerouslyAllowBrowser: true` — the key is already per-company and
 *    guarded by RBAC; browser mode is an explicit user choice (ai.browser_disabled kill-switch).
 */

import { TypeSafeClient } from '@typesafe-ai/sdk';
import type { Questions, SystemOneResult } from '@typesafe-ai/sdk';
import { isManaged } from '@/core/runtime/appMode';
import { deadlineOr } from '../engine/deadline';
import { getJevConfig, JEV_DEFAULT_BASE_URL, JEV_DEFAULT_MODEL, type JevConfig } from './jevConfig';
import { recordJevError, recordJevTransport } from './jevMetrics';

let jevClient: TypeSafeClient | null = null;
let jevClientKey: string | null = null;
let jevClientBaseUrl: string | null = null;

export function resetJevClient(): void {
  jevClient = null;
  jevClientKey = null;
  jevClientBaseUrl = null;
}

/**
 * Resolved JEV credentials for a company (enabled-gated). The plaintext key
 * is needed both by the direct SDK path (browser) and the main-process proxy
 * path (Electron) — the main process cannot open the browser device-vault
 * envelope, so the renderer supplies its own decrypted key per call (same
 * trust precedent as the ai:test-connection typed-key path).
 */
export async function getJevResolvedConfig(companyId: string): Promise<{ apiKey: string; baseUrl: string; model: string } | null> {
  let config: JevConfig | null;
  try {
    config = await getJevConfig(companyId);
  } catch {
    return null;
  }
  if (!config.enabled || !config.apiKey) return null;
  return {
    apiKey: config.apiKey,
    baseUrl: config.baseUrl || JEV_DEFAULT_BASE_URL,
    model: config.model || JEV_DEFAULT_MODEL,
  };
}

/**
 * Get or create the TypeSafe client for the current company.
 * Returns null when JEV is disabled or no key is configured (degraded).
 */
export async function getJevClient(companyId: string): Promise<TypeSafeClient | null> {
  const resolved = await getJevResolvedConfig(companyId);
  if (!resolved) return null;

  const key = resolved.apiKey;
  const baseUrl = resolved.baseUrl;
  const model = resolved.model;

  // Reuse if same key+baseUrl
  if (jevClient && jevClientKey === key && jevClientBaseUrl === baseUrl) return jevClient;

  try {
    jevClient = new TypeSafeClient({
      apiKey: key,
      baseURL: baseUrl,
      defaultModel: model,
      timeout: 8000,
      dangerouslyAllowBrowser: true,
      logLevel: 'warn',
    });
    jevClientKey = key;
    jevClientBaseUrl = baseUrl;
    return jevClient;
  } catch (e) {
    console.warn('[jev] failed to create TypeSafeClient', e);
    return null;
  }
}

/**
 * Call JEV systemOne with deadline and graceful fallback.
 * Returns null on any failure (timeout, auth, rate-limit, network) — caller
 * must fall back to the existing Gemini/toolRouter path.
 */
export async function jevSystemOne<Q extends Questions>(
  companyId: string,
  request: { state: unknown; questions: Q; model?: string },
  opts?: { timeoutMs?: number; label?: string; keyOverride?: string },
): Promise<SystemOneResult<Q> | null> {
  // keyOverride (test-before-save button): use the typed key with stored
  // baseUrl/model, bypassing the enabled gate — never persisted here.
  // Managed hosting ignores it: the relay accepts only the session JWT.
  const managed = isManaged();
  const keyOverride = managed ? undefined : opts?.keyOverride?.trim();
  let resolved: { apiKey: string; baseUrl: string; model: string } | null = null;
  if (keyOverride) {
    let baseUrl = JEV_DEFAULT_BASE_URL;
    let model = JEV_DEFAULT_MODEL;
    try {
      const cfg = await getJevConfig(companyId);
      baseUrl = cfg.baseUrl || baseUrl;
      model = cfg.model || model;
    } catch { /* defaults stand */ }
    resolved = { apiKey: keyOverride, baseUrl, model };
  } else {
    resolved = await getJevResolvedConfig(companyId);
  }
  if (!resolved) return null;

  const timeoutMs = opts?.timeoutMs ?? 2000;
  const label = opts?.label ?? 'jev-systemOne';
  const model = request.model ?? resolved.model;

  // Path 1 — Electron main-process proxy (no renderer CORS). Preferred
  // whenever the loaded preload exposes it; its verdict is final (a proxy
  // failure would fail direct too, so no double-billing round-trip).
  try {
    const proxy = typeof window !== 'undefined' ? window.electronAI?.jevSystemOne : undefined;
    if (typeof proxy === 'function') {
      recordJevTransport('main-proxy');
      const inner = proxy({
        state: request.state,
        questions: request.questions as unknown as Record<string, unknown>,
        model,
        baseUrl: resolved.baseUrl,
        apiKey: resolved.apiKey,
      });
      inner.catch((e) => recordJevError(label, e));
      const result = await deadlineOr(inner, timeoutMs + 500, null, label);
      if (!result) {
        recordJevError(label, `لا رد خلال ${timeoutMs + 500}ms — تحقق من الشبكة والنموذج (${model})`);
        return null;
      }
      if (!result.success || !result.data) {
        recordJevError(label, result.error ?? 'JEV proxy returned no data');
        return null;
      }
      return result.data as unknown as SystemOneResult<Q>;
    }
  } catch (e) {
    recordJevError(label, e);
    return null;
  }

  // Path 2 — same-origin relay (Vercel api/jev-systemone in prod, vite
  // plugin in dev). Mandatory for browsers: upstream CORS preflight answers
  // HTTP 400 with no ACAO header, so direct renderer fetch can never work.
  // A static host without the function answers index.html → detected via
  // content-type and skipped to the direct path below.
  try {
    const protocol: string = typeof window !== 'undefined' ? (window.location?.protocol ?? '') : '';
    if (/^https?:$/.test(protocol)) {
      recordJevTransport('relay');
      const ctrl = new AbortController();
      const timer = setTimeout(() => ctrl.abort(), timeoutMs + 500);
      try {
        const r = await fetch('/api/jev-systemone', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            ...(managed ? { 'X-Maghz-Mode': 'managed' } : {}),
          },
          body: JSON.stringify({
            state: request.state,
            questions: request.questions,
            model,
            apiKey: keyOverride || resolved.apiKey,
          }),
          signal: ctrl.signal,
        });
        const ct = r.headers.get('content-type') ?? '';
        if (r.ok && ct.includes('application/json')) {
          const data: unknown = await r.json();
          if (data && typeof data === 'object' && 'answers' in (data as Record<string, unknown>)) {
            return data as unknown as SystemOneResult<Q>;
          }
        }
        if (managed) {
          // Managed hosting: the same-origin relay is the ONLY allowed path.
          // Never fall through to the direct SDK — the platform key lives
          // server-side and the browser holds only the session JWT.
          let serverError = '';
          try {
            const errBody = (await r.json()) as { error?: unknown } | null;
            if (errBody && typeof errBody.error === 'string') serverError = errBody.error;
          } catch { /* non-JSON (static host / proxy) */ }
          recordJevError(label, serverError || `JEV relay rejected (${r.status})`);
          return null;
        }
        // Relay absent or rejected — fall through to direct below.
      } catch (e) {
        recordJevError(label, e);
        if (managed) return null;
      } finally {
        clearTimeout(timer);
      }
    } else if (managed) {
      return null;
    }
  } catch {
    if (managed) return null;
    /* fall through to direct */
  }

  // Path 3 — direct SDK fetch (last resort: CORS-disabled shells, future
  // upstream CORS support). Almost always fails in stock browsers — kept so
  // exotic runtimes are not hard-blocked.
  recordJevTransport('direct');
  // keyOverride (test button): transient client so the typed key is tested,
  // never persisted and never poisoning the singleton.
  const client = keyOverride
    ? new TypeSafeClient({ apiKey: keyOverride, baseURL: resolved.baseUrl, defaultModel: model, timeout: timeoutMs, dangerouslyAllowBrowser: true, logLevel: 'warn' })
    : await getJevClient(companyId);
  if (!client) return null;

  try {
    const inner = (async () => {
      const res = await client.systemOne(
        {
          // SDK EntryType = string | object | array | null — our Record<string,unknown> is object
          state: request.state as unknown as string,
          questions: request.questions,
          ...(request.model ? { model: request.model } : {}),
        } as Parameters<TypeSafeClient['systemOne']>[0],
        { timeout: timeoutMs },
      );
      return res as SystemOneResult<Q>;
    })();
    // Error tap: deadlineOr swallows the loser's rejection, so tap it here
    // to preserve the real cause (401/429/timeout) for diagnostics.
    inner.catch((e) => recordJevError(label, e));
    const result = await deadlineOr<SystemOneResult<Q> | null>(
      inner,
      timeoutMs + 500,
      null,
      label,
    );
    if (result === null) {
      recordJevError(label, `لا رد خلال ${timeoutMs + 500}ms — تحقق من المفتاح والشبكة والنموذج (${request.model ?? 'jev-latest'})`);
    }
    return result;
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    recordJevError(label, e);
    // 401/403 → key misconfigured — log once, don't spam
    if (/401|403|authentication/i.test(msg)) {
      console.warn('[jev] authentication failed — check ai.jev_api_key', msg);
    } else {
      console.warn(`[jev] systemOne failed (${label})`, msg);
    }
    return null;
  }
}

/**
 * Lightweight health check — validates key without consuming chat budget.
 * Uses a minimal Noul question; ~50 input tokens.
 */
export async function jevHealthCheck(companyId: string): Promise<{ ok: boolean; latencyMs?: number; error?: string; model?: string }> {
  const start = Date.now();
  const res = await jevSystemOne(
    companyId,
    {
      state: 'ping',
      questions: {
        ping: { type: 'noul', instructions: 'Is the state exactly "ping"?' },
      },
    },
    { timeoutMs: 4000, label: 'jev-health' },
  );
  const latencyMs = Date.now() - start;
  if (!res) return { ok: false, latencyMs, error: 'No response (check key / network / rate limit)' };
  return { ok: true, latencyMs, model: res.model };
}

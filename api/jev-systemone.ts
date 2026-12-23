/**
 * Vercel serverless relay: POST /api/jev-systemone
 *
 * Why this exists: api.typesafe.ai answers CORS preflights with HTTP 400 and
 * no Access-Control-Allow-Origin, so NO browser on earth can call it directly
 * (renderer fetch always dies with "Failed to fetch"). Same-origin relay is
 * the only standards-compliant path for pure-web deployments. Electron uses
 * the ai:jev-systemone IPC channel instead; this function is web-only.
 *
 * Contract (mirrors the IPC channel):
 *   request:  { state, questions (1-40), model?, baseUrl?, apiKey }
 *   response: upstream { model, answers, usage } passed through as-is.
 *
 * Security: allowlisted upstream host only (api.typesafe.ai + optional
 * JEV_ALLOWED_HOSTS), key comes per-request over HTTPS and is never stored
 * or logged, 1–40 questions cap, ~20s upstream timeout.
 *
 * Managed mode (APP_MODE=managed): the client sends its relay session JWT
 * in `apiKey`; the handler verifies it, checks the tenant's `features.jev`
 * flag, authorizes/commits spend against the platform wallet and calls
 * upstream with JEV_PLATFORM_KEY. The client never sees the platform key.
 */
import { randomUUID } from 'node:crypto';
import { createManagedRuntime, headerValue } from './_lib/managed/runtime.js';
import { verifyRelayToken } from './_lib/relayAuth.js';
import { hasPermission } from './_lib/relayGuard.js';

const managedRuntime = createManagedRuntime({ env: process.env });

const UPSTREAM_HOSTS = new Set([
  'api.typesafe.ai',
  ...(process.env.JEV_ALLOWED_HOSTS || '')
    .split(',')
    .map((h) => h.trim().toLowerCase())
    .filter(Boolean),
]);

const MAX_QUESTIONS = 40;
const UPSTREAM_TIMEOUT_MS = 20000;
// Phase-0 hardening: body-size cap + per-IP rate limit (best-effort in a
// serverless instance; the same-origin gate below is the primary control).
const MAX_BODY_CHARS = 262_144;
const RATE_LIMIT_PER_MINUTE = 60;
const ipCallLog = new Map<string, number[]>();

function rateLimited(ip: string): boolean {
  const now = Date.now();
  const cutoff = now - 60_000;
  const log = (ipCallLog.get(ip) || []).filter((t) => t > cutoff);
  if (log.length >= RATE_LIMIT_PER_MINUTE) {
    ipCallLog.set(ip, log);
    return true;
  }
  log.push(now);
  ipCallLog.set(ip, log);
  if (ipCallLog.size > 1000) {
    const oldest = ipCallLog.keys().next().value;
    if (oldest !== undefined) ipCallLog.delete(oldest);
  }
  return false;
}

type JsonRecord = Record<string, unknown>;

function json(res: { status: (c: number) => unknown; json: (b: unknown) => unknown }, code: number, body: unknown): void {
  (res.status(code) as { json: (b: unknown) => unknown }).json(body);
}

export default async function handler(
  req: { method?: string; body?: unknown; headers?: Record<string, string | string[] | undefined> },
  res: { status: (code: number) => { json: (body: unknown) => unknown }; setHeader: (k: string, v: string) => void },
): Promise<void> {
  // Phase-0: NO wildcard CORS. This relay exists for same-origin browser
  // calls only — reflect the Origin solely when it matches our own Host
  // (same-site), otherwise refuse. A foreign website can no longer use
  // this deployment as a free proxy to TypeSafe.
  const hostHeader = String(req.headers?.host || '');
  const originHeader = String(req.headers?.origin || '');
  let sameOrigin = false;
  if (originHeader) {
    try {
      sameOrigin = new URL(originHeader).host === hostHeader;
    } catch { /* malformed Origin → refuse below */ }
  } else {
    sameOrigin = true; // non-browser caller (no Origin): rate limit + key still apply
  }
  if (!sameOrigin) {
    json(res, 403, { success: false, error: 'cross-origin relay use not allowed' });
    return;
  }
  res.setHeader('Access-Control-Allow-Origin', originHeader || hostHeader);
  res.setHeader('Vary', 'Origin');
  res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
  if (req.method === 'OPTIONS') {
    res.status(200).json({});
    return;
  }
  if (req.method !== 'POST') {
    json(res, 405, { success: false, error: 'POST only' });
    return;
  }
  const forwardedFor = String(req.headers?.['x-forwarded-for'] || '').split(',')[0].trim();
  const clientIp = forwardedFor || String(req.headers?.['x-real-ip'] || 'unknown');
  if (rateLimited(clientIp)) {
    json(res, 429, { success: false, error: 'rate limit exceeded — slow down' });
    return;
  }
  const body = (req.body ?? {}) as JsonRecord;
  try {
    if (JSON.stringify(body).length > MAX_BODY_CHARS) {
      json(res, 413, { success: false, error: 'request body too large' });
      return;
    }
  } catch { /* circular/unserializable — upstream validation will reject */ }
  const { state, questions } = body as { state?: unknown; questions?: Record<string, unknown> };
  const model = typeof body.model === 'string' && body.model.length > 0 && body.model.length <= 80
    ? body.model
    : 'jev-latest';
  const clientApiKey = typeof body.apiKey === 'string' && body.apiKey.trim() ? body.apiKey.trim() : '';
  const managed = managedRuntime.enabled;
  const baseUrl = managed
    ? 'https://api.typesafe.ai'
    : (typeof body.baseUrl === 'string' && body.baseUrl.trim() ? body.baseUrl.trim() : 'https://api.typesafe.ai');

  if (!state || typeof questions !== 'object' || questions === null) {
    json(res, 400, { success: false, error: 'state and questions are required' });
    return;
  }
  const qids = Object.keys(questions);
  if (qids.length === 0 || qids.length > MAX_QUESTIONS) {
    json(res, 400, { success: false, error: `questions must list 1-${MAX_QUESTIONS} items` });
    return;
  }

  let apiKey = clientApiKey;
  let managedRun: { requestId: string; reservationId: string | null; tenantId: string } | null = null;
  if (managed) {
    if (managedRuntime.misconfigured) {
      json(res, 503, { success: false, error: 'managed mode is not configured' });
      return;
    }
    const ctx = await managedRuntime.resolveHost(headerValue(req.headers, 'host'));
    if (!ctx.ok) {
      json(res, ctx.status || 503, { success: false, error: ctx.error || 'platform unavailable' });
      return;
    }
    const st = ctx.tenant && ctx.tenant.status;
    if (st === 'suspended' || st === 'archived' || st === 'provisioning') {
      json(res, 403, { success: false, error: 'JEV is not available for this tenant status' });
      return;
    }
    if (!(ctx.features && ctx.features.jev === true)) {
      json(res, 403, { success: false, error: 'JEV is not enabled for this tenant' });
      return;
    }
    const checked = verifyRelayToken(clientApiKey, ctx.dbUrl, process.env, Date.now());
    if (!checked.ok) {
      json(res, 401, { success: false, error: 'session expired' });
      return;
    }
    if (!hasPermission(checked.session, 'ai.use')) {
      json(res, 403, { success: false, error: 'forbidden' });
      return;
    }
    const platformKey = String(process.env.JEV_PLATFORM_KEY || process.env.TYPESAFE_API_KEY || '').trim();
    if (!platformKey) {
      json(res, 503, { success: false, error: 'JEV is not configured on this platform' });
      return;
    }
    apiKey = platformKey;
    const requestId = randomUUID();
    let estTokens = 1;
    try { estTokens = Math.max(1, Math.ceil(JSON.stringify({ state, questions }).length / 4)); } catch { /* keep 1 */ }
    const authz = await managedRuntime.platform!.aiAuthorize({
      tenantId: ctx.tenant.id,
      userId: checked.session.user.id,
      companyId: checked.session.user.companyId,
      model,
      estTokens,
      requestId,
      product: 'jev',
    });
    if (!authz || !authz.ok) {
      json(res, authz && authz.status === 402 ? 402 : 503, { success: false, error: authz && authz.status === 402 ? 'quota exceeded' : 'platform unavailable' });
      return;
    }
    if (authz.data && authz.data.allowed === false) {
      json(res, 402, { success: false, error: 'quota exceeded' });
      return;
    }
    managedRun = {
      requestId,
      reservationId: authz.data && authz.data.reservationId ? String(authz.data.reservationId) : null,
      tenantId: ctx.tenant.id,
    };
  }

  if (!apiKey) {
    json(res, 400, { success: false, error: 'apiKey is required' });
    return;
  }
  let host = '';
  try {
    const parsed = new URL(baseUrl.replace(/\/+$/, ''));
    host = parsed.hostname.toLowerCase();
    // HTTPS-only upstream: the Bearer key must never travel in cleartext
    // on a downgraded http:// URL (allowlisted host or not).
    if (parsed.protocol !== 'https:') {
      json(res, 403, { success: false, error: 'upstream must use HTTPS' });
      return;
    }
  } catch {
    json(res, 400, { success: false, error: 'invalid baseUrl' });
    return;
  }
  if (!UPSTREAM_HOSTS.has(host)) {
    json(res, 403, { success: false, error: 'upstream host not allowed' });
    return;
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), UPSTREAM_TIMEOUT_MS);

  const commitManaged = async (failed: boolean, data: unknown): Promise<void> => {
    if (!managed || !managedRun || !managedRuntime.platform) return;
    const usageRaw = data && typeof data === 'object'
      ? (data as { usage?: { input_tokens?: unknown; output_tokens?: unknown } }).usage
      : null;
    const promptTokens = Number(usageRaw?.input_tokens ?? 0) || 0;
    const completionTokens = Number(usageRaw?.output_tokens ?? 0) || 0;
    await managedRuntime.platform.aiCommit({
      reservationId: managedRun.reservationId,
      requestId: managedRun.requestId,
      tenantId: managedRun.tenantId,
      failed,
      usage: failed ? null : { promptTokens, completionTokens, totalTokens: promptTokens + completionTokens, model },
      model,
    }).catch(() => null);
  };

  try {
    const upstream = await fetch(`${baseUrl.replace(/\/+$/, '')}/v1/systemone`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${apiKey}` },
      body: JSON.stringify({ state, questions, model }),
      signal: controller.signal,
    });
    const text = await upstream.text();
    let data: unknown = null;
    try { data = text ? JSON.parse(text) : null; } catch { /* non-JSON */ }
    if (!upstream.ok) {
      await commitManaged(true, null);
      const msg = (data as { error?: { message?: string }; message?: string } | null)?.error?.message
        ?? (data as { message?: string } | null)?.message
        ?? text?.slice(0, 300)
        ?? `HTTP ${upstream.status}`;
      json(res, upstream.status === 429 ? 429 : 502, { success: false, error: `JEV provider error (${upstream.status}): ${msg}` });
      return;
    }
    await commitManaged(false, data);
    json(res, 200, data);
  } catch (err) {
    await commitManaged(true, null);
    const msg = err instanceof Error ? err.message : String(err);
    json(res, 504, { success: false, error: /abort/i.test(msg) ? 'انتهت مهلة الاتصال بـ JEV (timeout)' : `تعذر الاتصال بـ JEV: ${msg}` });
  } finally {
    clearTimeout(timer);
  }
}

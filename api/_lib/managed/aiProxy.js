/**
 * Managed AI proxy — OpenAI-compatible `/api/ai/*` in front of Vercel AI
 * Gateway.
 *
 * The web client keeps speaking the same OpenAI dialect it already speaks
 * (browserBridge points its baseUrl at `${origin}/api/ai` and sends the
 * relay session JWT as the bearer token). This proxy:
 *   1. authenticates the session (relay JWT bound to the tenant database),
 *   2. resolves the tenant from the Host header and enforces status/feature,
 *   3. validates the requested model against the plan's allow-list and
 *      clamps max_tokens to the plan limit,
 *   4. authorizes spend against the platform wallet before any inference,
 *   5. forwards to AI Gateway with the deployment's OIDC token, streaming
 *      SSE chunks through unchanged,
 *   6. commits actual token usage back to the wallet.
 *
 * No provider key ever reaches the browser. Failures are OpenAI-shaped so
 * the existing client surfaces the message verbatim.
 */

import { randomUUID } from 'node:crypto';
import { verifyRelayToken } from '../relayAuth.js';
import { hasPermission } from '../relayGuard.js';
import { resolveGatewayTarget } from './aiGateway.js';
import { headerValue } from './runtime.js';

const MESSAGES = {
  quota: 'انتهى رصيد الذكاء الاصطناعي لهذه الفترة — قم بترقية الخطة أو شراء رصيد إضافي',
  suspended: 'الاشتراك موقوف مؤقتاً — خدمة الذكاء الاصطناعي غير متاحة حالياً',
  session: 'انتهت الجلسة — يرجى تسجيل الدخول مجدداً',
  platform: 'تعذر التحقق من رصيد الذكاء الاصطناعي — حاول مجدداً بعد قليل',
  gateway: 'خدمة الذكاء الاصطناعي غير متاحة حالياً — حاول مجدداً',
  model: 'النموذج المطلوب غير متاح في خطتك الحالية',
  disabled: 'خدمة الذكاء الاصطناعي غير مفعّلة في خطتك الحالية',
  forbidden: 'لا تملك صلاحية استخدام الذكاء الاصطناعي',
  badRequest: 'طلب غير صالح',
};

function errorBody(code, message, type = 'invalid_request_error') {
  return { error: { message, type, code } };
}

function sendJson(res, status, body) {
  const out = res.status(status);
  if (out && typeof out.json === 'function') {
    out.json(body);
    return;
  }
  if (typeof res.setHeader === 'function') res.setHeader('Content-Type', 'application/json; charset=utf-8');
  if (typeof res.end === 'function') res.end(JSON.stringify(body));
}

function parseBody(req) {
  const raw = req.body;
  if (raw && typeof raw === 'object') return raw;
  if (typeof raw === 'string' && raw.trim()) {
    try {
      const parsed = JSON.parse(raw);
      return parsed && typeof parsed === 'object' ? parsed : null;
    } catch {
      return null;
    }
  }
  return null;
}

function clampTokenBudget(body, limit) {
  const max = Number(limit);
  if (!Number.isFinite(max) || max <= 0) return;
  for (const key of ['max_tokens', 'max_completion_tokens']) {
    if (body[key] !== undefined && body[key] !== null) {
      const value = Number(body[key]);
      if (Number.isFinite(value) && value > max) body[key] = Math.floor(max);
    }
  }
}

function estimateTokens(body) {
  let chars = 0;
  try { chars = JSON.stringify(body.messages || []).length; } catch { chars = 0; }
  const out = Number(body.max_tokens ?? body.max_completion_tokens ?? 1024) || 1024;
  return Math.max(1, Math.ceil(chars / 4) + Math.min(out, 8192));
}

function mapUsage(usage, model) {
  if (!usage || typeof usage !== 'object') return null;
  const prompt = Number(usage.prompt_tokens ?? usage.input_tokens ?? 0) || 0;
  const completion = Number(usage.completion_tokens ?? usage.output_tokens ?? 0) || 0;
  return { promptTokens: prompt, completionTokens: completion, totalTokens: prompt + completion, model };
}

function consumeSse(buffer, state) {
  let idx;
  while ((idx = buffer.indexOf('\n')) >= 0) {
    const line = buffer.slice(0, idx).replace(/\r$/, '');
    buffer = buffer.slice(idx + 1);
    if (!line.startsWith('data:')) continue;
    const payload = line.slice(5).trim();
    if (!payload || payload === '[DONE]') continue;
    try {
      const obj = JSON.parse(payload);
      if (obj && obj.usage && typeof obj.usage === 'object') state.usage = obj.usage;
    } catch { /* non-JSON keepalive */ }
  }
  return buffer;
}

export function createAiProxy({
  runtime,
  env = process.env,
  fetchImpl = globalThis.fetch,
  now = () => Date.now(),
} = {}) {
  async function authenticate(headers) {
    if (!runtime || !runtime.enabled) {
      return { ok: false, status: 404, body: errorBody('not_available', 'AI proxy is only available in managed mode', 'server_error') };
    }
    if (runtime.misconfigured) {
      return { ok: false, status: 503, body: errorBody('platform_unavailable', MESSAGES.platform, 'server_error') };
    }
    const auth = headerValue(headers, 'authorization');
    const token = /^bearer\s+/i.test(auth) ? auth.replace(/^bearer\s+/i, '').trim() : '';
    if (!token) {
      return { ok: false, status: 401, body: errorBody('missing_session', MESSAGES.session, 'authentication_error') };
    }
    const ctx = await runtime.resolveHost(headerValue(headers, 'host'));
    if (!ctx.ok) {
      return { ok: false, status: ctx.status || 503, body: errorBody(ctx.code || 'platform_unavailable', MESSAGES.platform, 'server_error') };
    }
    const status = ctx.tenant && ctx.tenant.status;
    if (status === 'provisioning' || status === 'failed') return { ok: false, status: 423, body: errorBody('tenant_provisioning', MESSAGES.platform, 'server_error') };
    if (status === 'archived') return { ok: false, status: 410, body: errorBody('tenant_archived', MESSAGES.suspended, 'server_error') };
    if (status === 'suspended') return { ok: false, status: 403, body: errorBody('tenant_suspended', MESSAGES.suspended, 'permission_error') };
    if (ctx.features && ctx.features.ai === false) {
      return { ok: false, status: 403, body: errorBody('ai_disabled', MESSAGES.disabled, 'permission_error') };
    }
    const checked = verifyRelayToken(token, ctx.dbUrl, env, now());
    if (!checked.ok) {
      return { ok: false, status: 401, body: errorBody('session_expired', MESSAGES.session, 'authentication_error') };
    }
    if (!hasPermission(checked.session, 'ai.use')) {
      return { ok: false, status: 403, body: errorBody('forbidden', MESSAGES.forbidden, 'permission_error') };
    }
    return { ok: true, ctx, session: checked.session };
  }

  function allowedModels(ctx) {
    const list = ctx && ctx.ai && Array.isArray(ctx.ai.models) ? ctx.ai.models : [];
    return list.filter((m) => typeof m === 'string' && m.trim()).map((m) => m.trim());
  }

  async function commit(payload) {
    if (!runtime || !runtime.platform) return null;
    try {
      const r = await runtime.platform.aiCommit(payload);
      return r && r.ok && r.data ? r.data : null;
    } catch {
      return null;
    }
  }

  async function handleModels(req, res) {
    const method = String(req.method || 'GET').toUpperCase();
    if (method !== 'GET') {
      res.setHeader('Allow', 'GET');
      sendJson(res, 405, errorBody('method_not_allowed', 'GET only'));
      return;
    }
    res.setHeader('Cache-Control', 'no-store, max-age=0');
    const auth = await authenticate(req.headers || {});
    if (!auth.ok) {
      sendJson(res, auth.status, auth.body);
      return;
    }
    const models = allowedModels(auth.ctx);
    if (models.length === 0) {
      sendJson(res, 503, errorBody('ai_not_configured', MESSAGES.disabled, 'server_error'));
      return;
    }
    sendJson(res, 200, {
      object: 'list',
      data: models.map((id) => ({ id, object: 'model', owned_by: 'maghz' })),
    });
  }

  async function handleChat(req, res) {
    const method = String(req.method || 'POST').toUpperCase();
    if (method !== 'POST') {
      res.setHeader('Allow', 'POST');
      sendJson(res, 405, errorBody('method_not_allowed', 'POST only'));
      return;
    }
    res.setHeader('Cache-Control', 'no-store, max-age=0');
    const auth = await authenticate(req.headers || {});
    if (!auth.ok) {
      sendJson(res, auth.status, auth.body);
      return;
    }
    const body = parseBody(req);
    if (!body || typeof body !== 'object' || !Array.isArray(body.messages) || typeof body.model !== 'string' || !body.model.trim()) {
      sendJson(res, 400, errorBody('bad_request', MESSAGES.badRequest));
      return;
    }
    const models = allowedModels(auth.ctx);
    if (models.length === 0) {
      sendJson(res, 503, errorBody('ai_not_configured', MESSAGES.disabled, 'server_error'));
      return;
    }
    if (!models.includes(body.model)) {
      sendJson(res, 400, errorBody('model_not_allowed', MESSAGES.model));
      return;
    }
    const gateway = resolveGatewayTarget(env);
    if (!gateway.token || typeof fetchImpl !== 'function') {
      sendJson(res, 503, errorBody('ai_gateway_unavailable', MESSAGES.gateway, 'server_error'));
      return;
    }
    clampTokenBudget(body, auth.ctx.limits && auth.ctx.limits.maxTokensPerRequest);

    const requestId = randomUUID();
    let authz;
    try {
      authz = await runtime.platform.aiAuthorize({
        tenantId: auth.ctx.tenant.id,
        userId: auth.session.user.id,
        companyId: auth.session.user.companyId,
        model: body.model,
        estTokens: estimateTokens(body),
        requestId,
        stream: body.stream === true,
      });
    } catch {
      sendJson(res, 503, errorBody('platform_unavailable', MESSAGES.platform, 'server_error'));
      return;
    }
    if (!authz || !authz.ok) {
      const status = authz && authz.status;
      if (status === 402) {
        sendJson(res, 402, errorBody('quota_exceeded', MESSAGES.quota, 'insufficient_quota'));
        return;
      }
      if (status === 403) {
        const msg = authz.data && authz.data.error && authz.data.error.message ? String(authz.data.error.message) : MESSAGES.disabled;
        sendJson(res, 403, errorBody('ai_disabled', msg, 'permission_error'));
        return;
      }
      sendJson(res, 503, errorBody('platform_unavailable', MESSAGES.platform, 'server_error'));
      return;
    }
    if (authz.data && authz.data.allowed === false) {
      sendJson(res, 402, errorBody('quota_exceeded', MESSAGES.quota, 'insufficient_quota'));
      return;
    }
    const reservationId = authz.data && authz.data.reservationId ? String(authz.data.reservationId) : null;
    const remainingBefore = authz.data && typeof authz.data.remainingUsd === 'number' ? authz.data.remainingUsd : null;

    const outBody = { ...body };
    if (outBody.stream === true) {
      outBody.stream_options = { ...(outBody.stream_options && typeof outBody.stream_options === 'object' ? outBody.stream_options : {}), include_usage: true };
    }

    let upstream;
    try {
      upstream = await fetchImpl(`${gateway.baseUrl}/v1/chat/completions`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          accept: outBody.stream === true ? 'text/event-stream' : 'application/json',
          authorization: `Bearer ${gateway.token}`,
        },
        body: JSON.stringify(outBody),
      });
    } catch {
      await commit({ reservationId, requestId, tenantId: auth.ctx.tenant.id, failed: true, usage: null, model: body.model });
      sendJson(res, 503, errorBody('gateway_unavailable', MESSAGES.gateway, 'server_error'));
      return;
    }

    const contentType = (upstream.headers && typeof upstream.headers.get === 'function' && upstream.headers.get('content-type')) || '';
    if (!upstream.ok) {
      const text = await upstream.text().catch(() => '');
      await commit({ reservationId, requestId, tenantId: auth.ctx.tenant.id, failed: true, usage: null, model: body.model });
      let parsed = null;
      try { parsed = text ? JSON.parse(text) : null; } catch { parsed = null; }
      const message = (parsed && parsed.error && parsed.error.message) || text.slice(0, 300) || MESSAGES.gateway;
      const status = upstream.status === 429 ? 429 : upstream.status === 402 ? 402 : 502;
      sendJson(res, status, errorBody('gateway_error', String(message), 'server_error'));
      return;
    }

    const isStream = body.stream === true || /text\/event-stream/i.test(contentType);
    if (isStream) {
      res.status(upstream.status || 200);
      res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
      res.setHeader('Cache-Control', 'no-cache, no-transform');
      res.setHeader('X-Accel-Buffering', 'no');
      if (remainingBefore !== null) res.setHeader('X-Maghz-Ai-Remaining-Usd', String(remainingBefore));

      const state = { usage: null };
      let sseBuf = '';
      const decoder = new TextDecoder();
      try {
        if (upstream.body && typeof upstream.body.getReader === 'function') {
          const reader = upstream.body.getReader();
          for (;;) {
            const { done, value } = await reader.read();
            if (done) break;
            const bytes = value instanceof Uint8Array ? value : new Uint8Array(value);
            sseBuf = consumeSse(sseBuf + decoder.decode(bytes, { stream: true }), state);
            if (typeof res.write === 'function') res.write(Buffer.from(bytes));
          }
          sseBuf = consumeSse(sseBuf + decoder.decode(), state);
        } else {
          const text = await upstream.text();
          sseBuf = consumeSse(`${text}\n`, state);
          if (typeof res.write === 'function') res.write(text);
        }
      } catch {
        /* client disconnected mid-stream — still commit whatever usage we saw */
      }
      await commit({
        reservationId,
        requestId,
        tenantId: auth.ctx.tenant.id,
        failed: false,
        usage: mapUsage(state.usage, body.model),
        model: body.model,
      });
      if (typeof res.end === 'function') res.end();
      return;
    }

    let data = null;
    try {
      const text = await upstream.text();
      data = text ? JSON.parse(text) : null;
    } catch {
      data = null;
    }
    if (!data || typeof data !== 'object') {
      await commit({ reservationId, requestId, tenantId: auth.ctx.tenant.id, failed: true, usage: null, model: body.model });
      sendJson(res, 502, errorBody('gateway_bad_response', MESSAGES.gateway, 'server_error'));
      return;
    }
    const result = await commit({
      reservationId,
      requestId,
      tenantId: auth.ctx.tenant.id,
      failed: false,
      usage: mapUsage(data.usage, body.model),
      model: body.model,
    });
    const remaining = result && typeof result.remainingUsd === 'number' ? result.remainingUsd : remainingBefore;
    if (remaining !== null) res.setHeader('X-Maghz-Ai-Remaining-Usd', String(remaining));
    sendJson(res, 200, data);
  }

  return { authenticate, handleModels, handleChat };
}

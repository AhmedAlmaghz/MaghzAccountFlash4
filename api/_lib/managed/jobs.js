/**
 * Managed background jobs — `/api/jobs` (Phase D, opt-in).
 *
 * Heavy or long-running work (bulk Excel import, long AI batches, scheduled
 * reports) must not run inside a serverless request. The browser asks this
 * endpoint, which authenticates the relay session, checks the tenant status,
 * `features.sandboxJobs` and `limits.sandboxMinutes`, and queues the job on
 * the platform (Vercel Sandbox / Workflow in a real deployment). The
 * platform owns execution and state; this handler only proxies.
 *
 *   POST /api/jobs  { kind, payload?, estMinutes?, requestId? } → 202 { jobId, status }
 *   GET  /api/jobs?jobId=…                                      → 200 { job }
 *
 * The tenant never picks the job's tenant/user/company: those come from the
 * Host-resolved context and the verified relay session. Disabled unless the
 * plan turns on `features.sandboxJobs` (so self-hosted and lower plans keep
 * answering 403 sandbox-disabled).
 */

import { randomUUID } from 'node:crypto';
import { verifyRelayToken } from '../relayAuth.js';
import { hasPermission } from '../relayGuard.js';
import { headerValue } from './runtime.js';

const MAX_BODY_BYTES = 64 * 1024;
const MAX_EST_MINUTES = 240;

/** Job kind → permission the session must hold. */
const JOB_KINDS = {
  'ai-batch': 'ai.use',
  'excel-import': 'inventory.create',
  'report-export': 'reports.export',
};

const EXPORT_DATASET_IDS = new Set(['sales-invoices', 'customers', 'products']);
const IMPORT_ENTITIES = new Set(['products', 'customers']);

function permissionForPayload(kind, payload) {
  if (kind === 'excel-import' && payload && payload.entity === 'customers') return 'sales.create';
  return JOB_KINDS[kind];
}

const MESSAGES = {
  session: 'انتهت الجلسة — يرجى تسجيل الدخول مجدداً',
  platform: 'تعذر الوصول إلى منصة المهام — حاول مجدداً بعد قليل',
  provisioning: 'المساحة قيد التجهيز — حاول مجدداً بعد قليل',
  archived: 'تمت أرشفة المساحة — المهام الخلفية غير متاحة',
  suspended: 'الاشتراك موقوف مؤقتاً — المهام الخلفية غير متاحة حالياً',
  disabled: 'المهام الخلفية غير مفعّلة في خطتك الحالية',
  limit: 'استحقاق دقائق التنفيذ في خطتك لا يغطي هذه المهمة — قم بترقية الخطة',
  forbidden: 'لا تملك صلاحية تشغيل هذه المهمة',
  badRequest: 'طلب غير صالح',
  unknownKind: 'نوع المهمة غير مدعوم',
  notFound: 'المهمة غير موجودة',
};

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

function bodyBytes(req) {
  try {
    const raw = req.body;
    if (typeof raw === 'string') return Buffer.byteLength(raw, 'utf8');
    return Buffer.byteLength(JSON.stringify(raw ?? null), 'utf8');
  } catch {
    return MAX_BODY_BYTES + 1;
  }
}

function errorMessageOf(res) {
  const data = res && res.data;
  if (data && data.error && typeof data.error === 'object' && typeof data.error.message === 'string') return data.error.message;
  if (data && typeof data.error === 'string') return data.error;
  return '';
}

export function createJobsHandler({
  runtime,
  env = process.env,
  now = () => Date.now(),
} = {}) {
  async function authenticate(headers) {
    if (!runtime || !runtime.enabled) {
      return { ok: false, status: 404, body: { success: false, code: 'not-managed', error: 'jobs are only available in managed mode' } };
    }
    if (runtime.misconfigured) {
      return { ok: false, status: 503, body: { success: false, code: 'platform-unavailable', error: MESSAGES.platform } };
    }
    const auth = headerValue(headers, 'authorization');
    const token = /^bearer\s+/i.test(auth) ? auth.replace(/^bearer\s+/i, '').trim() : '';
    if (!token) {
      return { ok: false, status: 401, body: { success: false, code: 'session-required', error: MESSAGES.session } };
    }
    const ctx = await runtime.resolveHost(headerValue(headers, 'host'));
    if (!ctx || !ctx.ok) {
      return {
        ok: false,
        status: (ctx && ctx.status) || 503,
        body: { success: false, code: (ctx && ctx.code) || 'platform-unavailable', error: MESSAGES.platform },
      };
    }
    const status = ctx.tenant && ctx.tenant.status;
    if (status === 'provisioning' || status === 'failed') return { ok: false, status: 423, body: { success: false, code: 'tenant-provisioning', error: MESSAGES.provisioning } };
    if (status === 'archived') return { ok: false, status: 410, body: { success: false, code: 'tenant-archived', error: MESSAGES.archived } };
    if (status === 'suspended') return { ok: false, status: 403, body: { success: false, code: 'tenant-suspended', error: MESSAGES.suspended } };
    if (!(ctx.features && ctx.features.sandboxJobs === true)) {
      return { ok: false, status: 403, body: { success: false, code: 'sandbox-disabled', error: MESSAGES.disabled } };
    }
    const checked = verifyRelayToken(token, ctx.dbUrl, env, now());
    if (!checked.ok) {
      return { ok: false, status: 401, body: { success: false, code: 'session-expired', error: MESSAGES.session } };
    }
    return { ok: true, ctx, session: checked.session };
  }

  async function handleCreate(req, res, auth) {
    const body = parseBody(req);
    if (!body || typeof body !== 'object') {
      sendJson(res, 400, { success: false, code: 'bad-request', error: MESSAGES.badRequest });
      return;
    }
    const kind = typeof body.kind === 'string' ? body.kind.trim() : '';
    if (!JOB_KINDS[kind]) {
      sendJson(res, 400, { success: false, code: 'unknown-job-kind', error: MESSAGES.unknownKind });
      return;
    }
    const payload = body.payload && typeof body.payload === 'object' && !Array.isArray(body.payload) ? body.payload : null;
    if (payload && payload.dataset !== undefined && (typeof payload.dataset !== 'string' || !EXPORT_DATASET_IDS.has(payload.dataset))) {
      sendJson(res, 400, { success: false, code: 'bad-request', error: 'مجموعة البيانات غير مدعومة (المتاح: sales-invoices, customers, products)' });
      return;
    }
    if (kind === 'excel-import' && payload && payload.entity !== undefined && payload.entity !== null) {
      if (typeof payload.entity !== 'string' || !IMPORT_ENTITIES.has(payload.entity)) {
        sendJson(res, 400, { success: false, code: 'bad-request', error: 'نوع كيان الاستيراد غير مدعوم (المتاح: products, customers)' });
        return;
      }
    }
    const permission = permissionForPayload(kind, payload);
    if (!hasPermission(auth.session, permission)) {
      sendJson(res, 403, { success: false, code: 'forbidden', error: MESSAGES.forbidden });
      return;
    }
    const maxMinutes = Number(auth.ctx.limits && auth.ctx.limits.sandboxMinutes) || 0;
    if (maxMinutes <= 0) {
      sendJson(res, 403, {
        success: false, code: 'plan-limit-reached', error: MESSAGES.limit, limit: 'sandboxMinutes', max: 0, current: 0,
      });
      return;
    }
    let estMinutes = 1;
    if (body.estMinutes !== undefined && body.estMinutes !== null) {
      const n = Number(body.estMinutes);
      if (!Number.isFinite(n) || n < 1 || n > MAX_EST_MINUTES) {
        sendJson(res, 400, { success: false, code: 'bad-request', error: MESSAGES.badRequest });
        return;
      }
      estMinutes = Math.ceil(n);
    }
    if (estMinutes > maxMinutes) {
      sendJson(res, 403, {
        success: false, code: 'plan-limit-reached', error: MESSAGES.limit, limit: 'sandboxMinutes', max: maxMinutes, current: estMinutes,
      });
      return;
    }
    const platform = runtime.platform;
    if (!platform || typeof platform.createJob !== 'function') {
      sendJson(res, 503, { success: false, code: 'platform-unavailable', error: MESSAGES.platform });
      return;
    }
    const requestId = typeof body.requestId === 'string' && body.requestId.trim() ? body.requestId.trim().slice(0, 120) : randomUUID();
    let result;
    try {
      result = await platform.createJob({
        tenantId: auth.ctx.tenant.id,
        userId: auth.session.user.id,
        companyId: auth.session.user.companyId,
        kind,
        estMinutes,
        requestId,
        payload: body.payload && typeof body.payload === 'object' ? body.payload : null,
      });
    } catch {
      sendJson(res, 503, { success: false, code: 'platform-unavailable', error: MESSAGES.platform });
      return;
    }
    if (!result || result.status === 0) {
      sendJson(res, 503, { success: false, code: 'platform-unavailable', error: MESSAGES.platform });
      return;
    }
    if (result.ok) {
      const data = result.data || {};
      sendJson(res, 202, {
        success: true,
        jobId: typeof data.jobId === 'string' ? data.jobId : null,
        status: typeof data.status === 'string' ? data.status : 'queued',
      });
      return;
    }
    if (result.status === 402 || result.status === 403) {
      const used = Number(result.data && result.data.usedMinutes);
      const est = Number(result.data && result.data.estMinutes) || estMinutes;
      sendJson(res, 403, {
        success: false, code: 'plan-limit-reached', error: errorMessageOf(result) || MESSAGES.limit, limit: 'sandboxMinutes', max: maxMinutes,
        ...(Number.isFinite(used) ? { current: used + est } : {}),
      });
      return;
    }
    if (result.status === 400 || result.status === 413) {
      sendJson(res, 400, { success: false, code: 'bad-request', error: errorMessageOf(result) || MESSAGES.badRequest });
      return;
    }
    sendJson(res, 503, { success: false, code: 'platform-unavailable', error: MESSAGES.platform });
  }

  async function handleStatus(req, res, auth) {
    let url;
    try {
      url = new URL(req.url || '/api/jobs', 'http://internal');
    } catch {
      sendJson(res, 400, { success: false, code: 'bad-request', error: MESSAGES.badRequest });
      return;
    }
    const jobId = (url.searchParams.get('jobId') || '').trim();
    if (!jobId) {
      sendJson(res, 400, { success: false, code: 'bad-request', error: MESSAGES.badRequest });
      return;
    }
    const platform = runtime.platform;
    if (!platform || typeof platform.getJob !== 'function') {
      sendJson(res, 503, { success: false, code: 'platform-unavailable', error: MESSAGES.platform });
      return;
    }
    let result;
    try {
      result = await platform.getJob({ jobId, tenantId: auth.ctx.tenant.id });
    } catch {
      sendJson(res, 503, { success: false, code: 'platform-unavailable', error: MESSAGES.platform });
      return;
    }
    if (result && result.ok) {
      const job = result.data && result.data.job ? result.data.job : null;
      if (!job || typeof job !== 'object') {
        sendJson(res, 503, { success: false, code: 'platform-unavailable', error: MESSAGES.platform });
        return;
      }
      sendJson(res, 200, { success: true, job });
      return;
    }
    if (result && result.status === 404) {
      sendJson(res, 404, { success: false, code: 'unknown-job', error: MESSAGES.notFound });
      return;
    }
    sendJson(res, 503, { success: false, code: 'platform-unavailable', error: MESSAGES.platform });
  }

  async function handle(req, res) {
    const method = String(req.method || 'GET').toUpperCase();
    if (method !== 'GET' && method !== 'POST') {
      if (typeof res.setHeader === 'function') res.setHeader('Allow', 'GET, POST');
      sendJson(res, 405, { success: false, code: 'method-not-allowed', error: 'GET or POST only' });
      return;
    }
    if (typeof res.setHeader === 'function') res.setHeader('Cache-Control', 'no-store, max-age=0');
    if (method === 'POST' && bodyBytes(req) > MAX_BODY_BYTES) {
      sendJson(res, 413, { success: false, code: 'too-large', error: MESSAGES.badRequest });
      return;
    }
    const auth = await authenticate(req.headers || {});
    if (!auth.ok) {
      sendJson(res, auth.status, auth.body);
      return;
    }
    if (method === 'POST') {
      await handleCreate(req, res, auth);
      return;
    }
    await handleStatus(req, res, auth);
  }

  return { handle, authenticate, JOB_KINDS };
}

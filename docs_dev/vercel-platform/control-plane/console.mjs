/**
 * Operator Console for managed platform plans & subscriptions.
 *
 * - `GET  /console`                     → self-contained RTL Arabic HTML UI
 * - `GET  /console/api/overview`        → plans catalog + sanitized tenant list
 * - `POST /console/api/tenants/:id/plan`    { planId, topUpAiAllowance?, syncLimits?, syncFeatures? }
 * - `POST /console/api/tenants/:id/status`  { action: 'activate'|'suspend'|'extend_trial', trialDays?, trialEndsAt? }
 * - `POST /console/api/tenants/:id/wallet`  { allowanceUsd? | topUpUsd?, periodEnd? }
 * - `POST /console/api/provisioning`        { slug, planId?, companyName?, adminEmail?, adminPassword? }  (enqueue background provisioning)
 * - `POST /console/api/tenants/:id/provision` { planId?, adminEmail?, adminPassword? }                     (resume/retry failed provisioning)
 * - `POST /console/api/tenants/:id/handoff`  {} → mint one-time 120s SSO login URL (`https://<host>/?handoff=...`)
 *
 * Security posture:
 *   - Separate operator credential `CONTROL_PLANE_CONSOLE_TOKEN` (24+ chars),
 *     sent ONLY via `Authorization: Bearer` (never query string, never cookie).
 *     Fail-closed with 503 when the env var is unset — the console API cannot
 *     be enabled accidentally on a default install.
 *   - Constant-time comparison (`timingSafeEqual` on SHA-256 digests).
 *   - No CORS allow headers; cross-origin browser requests cannot read or
 *     authenticate; non-same-origin `Origin` on POST is rejected (403).
 *   - `dbUrl`, provisioning errors and internal secrets are NEVER serialized
 *     to the browser — only a boolean `dbConfigured`.
 *   - Every mutation records `lastAdminChange` on the tenant record and logs
 *     a structured JSON line (no secrets).
 */

import crypto from 'node:crypto';

const MAX_BODY_BYTES = 32 * 1024;
const DAY_MS = 24 * 60 * 60 * 1000;

export const DEFAULT_PLANS = Object.freeze([
  {
    id: 'free-trial',
    name: 'تجريبي مجاني',
    trialDays: 14,
    aiAllowanceUsd: 5,
    limits: { users: 3, companies: 1, branches: 1, maxTokensPerRequest: 4096, sandboxMinutes: 0 },
    features: { ai: true, jev: false, handoffSso: false, resetData: false, sandboxJobs: false },
  },
  {
    id: 'starter',
    name: 'Starter',
    aiAllowanceUsd: 10,
    limits: { users: 5, companies: 1, branches: 2, maxTokensPerRequest: 8192, sandboxMinutes: 30 },
    features: { ai: true, jev: false, handoffSso: true, resetData: false, sandboxJobs: true },
  },
  {
    id: 'pro',
    name: 'Pro',
    aiAllowanceUsd: 50,
    limits: { users: 25, companies: 3, branches: 5, maxTokensPerRequest: 16384, sandboxMinutes: 300 },
    features: { ai: true, jev: true, handoffSso: true, resetData: false, sandboxJobs: true },
  },
  {
    id: 'business',
    name: 'Business',
    dedicated: true,
    aiAllowanceUsd: 150,
    limits: { users: 100, companies: 10, branches: 25, maxTokensPerRequest: 32768, sandboxMinutes: 1500 },
    features: { ai: true, jev: true, handoffSso: true, resetData: false, sandboxJobs: true },
  },
]);

function sha256Hex(s) {
  return crypto.createHash('sha256').update(String(s), 'utf8').digest();
}

function safeEqualToken(a, b) {
  const da = sha256Hex(a);
  const db = sha256Hex(b);
  return crypto.timingSafeEqual(da, db);
}

function periodOf(atMs) {
  return new Date(atMs).toISOString().slice(0, 7);
}

function round2(n) {
  return Math.round((Number(n) || 0) * 100) / 100;
}

function sendJson(res, status, body, extraHeaders = {}) {
  res.statusCode = status;
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  for (const [k, v] of Object.entries(extraHeaders)) res.setHeader(k, v);
  res.end(JSON.stringify(body));
}

async function readJsonBody(req) {
  const chunks = [];
  let total = 0;
  for await (const chunk of req) {
    total += chunk.length;
    if (total > MAX_BODY_BYTES) throw new Error('body_too_large');
    chunks.push(chunk);
  }
  if (!chunks.length) return {};
  try {
    const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function sameOriginOk(req) {
  const origin = req.headers.origin || req.headers.Origin;
  if (!origin) return true; // CLI / server-to-server operator tooling
  const host = req.headers.host || req.headers.Host;
  try {
    return new URL(String(origin)).host === String(host || '');
  } catch {
    return false;
  }
}

export function createConsoleHandler({
  store,
  adminToken = '',
  plans = DEFAULT_PLANS,
  now = () => Date.now(),
  provisioning = null,
  mintHandoffToken = null,
  baseDomain = '',
} = {}) {
  if (!store || typeof store.getTenant !== 'function' || typeof store.updateTenant !== 'function') {
    throw new Error('console requires a control-plane store with getTenant/updateTenant');
  }
  const catalog = (Array.isArray(plans) && plans.length ? plans : DEFAULT_PLANS).map((p) => ({ ...p }));
  const tokenConfigured = typeof adminToken === 'string' && adminToken.trim().length >= 24;
  const expectedToken = tokenConfigured ? adminToken.trim() : '';

  async function sanitizeTenant(t) {
    if (!t || !t.id) return null;
    const w = (await store.getWallet(t.id)) || { allowanceUsd: 0, usedUsd: 0, reservedUsd: 0, periodEnd: null };
    const used = round2(w.usedUsd);
    const allowance = round2(w.allowanceUsd);
    let sandboxUsed = 0;
    if (typeof store.getComputeUsage === 'function') {
      sandboxUsed = Number(await store.getComputeUsage(t.id, periodOf(now()))) || 0;
    }
    const plan = t.plan || {};
    return {
      id: t.id,
      slug: t.slug || '',
      name: t.name || t.slug || t.id,
      status: t.status || 'active',
      readOnly: Boolean(t.readOnly) || t.status === 'suspended',
      domains: Array.isArray(t.domains) ? t.domains : [],
      plan: {
        id: plan.id || 'custom',
        name: plan.name || plan.id || 'custom',
        dedicated: Boolean(plan.dedicated),
        trialEndsAt: plan.trialEndsAt || null,
        renewsAt: plan.renewsAt || null,
      },
      limits: t.limits || {},
      features: t.features || {},
      wallet: {
        allowanceUsd: allowance,
        usedUsd: used,
        reservedUsd: round2(w.reservedUsd),
        remainingUsd: round2(Math.max(0, allowance - used - (Number(w.reservedUsd) || 0))),
        periodEnd: w.periodEnd || null,
      },
      sandbox: {
        usedMinutes: sandboxUsed,
        limitMinutes: Number(t.limits && t.limits.sandboxMinutes) || 0,
      },
      dbConfigured: Boolean(t.dbUrl),
      adminEmail: typeof t.adminEmail === 'string' && t.adminEmail ? t.adminEmail : null,
      adminUsername: typeof t.adminUsername === 'string' && t.adminUsername ? t.adminUsername : 'admin',
      provisioning: t.provisioning && typeof t.provisioning === 'object'
        ? {
            state: typeof t.provisioning.state === 'string' ? t.provisioning.state : 'running',
            currentStep: typeof t.provisioning.currentStep === 'string' ? t.provisioning.currentStep : null,
            failedStep: typeof t.provisioning.failedStep === 'string' ? t.provisioning.failedStep : null,
            completedCount: Array.isArray(t.provisioning.completedSteps) ? t.provisioning.completedSteps.length : 0,
            plannedCount: Array.isArray(t.provisioning.plannedSteps) ? t.provisioning.plannedSteps.length : 0,
          }
        : null,
      lastAdminChange: t.lastAdminChange || null,
    };
  }

  async function listTenantIds() {
    if (typeof store.listTenants === 'function') {
      return (await store.listTenants()).map((t) => t.id);
    }
    const tenants = (await store.inspect()).tenants || {};
    return Object.keys(tenants);
  }

  async function applyPatch(id, patch, action, detail) {
    const at = new Date(now()).toISOString();
    const next = await store.updateTenant(id, { ...patch, lastAdminChange: { action, detail, at } });
    console.log(JSON.stringify({ level: 'info', msg: 'console-admin-change', at, tenantId: id, action, detail }));
    return next ? sanitizeTenant(next) : null;
  }

  async function handle(req, res) {
    const method = String(req.method || 'GET').toUpperCase();
    let url;
    try {
      url = new URL(req.url || '/', 'http://console.local');
    } catch {
      sendJson(res, 400, { ok: false, error: 'bad_url' });
      return true;
    }
    const pathname = url.pathname.replace(/\/+$/, '') || '/';
    if (pathname !== '/console' && !pathname.startsWith('/console/')) return false;

    // HTML shell — public shell only, zero tenant data; API below enforces auth.
    if ((pathname === '/console') && method === 'GET') {
      res.statusCode = 200;
      res.setHeader('Content-Type', 'text/html; charset=utf-8');
      res.setHeader('Cache-Control', 'no-store');
      res.setHeader('X-Content-Type-Options', 'nosniff');
      res.setHeader('Referrer-Policy', 'no-referrer');
      res.setHeader(
        'Content-Security-Policy',
        "default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; connect-src 'self'; img-src 'self' data:; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
      );
      res.end(CONSOLE_HTML);
      return true;
    }

    // All API routes are fail-closed on operator token and never CORS-enabled.
    if (!tokenConfigured) {
      sendJson(res, 503, {
        ok: false,
        error: 'console_disabled',
        message: 'واجهة المشغّل غير مفعّلة — اضبط CONTROL_PLANE_CONSOLE_TOKEN (24 حرفاً على الأقل) في بيئة خدمة المنصة.',
      });
      return true;
    }

    const auth = String(req.headers.authorization || req.headers.Authorization || '');
    const token = /^bearer\s+/i.test(auth) ? auth.replace(/^bearer\s+/i, '').trim() : '';
    if (!token || !safeEqualToken(token, expectedToken)) {
      sendJson(res, 401, { ok: false, error: 'unauthorized' }, { 'WWW-Authenticate': 'Bearer realm="maghz-console"' });
      return true;
    }

    if (method === 'OPTIONS' || method === 'TRACE') {
      sendJson(res, 405, { ok: false, error: 'method_not_allowed' });
      return true;
    }
    if (method === 'POST' && !sameOriginOk(req)) {
      sendJson(res, 403, { ok: false, error: 'cross_origin_forbidden' });
      return true;
    }

    if (pathname === '/console/api/overview' && method === 'GET') {
      const ids = await listTenantIds();
      const tenants = [];
      for (const id of ids) {
        const t = await store.getTenant(id);
        const s = await sanitizeTenant(t);
        if (s) tenants.push(s);
      }
      sendJson(res, 200, {
        ok: true,
        plans: catalog,
        tenants,
        provisioningEnabled: Boolean(provisioning && typeof provisioning.enqueue === 'function'),
        recentProvisionJobs: provisioning && typeof provisioning.listRecent === 'function'
          ? await provisioning.listRecent({ limit: 15 })
          : [],
        generatedAt: new Date(now()).toISOString(),
      });
      return true;
    }

    if (pathname === '/console/api/provisioning' && method === 'POST') {
      if (!provisioning || typeof provisioning.enqueue !== 'function') {
        sendJson(res, 503, { ok: false, error: 'provisioning_disabled' });
        return true;
      }
      let body;
      try {
        body = await readJsonBody(req);
      } catch {
        sendJson(res, 413, { ok: false, error: 'payload_too_large' });
        return true;
      }
      if (!body) {
        sendJson(res, 400, { ok: false, error: 'invalid_json' });
        return true;
      }
      let plan = null;
      if (body.planId !== undefined && body.planId !== '') {
        plan = catalog.find((p) => p.id === String(body.planId));
        if (!plan) {
          sendJson(res, 400, { ok: false, error: 'unknown_plan', message: 'خطة غير معروفة في كتالوج الخطط' });
          return true;
        }
      }
      const result = await provisioning.enqueue({
        slug: body.slug,
        plan,
        companyName: body.companyName || body.name || undefined,
        adminEmail: body.adminEmail || undefined,
        adminPassword: body.adminPassword || undefined,
        region: body.region || undefined,
      });
      const { status, ...rest } = result;
      console.log(JSON.stringify({ level: 'info', msg: 'console-provision-enqueue', at: new Date(now()).toISOString(), slug: rest.slug || null, status: status || 200, ok: Boolean(result.ok) }));
      sendJson(res, status || (result.ok ? 200 : 400), rest);
      return true;
    }

    const m = pathname.match(/^\/console\/api\/tenants\/([^/]+)\/(plan|status|wallet|provision|handoff)$/);
    if (!m || method !== 'POST') {
      sendJson(res, 404, { ok: false, error: 'not_found' });
      return true;
    }
    const tenantId = decodeURIComponent(m[1]);
    const resource = m[2];
    const tenant = await store.getTenant(tenantId);
    if (!tenant) {
      sendJson(res, 404, { ok: false, error: 'unknown_tenant' });
      return true;
    }

    let body;
    try {
      body = await readJsonBody(req);
    } catch {
      sendJson(res, 413, { ok: false, error: 'payload_too_large' });
      return true;
    }
    if (!body) {
      sendJson(res, 400, { ok: false, error: 'invalid_json' });
      return true;
    }

    if (resource === 'provision') {
      if (!provisioning || typeof provisioning.enqueue !== 'function') {
        sendJson(res, 503, { ok: false, error: 'provisioning_disabled' });
        return true;
      }
      let plan = null;
      if (body.planId !== undefined && body.planId !== '') {
        plan = catalog.find((p) => p.id === String(body.planId)) || null;
        if (!plan) {
          sendJson(res, 400, { ok: false, error: 'unknown_plan', message: 'خطة غير معروفة في كتالوج الخطط' });
          return true;
        }
      } else {
        plan = catalog.find((p) => p.id === (tenant.plan && tenant.plan.id)) || null;
      }
      const result = await provisioning.enqueue({
        slug: tenant.slug,
        plan,
        companyName: tenant.name,
        adminEmail: body.adminEmail || undefined,
        adminPassword: body.adminPassword || undefined,
      });
      const { status, ...rest } = result;
      await store.updateTenant(tenantId, { lastAdminChange: { action: 'provision_enqueue', detail: rest.jobId || 'alreadyActive', at: new Date(now()).toISOString() } });
      console.log(JSON.stringify({ level: 'info', msg: 'console-provision-retry', at: new Date(now()).toISOString(), tenantId, status: status || 200 }));
      sendJson(res, status || (result.ok ? 200 : 400), rest);
      return true;
    }

    if (resource === 'handoff') {
      // Mint a short-lived, single-use SSO link to enter a provisioned tenant
      // as its admin — no password leaves the tenant DB or the platform.
      if (typeof mintHandoffToken !== 'function') {
        sendJson(res, 503, { ok: false, error: 'handoff_disabled_on_platform' });
        return true;
      }
      if (tenant.status !== 'active') {
        sendJson(res, 409, { ok: false, error: 'tenant_not_active', message: 'المستأجر ليس نشطاً بعد' });
        return true;
      }
      if (!tenant.features || tenant.features.handoffSso !== true) {
        sendJson(res, 409, { ok: false, error: 'handoff_sso_disabled_for_plan', message: 'خطة هذا المستأجر لا تفعّل الدخول الموحّد (handoffSso)' });
        return true;
      }
      const email = String(body.email || tenant.adminEmail || '').trim().toLowerCase();
      if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
        sendJson(res, 400, { ok: false, error: 'admin_email_required', message: 'بريد المدير غير متوفر أو غير صالح' });
        return true;
      }
      const cleanBase = String(baseDomain || '').trim().toLowerCase().replace(/^\*\./, '').replace(/\.$/, '');
      const host = (Array.isArray(tenant.domains) && tenant.domains[0])
        ? String(tenant.domains[0]).toLowerCase()
        : (cleanBase ? `${String(tenant.slug || tenant.id).toLowerCase()}.${cleanBase}` : String(tenant.slug || tenant.id).toLowerCase());
      const proto = cleanBase.endsWith('.local') || cleanBase === 'localhost' || cleanBase.startsWith('127.') ? 'http' : 'https';
      const ttlMs = 120_000;
      const token = await mintHandoffToken({ tenantId: tenant.id, email, ttlMs });
      await store.updateTenant(tenantId, {
        lastAdminChange: { action: 'mint_handoff_link', detail: email, at: new Date(now()).toISOString() },
      });
      console.log(JSON.stringify({ level: 'info', msg: 'console-mint-handoff', at: new Date(now()).toISOString(), tenantId, ok: true }));
      sendJson(res, 200, {
        ok: true,
        url: `${proto}://${host}/?handoff=${encodeURIComponent(String(token))}`,
        email,
        expiresInSec: Math.round(ttlMs / 1000),
      });
      return true;
    }

    if (resource === 'plan') {
      const planId = typeof body.planId === 'string' ? body.planId.trim() : '';
      const plan = catalog.find((p) => p.id === planId);
      if (!plan) {
        sendJson(res, 400, { ok: false, error: 'unknown_plan', message: 'خطة غير معروفة في كتالوج الخطط' });
        return true;
      }
      const prevPlan = (tenant.plan && tenant.plan.id) || 'none';
      const trialEndsAt = plan.trialDays
        ? new Date(now() + Number(plan.trialDays) * DAY_MS).toISOString()
        : ((tenant.plan && tenant.plan.trialEndsAt) || null);
      const patch = {
        plan: {
          ...(tenant.plan || {}),
          id: plan.id,
          name: plan.name || plan.id,
          dedicated: Boolean(plan.dedicated),
          trialEndsAt,
        },
      };
      if (body.syncLimits !== false) patch.limits = structuredClone(plan.limits || {});
      if (body.syncFeatures !== false) patch.features = structuredClone(plan.features || {});
      if (body.topUpAiAllowance === true) {
        const w = (await store.getWallet(tenantId)) || { allowanceUsd: 0, usedUsd: 0, periodEnd: null };
        patch.wallet = {
          allowanceUsd: Number(plan.aiAllowanceUsd) || 0,
          usedUsd: Number(w.usedUsd) || 0,
          periodEnd: w.periodEnd ?? null,
        };
      }
      // Plan changes never silently lift a suspension.
      const updated = await applyPatch(tenantId, patch, 'plan_change', `${prevPlan} → ${planId}`);
      sendJson(res, 200, { ok: true, tenant: updated });
      return true;
    }

    if (resource === 'status') {
      const action = String(body.action || '');
      if (action === 'activate') {
        const updated = await applyPatch(tenantId, { status: 'active', readOnly: false }, 'status', 'active');
        sendJson(res, 200, { ok: true, tenant: updated });
        return true;
      }
      if (action === 'suspend') {
        const updated = await applyPatch(tenantId, { status: 'suspended', readOnly: true }, 'status', 'suspended');
        sendJson(res, 200, { ok: true, tenant: updated });
        return true;
      }
      if (action === 'extend_trial') {
        let endsAt = null;
        if (body.trialEndsAt !== undefined && body.trialEndsAt !== null && body.trialEndsAt !== '') {
          const d = Date.parse(String(body.trialEndsAt));
          if (!Number.isFinite(d) || d <= now()) {
            sendJson(res, 400, { ok: false, error: 'invalid_trial_end', message: 'تاريخ انتهاء التجربة يجب أن يكون في المستقبل' });
            return true;
          }
          endsAt = new Date(d).toISOString();
        } else {
          const days = Number(body.trialDays ?? 14);
          if (!Number.isFinite(days) || days < 1 || days > 365) {
            sendJson(res, 400, { ok: false, error: 'invalid_trial_days', message: 'أيام التجربة يجب أن تكون بين 1 و365' });
            return true;
          }
          endsAt = new Date(now() + Math.ceil(days) * DAY_MS).toISOString();
        }
        const updated = await applyPatch(
          tenantId,
          { status: 'trialing', plan: { ...(tenant.plan || {}), trialEndsAt: endsAt } },
          'extend_trial',
          endsAt,
        );
        sendJson(res, 200, { ok: true, tenant: updated });
        return true;
      }
      sendJson(res, 400, { ok: false, error: 'unsupported_status_action' });
      return true;
    }

    if (resource === 'wallet') {
      const w = (await store.getWallet(tenantId)) || { allowanceUsd: 0, usedUsd: 0, periodEnd: null };
      let nextAllowance = Number(w.allowanceUsd) || 0;
      if (body.topUpUsd !== undefined) {
        const top = Number(body.topUpUsd);
        if (!Number.isFinite(top) || top <= 0) {
          sendJson(res, 400, { ok: false, error: 'invalid_amount', message: 'قيمة الشحن يجب أن تكون أكبر من صفر' });
          return true;
        }
        nextAllowance = round2(nextAllowance + top);
      } else if (body.allowanceUsd !== undefined) {
        const setTo = Number(body.allowanceUsd);
        if (!Number.isFinite(setTo) || setTo < 0) {
          sendJson(res, 400, { ok: false, error: 'invalid_amount', message: 'قيمة الرصيد غير صالحة' });
          return true;
        }
        nextAllowance = round2(setTo);
      } else {
        sendJson(res, 400, { ok: false, error: 'missing_amount' });
        return true;
      }
      if (nextAllowance > 1_000_000) {
        sendJson(res, 400, { ok: false, error: 'amount_out_of_range' });
        return true;
      }
      let periodEnd = w.periodEnd ?? null;
      if (body.periodEnd !== undefined) {
        if (body.periodEnd === null || body.periodEnd === '') periodEnd = null;
        else {
          const ts = Date.parse(String(body.periodEnd));
          if (!Number.isFinite(ts)) {
            sendJson(res, 400, { ok: false, error: 'invalid_period_end' });
            return true;
          }
          periodEnd = new Date(ts).toISOString();
        }
      }
      const updated = await applyPatch(
        tenantId,
        { wallet: { allowanceUsd: nextAllowance, usedUsd: Number(w.usedUsd) || 0, periodEnd } },
        'wallet_adjust',
        `allowance → $${nextAllowance}`,
      );
      sendJson(res, 200, { ok: true, tenant: updated });
      return true;
    }

    sendJson(res, 404, { ok: false, error: 'not_found' });
    return true;
  }

  return { handle };
}

const CONSOLE_HTML = `<!doctype html>
<html lang="ar" dir="rtl">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>منصة مغزى — لوحة إدارة الاشتراكات</title>
<style>
:root { color-scheme: light; --bg:#f4f6fb; --card:#ffffff; --line:#e3e8f2; --text:#162033; --muted:#5b687d; --brand:#0f766e; --brand-soft:#ccfbf1; --danger:#b91c1c; --danger-soft:#fee2e2; --warn:#b45309; --warn-soft:#fef3c7; --ok:#15803d; --ok-soft:#dcfce7; }
* { box-sizing: border-box; }
body { margin:0; font-family: Tahoma, "Segoe UI", system-ui, sans-serif; background:var(--bg); color:var(--text); }
header { background:#0f172a; color:#f8fafc; padding:16px 28px; display:flex; flex-wrap:wrap; gap:14px; align-items:center; justify-content:space-between; }
header h1 { margin:0; font-size:18px; font-weight:700; }
header .sub { font-size:12px; color:#94a3b8; margin-top:4px; }
.auth-bar { display:flex; gap:8px; align-items:center; flex-wrap:wrap; }
input, select, button { font-family:inherit; font-size:13px; border-radius:8px; }
input, select { border:1px solid var(--line); background:#fff; color:var(--text); padding:7px 10px; }
input:focus, select:focus { outline:2px solid #5eead4; border-color:var(--brand); }
button { cursor:pointer; border:1px solid transparent; padding:7px 12px; font-weight:600; transition:.15s; }
button:disabled { opacity:.55; cursor:not-allowed; }
.btn-primary { background:var(--brand); color:#fff; }
.btn-ghost { background:#f1f5f9; color:var(--text); border-color:var(--line); }
.btn-danger { background:var(--danger-soft); color:var(--danger); }
.btn-ok { background:var(--ok-soft); color:var(--ok); }
header input { min-width:240px; }
main { max-width:1360px; margin:0 auto; padding:22px 24px 48px; }
.banner { display:none; margin-bottom:16px; padding:12px 16px; border-radius:10px; font-size:13px; font-weight:600; }
.banner.err { display:block; background:var(--danger-soft); color:var(--danger); border:1px solid #fecaca; }
.banner.ok { display:block; background:var(--ok-soft); color:var(--ok); border:1px solid #bbf7d0; }
.stats { display:grid; grid-template-columns:repeat(auto-fit, minmax(170px,1fr)); gap:14px; margin-bottom:20px; }
.stat { background:var(--card); border:1px solid var(--line); border-radius:12px; padding:14px 16px; }
.stat b { display:block; font-size:24px; margin-top:6px; }
.stat span { color:var(--muted); font-size:12px; }
.card { background:var(--card); border:1px solid var(--line); border-radius:14px; padding:18px; margin-bottom:20px; overflow-x:auto; }
.card h2 { margin:0 0 14px; font-size:16px; display:flex; justify-content:space-between; align-items:center; }
table { width:100%; border-collapse:collapse; min-width:1080px; }
th, td { padding:10px 8px; border-bottom:1px solid var(--line); text-align:right; vertical-align:middle; font-size:12.5px; }
th { color:var(--muted); font-weight:700; background:#fafbfe; white-space:nowrap; }
.badge { display:inline-block; padding:3px 9px; border-radius:999px; font-size:11.5px; font-weight:700; white-space:nowrap; }
.b-active { background:var(--ok-soft); color:var(--ok); }
.b-suspended { background:var(--danger-soft); color:var(--danger); }
.b-trialing { background:var(--brand-soft); color:var(--brand); }
.b-provisioning, .b-failed { background:var(--warn-soft); color:var(--warn); }
.b-archived { background:#e2e8f0; color:#475569; }
.row-actions { display:flex; gap:6px; align-items:center; flex-wrap:wrap; }
.row-actions input[type=number] { width:86px; }
.muted { color:var(--muted); font-size:11.5px; }
.plans-grid { display:grid; grid-template-columns:repeat(auto-fit,minmax(220px,1fr)); gap:14px; }
.plan-card { border:1px solid var(--line); border-radius:12px; padding:14px; background:#fcfdff; }
.plan-card h3 { margin:0 0 8px; font-size:15px; }
.plan-card ul { margin:8px 0 0; padding-right:18px; color:var(--muted); font-size:12px; line-height:1.9; }
code { direction:ltr; unicode-bidi:embed; font-family:Consolas, monospace; background:#f1f5f9; padding:1px 5px; border-radius:4px; }
</style>
</head>
<body>
<header>
  <div>
    <h1>منصة مغزى المُدارة — لوحة المشغّل (Console)</h1>
    <div class="sub">إدارة الاشتراكات والخطط والرصيد والحالة — لا تُعرض روابط قواعد البيانات أو الأسرار هنا أبداً</div>
  </div>
  <div class="auth-bar">
    <input id="token" type="password" placeholder="رمز المشغّل (CONTROL_PLANE_CONSOLE_TOKEN)" autocomplete="off">
    <button class="btn-primary" id="btn-login">حفظ وعرض</button>
    <button class="btn-ghost" style="background:#1e293b;color:#e2e8f0" id="btn-logout">مسح الرمز</button>
  </div>
</header>
<main>
  <div id="banner" class="banner"></div>
  <div class="stats" id="stats"></div>
  <div class="card">
    <h2><span>تجهيز مساحة عمل جديدة (التجهيز الخلفي الآلي)</span></h2>
    <div class="row-actions" style="gap:10px">
      <input id="prov-slug" type="text" dir="ltr" placeholder="slug (مثال: acme-trading)" style="min-width:200px">
      <input id="prov-name" type="text" placeholder="اسم الشركة (اختياري)" style="min-width:170px">
      <input id="prov-email" type="email" dir="ltr" placeholder="بريد المدير (اختياري)" style="min-width:210px">
      <input id="prov-pass" type="password" dir="ltr" autocomplete="new-password" placeholder="كلمة مرور أولية (اختياري، 12+ حرف ورقم)" style="min-width:250px">
      <select id="prov-plan"></select>
      <button class="btn-primary" id="btn-provision">بدء التجهيز</button>
    </div>
    <p class="muted" style="margin:10px 0 0">يُسجَّل النطاق فوراً بحالة «قيد التجهيز» ليظهر للمستخدم شريط التقدّم المباشر من اللحظة الأولى، بينما ينفّذ عامل المنصة الخطوات في الخلفية. بعد الترحيلات تُزرع الشركة وحساب المدير (باسم مستخدم admin) والبيانات المرجعية تلقائياً؛ إن تُركت كلمة المرور فارغة تُولَّد كلمة عشوائية قوية ويمكن الدخول عبر زر «دخول كمدير» عند تفعيل handoffSso. كلمة المرور المدخلة تُحذف من الطابور فور انتهاء التجهيز. الخطط المخصّصة (dedicated) تتطلب ضبط مفاتيح Neon وVercel في خادم المنصة، وتفعيل عامل التجهيز عبر CONTROL_PLANE_PROVISION_WORKER=1.</p>
  </div>
  <div class="card">
    <h2><span>المستأجرون والاشتراكات</span><button class="btn-ghost" id="btn-refresh">تحديث</button></h2>
    <table>
      <thead><tr>
        <th>المساحة</th><th>الحالة</th><th>تغيير الخطة</th><th>رصيد الذكاء (المستخدم/السقف)</th>
        <th>شحن/تعديل الرصيد</th><th>انتهاء التجربة</th><th>إجراءات</th>
      </tr></thead>
      <tbody id="rows"><tr><td colspan="7" class="muted">أدخل رمز المشغّل واضغط «حفظ وعرض».</td></tr></tbody>
    </table>
  </div>
  <div class="card">
    <h2>كتالوج الخطط المعتمد</h2>
    <div class="plans-grid" id="plans-grid"></div>
  </div>
</main>
<script>
(function () {
  var TOKEN_KEY = 'maghz_console_token_session';
  var state = { token: sessionStorage.getItem(TOKEN_KEY) || '', plans: [], tenants: [] };
  var el = function (id) { return document.getElementById(id); };
  function esc(s) {
    return String(s === null || s === undefined ? '' : s).replace(/[&<>"']/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
    });
  }
  function money(n) { return '$' + Number(n || 0).toFixed(2); }
  function fmtDate(iso) { return iso ? String(iso).slice(0, 10) : '—'; }
  function banner(text, kind) {
    var b = el('banner');
    b.className = 'banner ' + (kind || 'ok');
    b.textContent = text;
    if (!text) { b.className = 'banner'; b.textContent = ''; }
  }
  function api(path, opts) {
    opts = opts || {};
    var headers = { authorization: 'Bearer ' + state.token };
    if (opts.body !== undefined) headers['content-type'] = 'application/json';
    return fetch('/console/api' + path, {
      method: opts.method || 'GET',
      headers: headers,
      body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
    }).then(function (r) {
      return r.json().then(function (data) {
        if (!r.ok || data.ok === false) {
          throw new Error(data.message || data.error || ('HTTP ' + r.status));
        }
        return data;
      });
    });
  }
  function renderPlans() {
    el('plans-grid').innerHTML = state.plans.map(function (p) {
      return '<div class="plan-card"><h3>' + esc(p.name) + ' <code>' + esc(p.id) + '</code></h3>' +
        '<div>رصيد AI الدوري: <b>' + money(p.aiAllowanceUsd) + '</b>' + (p.dedicated ? ' · استضافة مخصّصة' : ' · مشتركة') + '</div>' +
        '<ul>' +
        '<li>المستخدمون: ' + esc((p.limits || {}).users || '∞') + ' · الشركات: ' + esc((p.limits || {}).companies || 1) + ' · الفروع: ' + esc((p.limits || {}).branches || '∞') + '</li>' +
        '<li>دقائق المهام الشهرية: ' + esc((p.limits || {}).sandboxMinutes || 0) + '</li>' +
        (p.trialDays ? '<li>فترة التجربة: ' + esc(p.trialDays) + ' يوماً</li>' : '') +
        '</ul></div>';
    }).join('');
    var sel = el('prov-plan');
    var prev = sel.value;
    sel.innerHTML = state.plans.map(function (p) {
      return '<option value="' + esc(p.id) + '"' + (p.id === prev ? ' selected' : '') + '>' + esc(p.name) + ' (' + esc(p.id) + ')' + (p.dedicated ? ' — مخصّصة' : '') + '</option>';
    }).join('');
    if (!prev && state.plans.length) {
      var def = state.plans.find(function (p) { return p.id === 'starter'; }) || state.plans[0];
      sel.value = def.id;
    }
  }
  function render() {
    var counts = { active: 0, suspended: 0, trialing: 0, provisioning: 0 };
    state.tenants.forEach(function (t) { if (counts[t.status] !== undefined) counts[t.status]++; });
    el('stats').innerHTML =
      '<div class="stat"><span>إجمالي المستأجرين</span><b>' + state.tenants.length + '</b></div>' +
      '<div class="stat"><span>نشط</span><b style="color:var(--ok)">' + counts.active + '</b></div>' +
      '<div class="stat"><span>موقوف مؤقتاً</span><b style="color:var(--danger)">' + counts.suspended + '</b></div>' +
      '<div class="stat"><span>فترة تجريبية / قيد التجهيز</span><b style="color:var(--brand)">' + (counts.trialing + counts.provisioning) + '</b></div>';

    renderPlans();
    if (!state.tenants.length) {
      el('rows').innerHTML = '<tr><td colspan="7" class="muted">لا يوجد مستأجرون مسجّلون بعد.</td></tr>';
      return true;
    }
    el('rows').innerHTML = state.tenants.map(function (t) {
      var opts = state.plans.map(function (p) {
        return '<option value="' + esc(p.id) + '"' + (p.id === t.plan.id ? ' selected' : '') + '>' + esc(p.name) + ' (' + esc(p.id) + ')</option>';
      }).join('');
      var statusLabel = { active: 'نشط', suspended: 'موقوف', trialing: 'تجريبي', provisioning: 'قيد التجهيز', archived: 'مؤرشف', failed: 'فشل التجهيز' }[t.status] || t.status;
      var suspendBtn = t.status === 'suspended'
        ? '<button class="btn-ok" data-action="activate" data-id="' + esc(t.id) + '">تفعيل</button>'
        : '<button class="btn-danger" data-action="suspend" data-id="' + esc(t.id) + '">إيقاف</button>';
      var provBtn = (t.status === 'provisioning' || t.status === 'failed')
        ? '<br><button class="btn-ok" style="margin-top:6px" data-action="reprovision" data-id="' + esc(t.id) + '">' + (t.status === 'failed' ? 'إعادة التجهيز' : 'استئناف التجهيز') + '</button>'
        : (t.status === 'active' && t.features && t.features.handoffSso
          ? '<br><button class="btn-ghost" style="margin-top:6px" data-action="handoff" data-id="' + esc(t.id) + '">دخول كمدير</button>'
          : '');
      var provProgress = (t.provisioning && t.provisioning.plannedCount > 0)
        ? '<br><span class="muted">' + esc(t.provisioning.completedCount) + ' / ' + esc(t.provisioning.plannedCount) + '</span>'
        : '';
      return '<tr>' +
        '<td><b>' + esc(t.name) + '</b><br><code>' + esc(t.slug || t.id) + '</code><br><span class="muted">' + (t.dbConfigured ? 'قاعدة مهيأة' : 'لا توجد قاعدة بعد') + ' · دقائق المهام: ' + esc(t.sandbox.usedMinutes) + '/' + esc(t.sandbox.limitMinutes) + '</span></td>' +
        '<td><span class="badge b-' + esc(t.status) + '">' + esc(statusLabel) + '</span>' + provProgress + '</td>' +
        '<td><div class="row-actions"><select id="plan-' + esc(t.id) + '">' + opts + '</select><button class="btn-primary" data-action="apply-plan" data-id="' + esc(t.id) + '">تطبيق الخطة</button></div></td>' +
        '<td><b>' + money(t.wallet.usedUsd) + ' / ' + money(t.wallet.allowanceUsd) + '</b><br><span class="muted">المتبقي: ' + money(t.wallet.remainingUsd) + '</span></td>' +
        '<td><div class="row-actions"><input type="number" min="0" step="1" placeholder="$" id="top-' + esc(t.id) + '"><button class="btn-ghost" data-action="topup" data-id="' + esc(t.id) + '">شحن $</button></div></td>' +
        '<td><div class="row-actions"><input type="number" min="1" max="365" style="width:64px" value="14" id="days-' + esc(t.id) + '"><button class="btn-ghost" data-action="trial" data-id="' + esc(t.id) + '">تمديد تجربة</button></div><span class="muted">ينتهي: ' + fmtDate(t.plan.trialEndsAt) + '</span></td>' +
        '<td>' + suspendBtn + provBtn + '</td>' +
      '</tr>';
    }).join('');
  }
  function load() {
    if (!state.token) { banner('أدخل رمز المشغّل أولاً.', 'err'); return; }
    banner('', '');
    api('/overview').then(function (data) {
      state.plans = data.plans || [];
      state.tenants = data.tenants || [];
      render();
    }).catch(function (err) {
      banner('تعذّر جلب البيانات: ' + err.message + ' — تأكد من صحة الرمز وأن المتغير CONTROL_PLANE_CONSOLE_TOKEN مضبوط في خادم المنصة.', 'err');
    });
  }
  el('btn-login').addEventListener('click', function () {
    state.token = el('token').value.trim();
    if (state.token) sessionStorage.setItem(TOKEN_KEY, state.token);
    else sessionStorage.removeItem(TOKEN_KEY);
    load();
  });
  el('btn-logout').addEventListener('click', function () {
    state.token = '';
    sessionStorage.removeItem(TOKEN_KEY);
    el('token').value = '';
    banner('تم مسح الرمز من الجلسة.', 'ok');
  });
  el('btn-refresh').addEventListener('click', load);
  el('btn-provision').addEventListener('click', function () {
    if (!state.token) { banner('أدخل رمز المشغّل أولاً.', 'err'); return; }
    var body = {
      slug: el('prov-slug').value.trim(),
      companyName: el('prov-name').value.trim() || undefined,
      adminEmail: el('prov-email').value.trim() || undefined,
      planId: el('prov-plan').value || undefined,
    };
    var initialPw = el('prov-pass').value;
    if (initialPw) body.adminPassword = initialPw;
    el('prov-pass').value = '';
    var btn = el('btn-provision');
    btn.disabled = true;
    api('/provisioning', { method: 'POST', body: body }).then(function (res) {
      banner(res.alreadyActive ? 'المساحة نشطة بالفعل.' : ('تم إدراج التجهيز في الطابور — معرّف المهمة: ' + (res.jobId || '')), 'ok');
      el('prov-slug').value = '';
      el('prov-name').value = '';
      el('prov-email').value = '';
      return api('/overview');
    }).then(function (data) {
      state.tenants = data.tenants || [];
      render();
    }).catch(function (err) {
      banner('تعذّر بدء التجهيز: ' + err.message, 'err');
    }).finally(function () {
      btn.disabled = false;
    });
  });
  el('rows').addEventListener('click', function (ev) {
    var btn = ev.target.closest('button[data-action]');
    if (!btn) return;
    var id = btn.getAttribute('data-id');
    var action = btn.getAttribute('data-action');
    btn.disabled = true;
    if (action === 'handoff') {
      api('/tenants/' + encodeURIComponent(id) + '/handoff', { method: 'POST', body: {} }).then(function (res) {
        banner('رابط دخول المدير لمرة واحدة (صالح ' + (res.expiresInSec || 120) + ' ثانية): ', 'ok');
        var a = document.createElement('a');
        a.href = res.url;
        a.target = '_blank';
        a.rel = 'noopener noreferrer';
        a.textContent = 'فتح مساحة المستأجر كمدير (' + (res.email || '') + ')';
        a.style.marginInlineStart = '10px';
        a.style.color = 'inherit';
        a.style.fontWeight = '700';
        a.style.textDecoration = 'underline';
        el('banner').appendChild(a);
      }).catch(function (err) {
        banner('تعذّر إنشاء رابط الدخول: ' + err.message, 'err');
      }).finally(function () {
        btn.disabled = false;
      });
      return;
    }
    var req;
    if (action === 'apply-plan') {
      var planId = el('plan-' + CSS.escape(id)).value;
      req = api('/tenants/' + encodeURIComponent(id) + '/plan', { method: 'POST', body: { planId: planId, syncLimits: true, syncFeatures: true } });
    } else if (action === 'topup') {
      var amount = Number(el('top-' + CSS.escape(id)).value);
      req = api('/tenants/' + encodeURIComponent(id) + '/wallet', { method: 'POST', body: { topUpUsd: amount } });
    } else if (action === 'trial') {
      var days = Number(el('days-' + CSS.escape(id)).value || 14);
      req = api('/tenants/' + encodeURIComponent(id) + '/status', { method: 'POST', body: { action: 'extend_trial', trialDays: days } });
    } else if (action === 'reprovision') {
      req = api('/tenants/' + encodeURIComponent(id) + '/provision', { method: 'POST', body: {} });
    } else {
      req = api('/tenants/' + encodeURIComponent(id) + '/status', { method: 'POST', body: { action: action } });
    }
    req.then(function () {
      banner('تم تنفيذ الإجراء بنجاح.', 'ok');
      return api('/overview');
    }).then(function (data) {
      state.tenants = data.tenants || [];
      render();
    }).catch(function (err) {
      banner('فشل الإجراء: ' + err.message, 'err');
    });
  });
  el('token').value = state.token;
  if (state.token) load();
})();
</script>
</body>
</html>`;

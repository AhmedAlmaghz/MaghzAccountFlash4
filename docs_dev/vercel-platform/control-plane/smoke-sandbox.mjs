#!/usr/bin/env node
/**
 * Real-account smoke test for Vercel Sandbox handlers.
 *
 * Runs a REAL `report-export` job inside an isolated Vercel Sandbox microVM
 * on the operator's own Vercel account and prints the exported file and the
 * measured compute usage (`activeCpuDurationMs` + billable minutes).
 *
 * Usage (from a directory where `@vercel/sandbox` is installed, e.g. after
 * `npm install` inside `docs_dev/vercel-platform/control-plane/`):
 *
 *   node smoke-sandbox.mjs
 *
 * Credentials accepted by `@vercel/sandbox` (in priority order):
 *   1. VERCEL_OIDC_TOKEN (set automatically on Vercel, or via `vercel env pull`)
 *   2. VERCEL_TOKEN + VERCEL_TEAM_ID (or VERCEL_ORG_ID) + VERCEL_PROJECT_ID
 *
 * Options via env:
 *   CONTROL_PLANE_SANDBOX_IMAGE      default: vercel/sandbox/universal:latest
 *   CONTROL_PLANE_SANDBOX_REGION     optional (e.g. iad1, fra1)
 */

import { createVercelSandboxAdapter, createSandboxHandlers } from './handlers.mjs';

function checkCredentials() {
  const hasOidc = Boolean(process.env.VERCEL_OIDC_TOKEN && process.env.VERCEL_OIDC_TOKEN.trim());
  const token = process.env.VERCEL_TOKEN || '';
  const team = process.env.VERCEL_TEAM_ID || process.env.VERCEL_ORG_ID || '';
  const project = process.env.VERCEL_PROJECT_ID || '';
  if (hasOidc) return { mode: 'oidc' };
  if (token && team && project) return { mode: 'token', token, teamId: team, projectId: project };
  return null;
}

const creds = checkCredentials();
if (!creds) {
  console.error('✖ بيانات اعتماد Vercel غير مكتملة لتشغيل Sandbox حقيقي.');
  console.error('  وفّر أحد الخيارين ثم أعد التشغيل:');
  console.error('  1) VERCEL_OIDC_TOKEN (تلقائي على Vercel أو عبر: npx vercel env pull)');
  console.error('  2) VERCEL_TOKEN معاً مع VERCEL_TEAM_ID (أو VERCEL_ORG_ID) و VERCEL_PROJECT_ID');
  process.exit(2);
}

console.log(`[smoke] credentials mode: ${creds.mode}`);

const adapter = createVercelSandboxAdapter();
const createSandbox = (options) =>
  adapter.createSandbox(creds.mode === 'token' ? { ...options, token: creds.token, teamId: creds.teamId, projectId: creds.projectId } : options);

const handlers = createSandboxHandlers({
  createSandbox,
  ...(process.env.CONTROL_PLANE_SANDBOX_IMAGE ? { image: process.env.CONTROL_PLANE_SANDBOX_IMAGE } : {}),
  ...(process.env.CONTROL_PLANE_SANDBOX_REGION ? { region: process.env.CONTROL_PLANE_SANDBOX_REGION } : {}),
});

const rows = [
  { code: 'SMOKE-1', name: 'صنف تجريبي أول', total: 1250.5 },
  { code: 'SMOKE-2', name: 'صنف تجريبي ثانٍ', total: 340 },
];

const startedAt = Date.now();
try {
  const result = await handlers['report-export']({
    id: `smoke_${startedAt}`,
    tenantId: 'ten_smoke',
    estMinutes: 1,
    payload: { format: 'csv', rows },
  });
  const csv = Buffer.from(result.content, 'base64').toString('utf8');
  const cpuMs = Number(result.usage && result.usage.activeCpuDurationMs) || 0;
  const billableMinutes = cpuMs > 0 ? Math.max(1, Math.ceil(cpuMs / 60_000)) : Math.max(1, Math.ceil((Date.now() - startedAt) / 60_000));
  console.log('✔ نفّذت المهمة داخل Vercel Sandbox حقيقي بنجاح');
  console.log(`  wall time: ${Date.now() - startedAt} ms`);
  console.log(`  rows formatted: ${result.rows}, bytes: ${result.bytes}`);
  console.log(`  activeCpuDurationMs: ${cpuMs || 'n/a'}, billable compute minutes: ${billableMinutes}`);
  console.log('--- CSV ---');
  console.log(csv);
  if (result.sandbox !== true || result.simulated !== false || !result.content) {
    console.error('✖ شكل النتيجة غير متوقع');
    process.exit(1);
  }
  process.exit(0);
} catch (err) {
  console.error('✖ فشل الاختبار الحي على Vercel Sandbox:', err && err.message ? err.message : err);
  process.exit(1);
}

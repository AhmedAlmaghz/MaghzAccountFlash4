/**
 * Standalone runner for the reference control plane (local development).
 *
 *   PLATFORM_SERVICE_TOKEN=... PLATFORM_SIGNING_SECRET=... \
 *   MANAGED_BASE_DOMAIN=maghz.local PORT=4010 node server.mjs
 *
 * State store:
 *   default                      in-memory (lost on restart — demo/tests only)
 *   CONTROL_PLANE_DATABASE_URL   PostgreSQL (own database, never a tenant DB):
 *                                schema is applied on boot (cp_* tables).
 *
 * Optional seed data: CONTROL_PLANE_TENANTS='[{"id":"ten_acme","slug":"acme", ...}]'
 * or CONTROL_PLANE_DEMO=1 to load a demo tenant with a local database URL
 * from DATABASE_URL. With a PostgreSQL store, seed tenants are inserted only
 * when they do not exist yet.
 *
 * Job worker:
 *   CONTROL_PLANE_WORKER=1 starts the background worker that drains
 *   `/internal/jobs`. Handlers are selected by `CONTROL_PLANE_JOB_HANDLERS`:
 *     demo (default) — `createDemoHandlers()` completes instantly with
 *                      `{ simulated: true }` for local development.
 *     sandbox        — `createSandboxHandlers()` executes each job inside a
 *                      Vercel Sandbox microVM (`@vercel/sandbox`, OIDC or
 *                      VERCEL_TOKEN). Restricted egress, no DB secrets,
 *                      `stop()` usage returned for metering.
 *   Optional tuning: CONTROL_PLANE_SANDBOX_IMAGE, CONTROL_PLANE_SANDBOX_REGION,
 *   CONTROL_PLANE_SANDBOX_MAX_VCPUS, CONTROL_PLANE_SANDBOX_MAX_SESSION_MS.
 *   Compute-minute metering into cp_usage_events is ON by default
 *   (CONTROL_PLANE_METER_JOBS=0 disables it).
 *
 * Sandbox data bridge (when CONTROL_PLANE_JOB_HANDLERS=sandbox):
 *   `report-export` with `payload.dataset` and `excel-import` with `payload.entity`
 *   use `tenantDataBridge.mjs` (outside microVMs) for allowlisted read-only
 *   datasets and atomic validated imports (`dryRun` defaults to true).
 *
 * Operator Console (plan / subscription management UI at GET /console):
 *   Set CONTROL_PLANE_CONSOLE_TOKEN (24+ chars, distinct from PLATFORM_SERVICE_TOKEN).
 *   Fail-closed: without it /console/api/* returns 503 console_disabled.
 *   Optional custom plan catalog: CONTROL_PLANE_PLANS='[{ "id":"pro", ... }]'
 *   The console also exposes a "تجهيز مساحة جديدة" form and per-tenant retry
 *   buttons backed by POST /console/api/provisioning and /provision.
 *
 * Durable tenant provisioning queue + worker:
 *   - HMAC-signed `POST /internal/provisioning` enqueues a run and immediately
 *     registers a `provisioning` placeholder tenant (live progress on the
 *     workspace domain from second zero). `GET /internal/provisioning?jobId=`
 *     returns secret-free status.
 *   - `CONTROL_PLANE_PROVISION_WORKER=1` starts the background loop that claims
 *     and runs the provisioning saga on THIS process (requires `NEON_API_KEY`
 *     or `CONTROL_PLANE_NEON_API_KEY`; `NEON_ORG_ID` optional).
 *     API-only processes can leave this flag unset: they still accept
 *     `/internal/provisioning` and Console enqueues into PostgreSQL, and a
 *     separate worker process drains them.
 *   - Dedicated plans additionally require `VERCEL_TOKEN` (+ `VERCEL_TEAM_ID`
 *     optional), `CONTROL_PLANE_PUBLIC_URL` (platform URL reachable by tenant
 *     deployments) and `MAGHZ_RELAY_SECRET`.
 *   - Migrations run outside microVMs via `electron/migrationRunner.js` against
 *     each new tenant database, immediately followed by `tenantBootstrap.mjs`
 *     (company + `admin` user with PBKDF2 password + `drizzle/seeds/default_seed.sql`
 *     in one atomic transaction). `adminEmail` seeds the admin's email for handoff;
 *     `adminPassword` (optional per-job) sets a 12+ char password (scrubbed from
 *     the job queue on completion); otherwise a random password is generated and
 *     passed in memory only to `notify` (optional HTTPS webhook via
 *     CONTROL_PLANE_ADMIN_NOTIFY_WEBHOOK). Operators can also mint a one-time
 *     handoff link from Console (`POST /console/api/tenants/:id/handoff`).
 *     Retry tuning: CONTROL_PLANE_PROVISION_ATTEMPTS (default 3),
 *     CONTROL_PLANE_PROVISION_RETRY_MS (default 30000).
 */

import http from 'node:http';
import { createControlPlane } from './controlPlane.mjs';
import { createMemoryStore, createPgStore, ensureControlPlaneSchema } from './store.mjs';
import { createJobWorker, createDemoHandlers } from './worker.mjs';
import { createSandboxHandlers, createVercelSandboxAdapter } from './handlers.mjs';
import { createComputeMeter } from './computeUsage.mjs';
import { createTenantDataBridge } from './tenantDataBridge.mjs';
import { createConsoleHandler, DEFAULT_PLANS } from './console.mjs';
import { createProvisioner } from './provisioner.mjs';
import { createProvisioningQueue } from './provisionQueue.mjs';
import { bootstrapTenantDatabase } from './tenantBootstrap.mjs';
import { createNeonAdapter, createVercelAdapter } from './adapters.mjs';

const port = Number(process.env.PORT || 4010);
const serviceToken = process.env.PLATFORM_SERVICE_TOKEN || 'dev-control-plane-service-token-0123456789';
const signingSecret = process.env.PLATFORM_SIGNING_SECRET || 'dev-control-plane-signing-secret-0123456789';
const baseDomain = process.env.MANAGED_BASE_DOMAIN || 'maghz.local';

function loadTenants() {
  if (process.env.CONTROL_PLANE_TENANTS) {
    try {
      const parsed = JSON.parse(process.env.CONTROL_PLANE_TENANTS);
      if (Array.isArray(parsed)) return parsed;
    } catch (err) {
      console.error('[control-plane] CONTROL_PLANE_TENANTS is not valid JSON:', err.message);
    }
  }
  if (process.env.CONTROL_PLANE_DEMO === '1') {
    return [{
      id: 'ten_demo',
      slug: 'demo',
      name: 'Demo Workspace',
      status: 'active',
      dbUrl: process.env.DATABASE_URL || '',
      features: { ai: true, jev: true, handoffSso: true, resetData: false },
      limits: { users: 10, companies: 2, maxTokensPerRequest: 4096 },
      ai: { models: ['openai/gpt-4o-mini'], defaultModel: 'openai/gpt-4o-mini' },
      wallet: { allowanceUsd: 10, usedUsd: 0, periodEnd: null },
      plan: { id: 'pro', name: 'Pro', renewsAt: null, trialEndsAt: null },
      branding: { appName: 'Maghz' },
      platform: { consoleUrl: 'https://console.example.test' },
    }];
  }
  return [];
}

const seedTenants = loadTenants();
let store;
let pool = null;
if (process.env.CONTROL_PLANE_DATABASE_URL) {
  const pg = (await import('pg')).default;
  pool = new pg.Pool({ connectionString: process.env.CONTROL_PLANE_DATABASE_URL, max: 5 });
  await ensureControlPlaneSchema(pool);
  store = createPgStore({ pool });
  console.log('[control-plane] state store: PostgreSQL');
} else {
  store = createMemoryStore({ tenants: seedTenants });
}

const controlPlane = createControlPlane({
  store,
  serviceToken,
  signingSecret,
  baseDomain,
});

// With a persistent store, seed tenants only fill in what is missing.
if (store.kind === 'postgres') {
  for (const tenant of seedTenants) {
    const existing = await controlPlane.getTenant(tenant.id);
    if (existing) continue;
    try {
      await controlPlane.registerTenant(tenant);
    } catch (err) {
      console.error('[control-plane] seed tenant failed:', err && err.message ? err.message : err);
    }
  }
}

let worker = null;
let dataBridge = null;
if (process.env.CONTROL_PLANE_WORKER === '1') {
  const mode = String(process.env.CONTROL_PLANE_JOB_HANDLERS || 'demo').toLowerCase();
  let handlers;
  if (mode === 'sandbox') {
    // Trusted bridge OUTSIDE microVMs: exports read allowlisted datasets from
    // the tenant DB and commits sandbox-validated imports atomically. The
    // sandbox itself stays `deny-all` and receives no DB credentials.
    dataBridge = createTenantDataBridge({ store });
    handlers = createSandboxHandlers({
      createSandbox: createVercelSandboxAdapter().createSandbox,
      dataBridge,
      ...(process.env.CONTROL_PLANE_SANDBOX_IMAGE ? { image: process.env.CONTROL_PLANE_SANDBOX_IMAGE } : {}),
      ...(process.env.CONTROL_PLANE_SANDBOX_REGION ? { region: process.env.CONTROL_PLANE_SANDBOX_REGION } : {}),
      ...(process.env.CONTROL_PLANE_SANDBOX_MAX_VCPUS ? { maxVcpus: Number(process.env.CONTROL_PLANE_SANDBOX_MAX_VCPUS) } : {}),
      ...(process.env.CONTROL_PLANE_SANDBOX_MAX_SESSION_MS ? { maxSessionMs: Number(process.env.CONTROL_PLANE_SANDBOX_MAX_SESSION_MS) } : {}),
    });
  } else {
    handlers = createDemoHandlers();
  }
  worker = createJobWorker({
    store,
    handlers,
    pollMs: Number(process.env.CONTROL_PLANE_WORKER_POLL_MS || 1000),
    concurrency: Number(process.env.CONTROL_PLANE_WORKER_CONCURRENCY || 1),
    // Bills compute minutes to cp_usage_events (idempotent per jobId) so
    // /internal/jobs can enforce the tenant's monthly sandboxMinutes quota.
    ...(process.env.CONTROL_PLANE_METER_JOBS === '0' ? {} : { meterJob: createComputeMeter({ store }) }),
  });
  worker.start();
  console.log(`[control-plane] job worker started (${mode === 'sandbox' ? 'Vercel Sandbox' : 'demo'} handlers, metering ${process.env.CONTROL_PLANE_METER_JOBS === '0' ? 'off' : 'on'})`);
}

// Operator Console (plan / subscription management) — enabled only when
// CONTROL_PLANE_CONSOLE_TOKEN (24+ chars) is set; separate from PLATFORM_SERVICE_TOKEN.
let consolePlans = DEFAULT_PLANS;
if (process.env.CONTROL_PLANE_PLANS) {
  try {
    const parsed = JSON.parse(process.env.CONTROL_PLANE_PLANS);
    if (Array.isArray(parsed) && parsed.length) consolePlans = parsed;
  } catch (err) {
    console.error('[control-plane] CONTROL_PLANE_PLANS is not valid JSON:', err.message);
  }
}
// Durable tenant provisioning queue (API enqueue + Console enqueue + optional
// background worker). Store methods exist on both memory and PG stores, so the
// HMAC `/internal/provisioning` endpoint is always functional; execution only
// runs where `NEON_API_KEY` and `CONTROL_PLANE_PROVISION_WORKER=1` are present.
let provisioner = null;
const neonApiKey = process.env.CONTROL_PLANE_NEON_API_KEY || process.env.NEON_API_KEY || '';
if (neonApiKey) {
  const neon = createNeonAdapter({
    apiKey: neonApiKey,
    ...(process.env.NEON_ORG_ID ? { orgId: process.env.NEON_ORG_ID } : {}),
    ...(process.env.NEON_API_BASE_URL ? { baseUrl: process.env.NEON_API_BASE_URL } : {}),
  });
  const vercelToken = process.env.VERCEL_TOKEN || '';
  const vercel = vercelToken
    ? createVercelAdapter({ token: vercelToken, teamId: process.env.VERCEL_TEAM_ID || '' })
    : null;
  provisioner = createProvisioner({
    plane: controlPlane,
    neon,
    vercel,
    baseDomain,
    platformUrl: process.env.CONTROL_PLANE_PUBLIC_URL || process.env.PLATFORM_PUBLIC_URL || '',
    serviceToken,
    relaySecret: process.env.MAGHZ_RELAY_SECRET || '',
    ...(process.env.CONTROL_PLANE_NEON_REGION ? { region: process.env.CONTROL_PLANE_NEON_REGION } : {}),
    migrate: async ({ databaseUrl, companyName, adminEmail, adminPassword }) => {
      const { runDrizzleMigrations } = await import('../../../electron/migrationRunner.js');
      // Neon URLs carry `sslmode=require` which `pg` honours natively; pass an
      // explicit `ssl` object only when CONTROL_PLANE_TENANT_DB_SSL=1 is set
      // (so local non-TLS Postgres URLs continue to work out of the box).
      await runDrizzleMigrations({
        connectionString: databaseUrl,
        ...(process.env.CONTROL_PLANE_TENANT_DB_SSL === '1' ? { ssl: { rejectUnauthorized: true } } : {}),
      });
      // Relay blocks `migrate`/`bootstrap-users` in managed mode, and handoff
      // requires an existing user email in the tenant DB — so the platform
      // creates company + admin + canonical reference data right here.
      return bootstrapTenantDatabase({
        databaseUrl,
        companyName,
        adminEmail,
        adminPassword,
        ...(process.env.CONTROL_PLANE_TENANT_DB_SSL === '1' ? { ssl: { rejectUnauthorized: true } } : {}),
      });
    },
    notify: async ({ tenant, adminEmail, adminUsername, initialAdminPassword }) => {
      // NEVER throw from notify: it runs after `activate`, and an exception
      // there would trigger saga compensation (deleting a live tenant's DB!).
      const webhook = String(process.env.CONTROL_PLANE_ADMIN_NOTIFY_WEBHOOK || '').trim();
      try {
        if (webhook && /^https:\/\//i.test(webhook)) {
          await fetch(webhook, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({
              event: 'tenant.provisioned',
              tenantId: tenant && tenant.id ? tenant.id : null,
              slug: tenant && tenant.slug ? tenant.slug : null,
              adminEmail: adminEmail || null,
              adminUsername: adminUsername || 'admin',
              initialAdminPassword: initialAdminPassword || null,
            }),
          });
        }
        console.log(JSON.stringify({ level: 'info', msg: 'tenant-provisioned-onboarded', tenantId: tenant?.id, slug: tenant?.slug, adminUsername: adminUsername || 'admin', hasEmail: Boolean(adminEmail), passwordDelivered: Boolean(initialAdminPassword) }));
      } catch (err) {
        console.error(JSON.stringify({ level: 'warn', msg: 'tenant-onboarding-notify-failed', tenantId: tenant?.id, error: String(err && err.message || err).slice(0, 200) }));
      }
    },
  });
}
const provisioningQueue = createProvisioningQueue({
  plane: controlPlane,
  store,
  provisioner,
  maxAttempts: Number(process.env.CONTROL_PLANE_PROVISION_ATTEMPTS || 3),
  retryDelayMs: Number(process.env.CONTROL_PLANE_PROVISION_RETRY_MS || 30_000),
});
controlPlane.setProvisioningService(provisioningQueue);
if (process.env.CONTROL_PLANE_PROVISION_WORKER === '1') {
  if (provisioningQueue.hasExecutor()) {
    provisioningQueue.start();
    console.log('[control-plane] provisioning worker started (Neon + Drizzle migrations)');
  } else {
    console.warn('[control-plane] CONTROL_PLANE_PROVISION_WORKER=1 set but NEON_API_KEY is missing — jobs will stay queued until a configured worker runs');
  }
}

const consoleHandler = createConsoleHandler({
  store,
  adminToken: process.env.CONTROL_PLANE_CONSOLE_TOKEN || '',
  plans: consolePlans,
  provisioning: provisioningQueue,
  baseDomain,
  mintHandoffToken: (args) => controlPlane.createHandoffToken(args),
});
console.log(`[control-plane] operator console: ${process.env.CONTROL_PLANE_CONSOLE_TOKEN ? 'enabled at /console' : 'disabled (set CONTROL_PLANE_CONSOLE_TOKEN to enable)'}`);

const server = http.createServer((req, res) => {
  Promise.resolve(consoleHandler.handle(req, res))
    .then((handled) => (handled ? undefined : controlPlane.handle(req, res)))
    .catch((err) => {
      console.error('[control-plane] unhandled error:', err);
      if (!res.headersSent) {
        res.statusCode = 500;
        res.setHeader('Content-Type', 'application/json');
        res.end(JSON.stringify({ ok: false, error: 'internal_error' }));
      } else {
        try { res.end(); } catch { /* ignore */ }
      }
    });
});

server.listen(port, '127.0.0.1', () => {
  console.log(`[control-plane] listening on http://127.0.0.1:${port} (base domain: ${baseDomain})`);
});

let shuttingDown = false;
const shutdown = async () => {
  if (shuttingDown) return;
  shuttingDown = true;
  try { await provisioningQueue.stop(); } catch { /* ignore */ }
  if (worker) {
    try { await worker.stop(); } catch { /* ignore */ }
  }
  if (dataBridge) {
    try { await dataBridge.close(); } catch { /* ignore */ }
  }
  server.close(async () => {
    if (pool) {
      try { await pool.end(); } catch { /* ignore */ }
    }
    process.exit(0);
  });
};
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);

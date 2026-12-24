/**
 * Reference provisioning saga — tenant onboarding on the managed platform.
 *
 * Implements the nine steps of STUDY.md §6.2 with dependency-injected
 * adapters (no network here): Neon (database-per-tenant), migrations, Vercel
 * project/env/domain/deploy (dedicated plans only), AI budget, activation.
 *
 * Design rules (STUDY §6.4):
 *  - Every step is idempotent: resources are looked up by deterministic
 *    name (`maghz-<slug>`) before being created, so a retry after a crash
 *    resumes instead of duplicating.
 *  - Failures compensate in reverse order — only resources created in THIS
 *    run are deleted, and the tenant is left in `failed` with the step and
 *    message recorded in its provisioning run.
 *  - Secrets (DATABASE_URL, PLATFORM_SERVICE_TOKEN, MAGHZ_RELAY_SECRET) are
 *    only written as `sensitive` env vars on the dedicated runtime project;
 *    run details never contain them.
 *  - Concurrent provisions of the same slug share one in-flight run.
 *
 * Hybrid tiering: shared-plan tenants (plan.dedicated !== true) skip the
 * Vercel steps entirely — they are served by the shared runtime through the
 * wildcard domain, and only get a database + registration.
 */

import { randomUUID } from 'node:crypto';

const SLUG_RE = /^[a-z0-9](?:[a-z0-9-]{1,28}[a-z0-9])?$/;

/** Hostnames that must never become a tenant slug (platform + DNS hygiene). */
const RESERVED_SLUGS = new Set([
  'www', 'api', 'app', 'admin', 'console', 'platform', 'status', 'docs', 'help',
  'support', 'billing', 'pay', 'payments', 'mail', 'smtp', 'imap', 'ftp', 'cdn',
  'assets', 'static', 'img', 'images', 'auth', 'login', 'sso', 'account', 'accounts',
  'dashboard', 'internal', 'staging', 'prod', 'test', 'demo', 'dev', 'sandbox',
  'webhook', 'webhooks', 'hooks', 'jobs', 'queue', 'metrics', 'logs', 'monitoring',
]);

const DEFAULT_PLAN = {
  id: 'starter',
  name: 'Starter',
  dedicated: false,
  aiAllowanceUsd: 5,
  features: { ai: true, jev: true, handoffSso: true, resetData: false, sandboxJobs: false },
  limits: { users: 5, companies: 1, maxTokensPerRequest: 2048 },
  ai: { models: ['openai/gpt-4o-mini'], defaultModel: 'openai/gpt-4o-mini' },
};

export function validateSlug(input) {
  const slug = String(input || '').trim().toLowerCase();
  if (!slug) return { ok: false, error: 'slug is required' };
  if (!SLUG_RE.test(slug)) return { ok: false, error: 'slug must be 3-30 chars of lowercase letters, digits or hyphens' };
  if (RESERVED_SLUGS.has(slug)) return { ok: false, error: `slug is reserved: ${slug}` };
  return { ok: true, slug };
}

/** Hide credentials in logs / run details. */
export function redactDatabaseUrl(url) {
  return String(url || '').replace(/:\/\/[^@/]*@/, '://***@');
}

/**
 * Ordered step names for a plan — shared by the saga runner AND the queue
 * placeholder so `/internal/runtime/context` can advertise the exact roadmap
 * before a worker claims the job.
 */
export function plannedStepsForPlan(plan = {}, { hasNotify = false, hasAiBudget = false } = {}) {
  const dedicated = plan.dedicated === true;
  return [
    'neon-database',
    'migrate',
    ...(dedicated ? ['vercel-project', 'vercel-env', 'vercel-domain', 'deploy'] : []),
    ...(dedicated && plan.aiAllowanceUsd !== undefined && hasAiBudget ? ['ai-budget'] : []),
    'activate',
    ...(hasNotify ? ['notify'] : []),
  ];
}

export function createProvisioner({
  plane,
  vercel = null,
  neon = null,
  migrate = null,
  notify = null,
  now = () => Date.now(),
  sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  baseDomain = '',
  platformUrl = '',
  serviceToken = '',
  relaySecret = '',
  region = 'fra1',
  deployPollMs = 2000,
  deployTimeoutMs = 10 * 60 * 1000,
  newTenantId = () => `ten_${randomUUID().replace(/-/g, '').slice(0, 12)}`,
} = {}) {
  if (!plane || typeof plane.registerTenant !== 'function') {
    throw new Error('a control plane with registerTenant/updateTenant is required');
  }
  const domainBase = String(baseDomain || '').trim().toLowerCase().replace(/^\*\./, '').replace(/\.$/, '');
  const runs = new Map();
  const inflight = new Map();
  const hasNotify = typeof notify === 'function';
  const hasAiBudget = Boolean(vercel && typeof vercel.setAiBudget === 'function');
  const plannedStepsFor = (plan) => plannedStepsForPlan(plan, { hasNotify, hasAiBudget });

  function getRun(tenantId) {
    return runs.get(String(tenantId || '')) || null;
  }

  function listRuns() {
    return [...runs.values()];
  }

  function buildEnv(tenant, slug) {
    const env = [
      { key: 'APP_MODE', value: 'managed', type: 'plain', target: ['production'] },
      { key: 'PLATFORM_URL', value: platformUrl, type: 'plain', target: ['production'] },
      { key: 'PLATFORM_SERVICE_TOKEN', value: serviceToken, type: 'sensitive', target: ['production'] },
      { key: 'MANAGED_BASE_DOMAIN', value: domainBase, type: 'plain', target: ['production'] },
      { key: 'MAGHZ_RELAY_SECRET', value: relaySecret, type: 'sensitive', target: ['production'] },
      { key: 'TENANT_ID', value: tenant.id, type: 'plain', target: ['production'] },
      { key: 'TENANT_SLUG', value: slug, type: 'plain', target: ['production'] },
    ];
    return env;
  }

  async function runProvision({ slug, plan, adminEmail, companyName, region: regionOverride, adminPassword }) {
    const existing = await plane.findTenantBySlug(slug);
    if (existing && existing.status === 'active') {
      return { ok: true, alreadyActive: true, tenant: existing, run: getRun(existing.id) };
    }
    if (existing && (existing.status === 'suspended' || existing.status === 'archived')) {
      return { ok: false, state: 'rejected', error: `tenant is ${existing.status} and cannot be provisioned` };
    }

    const created = { neonProjectId: null, vercelProjectId: null, tenantCreated: false };
    let tenant = existing;
    if (!tenant) {
      tenant = await plane.registerTenant({
        id: newTenantId(),
        slug,
        name: companyName || slug,
        status: 'provisioning',
        dbUrl: '',
        domains: [],
        plan: { id: plan.id, name: plan.name, dedicated: plan.dedicated === true },
        features: { ...(plan.features || {}) },
        limits: { ...(plan.limits || {}) },
        ai: { ...(plan.ai || {}) },
        wallet: { allowanceUsd: plan.aiAllowanceUsd ?? 0, usedUsd: 0, periodEnd: null },
      });
      created.tenantCreated = true;
    } else if (tenant.status === 'failed') {
      await plane.updateTenant(tenant.id, { status: 'provisioning' });
    }

    const plannedSteps = plannedStepsFor(plan);

    const run = {
      tenantId: tenant.id,
      slug,
      state: 'running',
      steps: [],
      currentStep: null,
      error: null,
      compensation: [],
      startedAt: now(),
      finishedAt: null,
    };
    runs.set(tenant.id, run);

    // Mirror a secret-free progress snapshot onto the tenant record in the
    // store so `/internal/runtime/context` (and the tenant's provisioning
    // screen) can show live progress from ANY platform instance, and so it
    // survives a control-plane restart. Error strings are deliberately NOT
    // stored here — the run record keeps them internally only.
    const progressSnapshot = () => ({
      state: run.state === 'running' ? 'running' : run.state === 'active' ? 'active' : 'failed',
      currentStep: run.currentStep,
      completedSteps: run.steps.filter((s) => s.status === 'ok').map((s) => s.name),
      failedStep: run.steps.find((s) => s.status === 'failed')?.name ?? null,
      plannedSteps: [...plannedSteps],
      startedAt: run.startedAt,
      finishedAt: run.finishedAt,
    });

    const persistProgress = async () => {
      try {
        await plane.updateTenant(tenant.id, { provisioning: progressSnapshot() });
      } catch {
        /* progress mirroring is best-effort; the run itself owns truth */
      }
    };

    const step = async (name, fn) => {
      const at = now();
      run.currentStep = name;
      await persistProgress();
      try {
        const detail = await fn();
        run.steps.push({ name, status: 'ok', at, detail: detail ?? null });
        run.currentStep = null;
        await persistProgress();
        return detail;
      } catch (err) {
        run.steps.push({ name, status: 'failed', at, error: err instanceof Error ? err.message : String(err) });
        const wrapped = err instanceof Error ? err : new Error(String(err));
        wrapped.step = name;
        throw wrapped;
      }
    };

    try {
      // ── 2. Database (Neon, database-per-tenant inside a sharded project) ──
      let dbUrl = '';
      await step('neon-database', async () => {
        if (!neon) throw new Error('neon adapter is required');
        const found = await neon.findProjectByName(`maghz-${slug}`);
        if (found && found.databaseUrl) {
          dbUrl = found.databaseUrl;
          return { id: found.id, databaseUrl: redactDatabaseUrl(found.databaseUrl), reused: true };
        }
        if (found) {
          // `findProjectByName` in adapters.mjs returns `{ id, name }` without a
          // connection URI — never overwrite `dbUrl` with undefined and then
          // fail later inside migrate; surface a clear actionable error.
          throw new Error(`neon project ${found.id} exists but its connection URI is unavailable — cannot reuse without databaseUrl`);
        }
        const made = await neon.createProject({ name: `maghz-${slug}`, region: regionOverride || region });
        created.neonProjectId = made.id;
        dbUrl = made.databaseUrl;
        return { id: made.id, databaseUrl: redactDatabaseUrl(made.databaseUrl), reused: false };
      });

      // ── 3. Migrations + admin seed (platform side, never through the relay) ──
      // `adminSeed` holds non-secret metadata + (in memory ONLY) the initial
      // admin password returned by bootstrap. It is NEVER written to run.steps,
      // tenant records or `provisioning` progress — only handed to `notify`.
      let adminSeed = null;
      await step('migrate', async () => {
        if (!migrate) throw new Error('migrate function is required');
        const seeded = await migrate({
          databaseUrl: dbUrl,
          tenantId: tenant.id,
          slug,
          adminEmail: adminEmail || null,
          companyName: tenant.name,
          adminPassword: adminPassword || undefined,
        });
        if (seeded && typeof seeded === 'object') adminSeed = seeded;
        return {
          databaseUrl: redactDatabaseUrl(dbUrl),
          seeded: Boolean(seeded),
          adminUsername: seeded && seeded.adminUsername ? String(seeded.adminUsername) : null,
          alreadyBootstrapped: Boolean(seeded && seeded.alreadyBootstrapped),
        };
      });

      // ── 4-8. Dedicated runtime project (Business plans only) ──
      if (plan.dedicated === true) {
        const project = await step('vercel-project', async () => {
          if (!vercel) throw new Error('vercel adapter is required for dedicated plans');
          const found = await vercel.findProjectByName(`maghz-${slug}`);
          if (found) return { id: found.id, name: found.name, reused: true };
          const made = await vercel.createProject({ name: `maghz-${slug}`, framework: 'vite' });
          created.vercelProjectId = made.id;
          return { id: made.id, name: made.name, reused: false };
        });

        await step('vercel-env', async () => {
          const env = buildEnv(tenant, slug);
          for (const item of env) await vercel.setEnv(project.id, item);
          // Keys only — values (tokens, relay secret) never enter run details.
          return { keys: env.map((item) => item.key), sensitive: env.filter((item) => item.type === 'sensitive').map((item) => item.key) };
        });

        const domain = `${slug}.${domainBase}`;
        await step('vercel-domain', async () => {
          await vercel.addDomain(project.id, domain);
          return { domain };
        });

        await step('deploy', async () => {
          const dep = await vercel.createDeployment({ projectId: project.id, name: project.name, target: 'production' });
          const deadline = now() + deployTimeoutMs;
          let state = dep;
          for (;;) {
            if (state && state.readyState === 'READY') return { id: dep.id, readyState: 'READY' };
            if (state && (state.readyState === 'ERROR' || state.readyState === 'CANCELED')) {
              throw new Error(`deployment ${state.readyState}`);
            }
            if (now() >= deadline) throw new Error('deployment timed out');
            await sleep(deployPollMs);
            state = await vercel.getDeployment(dep.id);
          }
        });

        if (typeof vercel.setAiBudget === 'function' && plan.aiAllowanceUsd !== undefined) {
          await step('ai-budget', async () => {
            await vercel.setAiBudget({ projectId: project.id, limitUsd: plan.aiAllowanceUsd, refreshPeriod: 'monthly' });
            return { limitUsd: plan.aiAllowanceUsd };
          });
        }
      }

      // ── 9. Activate ──
      await step('activate', async () => {
        await plane.updateTenant(tenant.id, {
          status: 'active',
          dbUrl,
          domains: plan.dedicated === true ? [`${slug}.${domainBase}`] : [],
          plan: { id: plan.id, name: plan.name, dedicated: plan.dedicated === true },
          features: { ...(plan.features || {}) },
          limits: { ...(plan.limits || {}) },
          ai: { ...(plan.ai || {}) },
          wallet: { allowanceUsd: plan.aiAllowanceUsd ?? 0, usedUsd: 0, periodEnd: null },
          // Non-secret bootstrap metadata for operator Console / SSO login.
          ...(adminSeed && adminSeed.adminUsername ? { adminUsername: String(adminSeed.adminUsername) } : {}),
          ...(adminSeed && adminSeed.adminEmail ? { adminEmail: String(adminSeed.adminEmail) } : (adminEmail ? { adminEmail } : {})),
          ...(adminSeed && adminSeed.companyId ? { companyId: String(adminSeed.companyId) } : {}),
        });
        return { status: 'active' };
      });

      if (typeof notify === 'function') {
        await step('notify', async () => {
          await notify({
            tenant: await plane.getTenant(tenant.id),
            adminEmail: (adminSeed && adminSeed.adminEmail) || adminEmail || null,
            adminUsername: (adminSeed && adminSeed.adminUsername) || 'admin',
            companyId: (adminSeed && adminSeed.companyId) || null,
            // Present only when THIS run generated/used a fresh admin password.
            // Callbacks must deliver it over a secret channel (never logs).
            initialAdminPassword: adminSeed && adminSeed.initialPassword ? String(adminSeed.initialPassword) : null,
          });
        });
      }

      run.state = 'active';
      run.finishedAt = now();
      run.currentStep = null;
      await persistProgress();
      return { ok: true, tenant: await plane.getTenant(tenant.id), run };
    } catch (err) {
      // ── Compensation, reverse order — only what THIS run created ──
      const compensate = async (name, fn) => {
        try {
          await fn();
          run.compensation.push({ name, status: 'ok' });
        } catch (e) {
          run.compensation.push({ name, status: 'failed', error: e instanceof Error ? e.message : String(e) });
        }
      };
      if (created.vercelProjectId && vercel && typeof vercel.deleteProject === 'function') {
        await compensate('delete-vercel-project', () => vercel.deleteProject(created.vercelProjectId));
      }
      if (created.neonProjectId && neon && typeof neon.deleteProject === 'function') {
        await compensate('delete-neon-project', () => neon.deleteProject(created.neonProjectId));
      }
      run.state = 'failed';
      run.error = { step: err && err.step ? err.step : 'unknown', message: err instanceof Error ? err.message : String(err) };
      run.finishedAt = now();
      run.currentStep = null;
      await plane.updateTenant(tenant.id, { status: 'failed', provisioning: progressSnapshot() });
      return { ok: false, state: 'failed', tenant: await plane.getTenant(tenant.id), run, error: run.error };
    }
  }

  async function provisionTenant(input = {}) {
    const slugCheck = validateSlug(input.slug);
    if (!slugCheck.ok) return { ok: false, state: 'rejected', error: slugCheck.error };
    const slug = slugCheck.slug;
    const plan = { ...DEFAULT_PLAN, ...(input.plan || {}) };
    if (plan.dedicated === true) {
      const missing = [];
      if (!domainBase) missing.push('baseDomain');
      if (!platformUrl) missing.push('platformUrl');
      if (!serviceToken) missing.push('serviceToken');
      if (!relaySecret) missing.push('relaySecret');
      if (missing.length > 0) {
        return { ok: false, state: 'rejected', error: `dedicated plans require: ${missing.join(', ')}` };
      }
    }
    const pending = inflight.get(slug);
    if (pending) return pending;
    const promise = runProvision({
      slug,
      plan,
      adminEmail: input.adminEmail || null,
      companyName: input.companyName || input.name || null,
      region: input.region,
      adminPassword: input.adminPassword,
    }).finally(() => inflight.delete(slug));
    inflight.set(slug, promise);
    return promise;
  }

  return {
    provisionTenant,
    plannedStepsFor,
    getRun,
    listRuns,
    buildEnv,
    inspect: () => ({ runs: Object.fromEntries([...runs].map(([id, r]) => [id, { ...r }])), inflight: [...inflight.keys()] }),
  };
}

export { RESERVED_SLUGS, DEFAULT_PLAN };

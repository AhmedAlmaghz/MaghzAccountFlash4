/**
 * Durable provisioning queue + background worker for tenant onboarding.
 *
 * Bridges the HTTP/API surface (which enqueues work and immediately creates a
 * `provisioning` placeholder tenant so the domain resolves with live progress
 * from second zero) and `provisioner.mjs` (the idempotent saga that builds
 * Neon + Vercel resources).
 *
 * Guarantees:
 *  - Idempotent per slug: `store.enqueueProvisionJob` (backed by a partial
 *    unique index on active statuses in PostgreSQL) never creates two active
 *    jobs for the same slug — even across concurrent API instances.
 *  - Immediate visibility: `enqueue` registers/updates the tenant with
 *    `status: 'provisioning'` and a whitelisted progress snapshot before the
 *    job is queued, so `acme.<baseDomain>` never 404s during onboarding.
 *  - Crash-safe claims: `claimNextProvisionJob` uses `FOR UPDATE SKIP LOCKED`
 *    and a lease (`leaseUntil`) so a job claimed by a crashed worker is picked
 *    up again once its lease expires.
 *  - Automatic backoff retries: transient failures requeue the job (up to
 *    `maxAttempts`) while keeping the tenant in `provisioning` state (no
 *    failed-screen flicker); configuration rejections (`state: 'rejected'`)
 *    fail immediately without retries. Only terminal failures mark the tenant
 *    `failed` (which the app renders on the provisioning failed screen).
 *  - Fail-closed on lifecycle boundaries: `suspended` / `archived` tenants are
 *    never resurrected by an enqueue (409); `active` tenants are returned as
 *    `alreadyActive` unless `force === true` is explicitly requested.
 *  - Secret hygiene: job `input` (adminEmail, etc.) and raw `error` strings stay
 *    in the store and are NEVER returned by `getPublicStatus` or written into
 *    `tenant.provisioning`.
 */

import { randomUUID } from 'node:crypto';
import { validateSlug, plannedStepsForPlan } from './provisioner.mjs';
import { isValidAdminPassword } from './tenantBootstrap.mjs';

const DEFAULT_POLL_MS = 2000;
const DEFAULT_LEASE_MS = 15 * 60 * 1000;
const DEFAULT_MAX_ATTEMPTS = 3;
const DEFAULT_RETRY_DELAY_MS = 30_000;
const MAX_RETRY_DELAY_CAP_MS = 10 * 60 * 1000;
const EMAIL_RE = /^[^\s@]{1,64}@[^\s@]{1,190}\.[^\s@]{2,24}$/;
const PLAN_ID_RE = /^[a-zA-Z0-9_-]{1,40}$/;

function publicJob(job, tenantStatus = null) {
  if (!job) return null;
  return {
    id: job.id,
    slug: job.slug,
    status: job.status,
    attempts: job.attempts,
    maxAttempts: job.maxAttempts,
    runAfter: job.runAfter,
    createdAt: job.createdAt,
    startedAt: job.startedAt,
    finishedAt: job.finishedAt,
    tenantStatus,
  };
}

export function createProvisioningQueue({
  plane,
  store,
  provisioner = null,
  now = () => Date.now(),
  leaseMs = DEFAULT_LEASE_MS,
  maxAttempts = DEFAULT_MAX_ATTEMPTS,
  retryDelayMs = DEFAULT_RETRY_DELAY_MS,
  maxRetryDelayMs = MAX_RETRY_DELAY_CAP_MS,
  pollMs = DEFAULT_POLL_MS,
  newTenantId = () => `ten_${randomUUID().replace(/-/g, '').slice(0, 12)}`,
  onEvent = () => {},
} = {}) {
  if (!plane || typeof plane.findTenantBySlug !== 'function' || typeof plane.registerTenant !== 'function' || typeof plane.updateTenant !== 'function') {
    throw new Error('a control-plane surface with findTenantBySlug/registerTenant/updateTenant is required');
  }
  if (!store || typeof store.enqueueProvisionJob !== 'function' || typeof store.claimNextProvisionJob !== 'function') {
    throw new Error('a store with enqueueProvisionJob/claimNextProvisionJob is required');
  }
  const maxTries = Math.max(1, Math.floor(Number(maxAttempts) || DEFAULT_MAX_ATTEMPTS));
  const lease = Math.max(1000, Number(leaseMs) || DEFAULT_LEASE_MS);
  const stats = { enqueued: 0, duplicates: 0, claimed: 0, completed: 0, retried: 0, failed: 0, errors: 0 };
  let running = false;
  let loopPromise = null;
  let wake = null;

  function emit(event) {
    try { onEvent(event); } catch { /* listeners must never break the worker */ }
  }

  function planStepsOf(plan) {
    if (provisioner && typeof provisioner.plannedStepsFor === 'function') {
      return provisioner.plannedStepsFor(plan);
    }
    return plannedStepsForPlan(plan, { hasNotify: false, hasAiBudget: false });
  }

  function planSummary(plan) {
    return {
      id: plan.id || 'starter',
      name: plan.name || plan.id || 'starter',
      dedicated: plan.dedicated === true,
    };
  }

  function planFromTenant(tenant, wallet) {
    const p = tenant.plan || {};
    return {
      id: p.id || 'starter',
      name: p.name || p.id || 'starter',
      dedicated: p.dedicated === true,
      features: { ...(tenant.features || {}) },
      limits: { ...(tenant.limits || {}) },
      ai: { ...(tenant.ai || {}) },
      aiAllowanceUsd: wallet ? Number(wallet.allowanceUsd) || 0 : 0,
    };
  }

  async function markTenantFailed(tenantId, snapshot, fallbackErrorStep = null) {
    if (!tenantId) return;
    try {
      const t = await plane.getTenant(tenantId);
      if (!t || t.status === 'active') return;
      await plane.updateTenant(tenantId, {
        status: 'failed',
        provisioning: {
          state: 'failed',
          currentStep: null,
          completedSteps: Array.isArray(snapshot?.completedSteps) ? snapshot.completedSteps : [],
          failedStep: snapshot?.failedStep ?? fallbackErrorStep,
          plannedSteps: Array.isArray(snapshot?.plannedSteps) ? snapshot.plannedSteps : [],
          startedAt: snapshot?.startedAt ?? now(),
          finishedAt: now(),
        },
      });
    } catch {
      /* status mirroring is best-effort */
    }
  }

  /**
   * Validate + register placeholder + enqueue durably.
   * Returns `{ ok, status, ... }` — `status` is the HTTP status code callers
   * (HMAC endpoint and Console) should return.
   */
  async function enqueue(input = {}) {
    const slugCheck = validateSlug(input.slug);
    if (!slugCheck.ok) return { ok: false, status: 400, error: slugCheck.error };
    const slug = slugCheck.slug;

    const rawAdminEmail = input.adminEmail === undefined || input.adminEmail === null || input.adminEmail === '' ? null : String(input.adminEmail).trim().toLowerCase();
    if (rawAdminEmail && (!EMAIL_RE.test(rawAdminEmail) || rawAdminEmail.length > 254)) {
      return { ok: false, status: 400, error: 'adminEmail is invalid' };
    }
    const rawAdminPassword = input.adminPassword === undefined || input.adminPassword === null || input.adminPassword === ''
      ? null
      : input.adminPassword;
    if (rawAdminPassword !== null && (typeof rawAdminPassword !== 'string' || !isValidAdminPassword(rawAdminPassword))) {
      return { ok: false, status: 400, error: 'adminPassword must be 12-1024 characters and include letters and numbers' };
    }

    let plan = null;
    if (input.plan !== undefined && input.plan !== null) {
      if (typeof input.plan !== 'object' || Array.isArray(input.plan)) {
        return { ok: false, status: 400, error: 'plan must be an object' };
      }
      const id = String(input.plan.id || 'custom');
      if (!PLAN_ID_RE.test(id)) return { ok: false, status: 400, error: 'plan.id is invalid' };
      plan = {
        id,
        name: typeof input.plan.name === 'string' && input.plan.name ? input.plan.name : id,
        dedicated: input.plan.dedicated === true,
        aiAllowanceUsd: input.plan.aiAllowanceUsd !== undefined ? Number(input.plan.aiAllowanceUsd) : undefined,
        features: { ...(input.plan.features || {}) },
        limits: { ...(input.plan.limits || {}) },
        ai: { ...(input.plan.ai || {}) },
      };
      if (plan.aiAllowanceUsd !== undefined && (!Number.isFinite(plan.aiAllowanceUsd) || plan.aiAllowanceUsd < 0)) {
        return { ok: false, status: 400, error: 'plan.aiAllowanceUsd must be a non-negative number' };
      }
    }

    let existing = await plane.findTenantBySlug(slug);
    if (existing && (existing.status === 'suspended' || existing.status === 'archived')) {
      return { ok: false, status: 409, error: 'tenant_suspended_or_archived' };
    }
    if (existing && existing.status === 'active' && input.force !== true) {
      return { ok: true, status: 200, alreadyActive: true, slug, tenantId: existing.id };
    }

    const wallet = existing && typeof store.getWallet === 'function' ? await store.getWallet(existing.id) : null;
    const effectivePlan = plan || (existing ? planFromTenant(existing, wallet) : {
      id: 'starter',
      name: 'Starter',
      dedicated: false,
      features: {},
      limits: {},
      ai: {},
      aiAllowanceUsd: 0,
    });
    const companyName = input.companyName || input.name || (existing && existing.name) || slug;
    const plannedSteps = planStepsOf(effectivePlan);
    const provSnapshot = {
      state: 'running',
      currentStep: null,
      completedSteps: [],
      failedStep: null,
      plannedSteps,
      startedAt: existing?.provisioning?.startedAt ?? now(),
      finishedAt: null,
    };

    let tenantId;
    if (!existing) {
      const tenant = {
        id: newTenantId(),
        slug,
        name: String(companyName),
        status: 'provisioning',
        dbUrl: '',
        // `findTenantByHost` resolves `<slug>.<baseDomain>` via slug fallback;
        // custom domains are only attached once verified/activated.
        domains: [],
        readOnly: false,
        plan: planSummary(effectivePlan),
        features: { ...effectivePlan.features },
        limits: { ...effectivePlan.limits },
        ai: { ...effectivePlan.ai },
        provisioning: provSnapshot,
        wallet: { allowanceUsd: effectivePlan.aiAllowanceUsd ?? 0, usedUsd: 0, periodEnd: null },
      };
      try {
        await plane.registerTenant(tenant);
        tenantId = tenant.id;
      } catch (err) {
        // Another concurrent enqueue for the same slug won registration.
        existing = await plane.findTenantBySlug(slug);
        if (!existing) throw err;
        tenantId = existing.id;
      }
    }
    if (existing) {
      const patch = {
        status: 'provisioning',
        readOnly: false,
        name: String(companyName),
        provisioning: provSnapshot,
      };
      if (plan) {
        patch.plan = planSummary(plan);
        patch.features = { ...plan.features };
        patch.limits = { ...plan.limits };
        patch.ai = { ...plan.ai };
      }
      await plane.updateTenant(existing.id, patch);
      tenantId = existing.id;
    }

    const created = await store.enqueueProvisionJob({
      job: {
        id: `prov_${randomUUID()}`,
        slug,
        maxAttempts: maxTries,
        runAfter: now(),
        createdAt: now(),
      },
      input: {
        plan: effectivePlan,
        companyName: String(companyName),
        adminEmail: rawAdminEmail,
        ...(rawAdminPassword ? { adminPassword: rawAdminPassword } : {}),
        region: typeof input.region === 'string' && input.region ? input.region : undefined,
      },
    });
    const activeJob = created.existing || created.job;
    if (created.existing) stats.duplicates += 1;
    else stats.enqueued += 1;
    emit({ type: 'provision-enqueued', jobId: activeJob.id, slug, duplicate: Boolean(created.existing) });
    return {
      ok: true,
      status: 202,
      queued: true,
      duplicate: Boolean(created.existing),
      jobId: activeJob.id,
      jobStatus: activeJob.status,
      slug,
      tenantId,
    };
  }

  async function getPublicStatus({ jobId = '', slug = '' } = {}) {
    let job = null;
    if (jobId) job = await store.getProvisionJob(String(jobId));
    if (!job && slug) {
      const s = String(slug).trim().toLowerCase();
      job = await store.findActiveProvisionJobBySlug(s);
      if (!job && typeof store.listProvisionJobs === 'function') {
        const recent = await store.listProvisionJobs({ limit: 200 });
        job = recent.find((j) => j.slug === s) || null;
      }
    }
    if (!job) return null;
    const tenant = await plane.findTenantBySlug(job.slug);
    return publicJob(job, tenant ? String(tenant.status || '') : null);
  }

  async function runOnce() {
    // Enqueuer-only instances (no adapters configured) never claim work that a
    // real worker process is responsible for executing.
    if (!provisioner || typeof provisioner.provisionTenant !== 'function') return null;
    const job = await store.claimNextProvisionJob({ now: now(), leaseMs: lease });
    if (!job) return null;
    stats.claimed += 1;
    emit({ type: 'provision-claimed', jobId: job.id, slug: job.slug, attempt: job.attempts });

    let result = null;
    let thrown = null;
    try {
      const payload = job.payload || {};
      result = await provisioner.provisionTenant({
        slug: job.slug,
        plan: payload.plan,
        companyName: payload.companyName,
        adminEmail: payload.adminEmail,
        adminPassword: payload.adminPassword || undefined,
        region: payload.region,
      });
    } catch (err) {
      thrown = err instanceof Error ? err.message : String(err);
    }

    if (result && result.ok === true) {
      const updated = await store.completeProvisionJob(job.id, {
        status: 'completed',
        result: { tenantId: result.tenant?.id || null, alreadyActive: Boolean(result.alreadyActive) },
        finishedAt: now(),
      });
      stats.completed += 1;
      emit({ type: 'provision-completed', job: updated || job });
      return updated || job;
    }

    const rawErr = thrown || result?.error?.message || (typeof result?.error === 'string' ? result.error : null) || 'provisioning failed';
    const message = String(rawErr).replace(/:\/\/[^@/]*@/g, '://***@').slice(0, 500);
    const permanent = !thrown && result?.state === 'rejected';

    if (!permanent && job.attempts < job.maxAttempts) {
      const delay = Math.min(retryDelayMs * Math.pow(2, Math.max(0, job.attempts - 1)), Math.max(retryDelayMs, maxRetryDelayMs));
      const requeued = await store.requeueProvisionJob(job.id, { runAfter: now() + delay, error: message });
      // Keep the tenant on the live `provisioning` screen while auto-retry is pending.
      try {
        const t = await plane.findTenantBySlug(job.slug);
        if (t && t.status !== 'active' && t.status !== 'suspended' && t.status !== 'archived') {
          await plane.updateTenant(t.id, {
            status: 'provisioning',
            provisioning: {
              ...(t.provisioning || {}),
              state: 'running',
              currentStep: null,
              failedStep: null,
              finishedAt: null,
            },
          });
        }
      } catch {
        /* best-effort */
      }
      stats.retried += 1;
      emit({ type: 'provision-retry', job: requeued || job, runAfter: now() + delay });
      return requeued || job;
    }

    const failedJob = await store.completeProvisionJob(job.id, {
      status: 'failed',
      error: message,
      finishedAt: now(),
    });
    const tenant = await plane.findTenantBySlug(job.slug);
    const errStep = result?.error && typeof result.error === 'object' ? result.error.step : null;
    await markTenantFailed(
      tenant?.id,
      {
        ...(tenant?.provisioning || {}),
        failedStep: tenant?.provisioning?.failedStep || (errStep && errStep !== 'unknown' ? errStep : null),
      },
      null,
    );
    stats.failed += 1;
    emit({ type: 'provision-failed', job: failedJob || job });
    return failedJob || job;
  }

  async function drain({ max = Infinity } = {}) {
    const limit = Number.isFinite(max) ? Math.max(0, Math.floor(max)) : Infinity;
    const processed = [];
    while (processed.length < limit) {
      const done = await runOnce();
      if (!done) break;
      processed.push(done);
    }
    return processed;
  }

  function wait(ms) {
    return new Promise((resolve) => {
      let settled = false;
      let timer = null;
      const done = () => {
        if (settled) return;
        settled = true;
        if (timer) clearTimeout(timer);
        if (wake === done) wake = null;
        resolve();
      };
      timer = setTimeout(done, Math.max(0, Number(ms) || 0));
      if (typeof timer.unref === 'function') timer.unref();
      wake = done;
    });
  }

  function start() {
    if (running) return;
    if (!provisioner || typeof provisioner.provisionTenant !== 'function') return;
    running = true;
    loopPromise = (async () => {
      while (running) {
        try {
          const done = await runOnce();
          if (done && done.status !== 'queued') continue;
        } catch (err) {
          stats.errors += 1;
          emit({ type: 'provision-worker-error', error: err instanceof Error ? err.message : String(err) });
        }
        if (!running) break;
        await wait(pollMs);
      }
    })();
  }

  async function stop() {
    running = false;
    if (wake) wake();
    if (loopPromise) {
      try { await loopPromise; } catch { /* reported via onEvent */ }
      loopPromise = null;
    }
  }

  async function listRecent({ limit = 20 } = {}) {
    if (typeof store.listProvisionJobs !== 'function') return [];
    const jobs = await store.listProvisionJobs({ limit });
    return jobs.map((j) => publicJob(j));
  }

  return {
    enqueue,
    runOnce,
    drain,
    start,
    stop,
    getPublicStatus,
    listRecent,
    isRunning: () => running,
    hasExecutor: () => Boolean(provisioner && typeof provisioner.provisionTenant === 'function'),
    inspect: () => ({ running, stats: { ...stats } }),
  };
}

export {
  DEFAULT_LEASE_MS,
  DEFAULT_MAX_ATTEMPTS,
  DEFAULT_RETRY_DELAY_MS,
};

/**
 * State stores for the reference control plane.
 *
 * The control plane keeps its business logic (pricing, validation, HMAC auth,
 * handoff signing) in `controlPlane.mjs` and delegates ALL mutable state to a
 * store with a small domain interface:
 *
 *   tenants     getTenant / findTenantBySlug / findTenantByDomain /
 *               registerTenant / updateTenant
 *   wallets     getWallet (balance + hold/settle primitives below)
 *   AI holds    findReservation / authorizeHold / settleReservation
 *   usage       recordUsage (idempotent by idempotencyKey) /
 *               getComputeUsage (sandbox compute minutes per period)
 *   handoff     consumeHandoffNonce (single-use nonce, tenant must exist)
 *   jobs        findJobByRequest / createJob / getJob /
 *               claimNextJob / completeJob
 *   provision   enqueueProvisionJob / getProvisionJob /
 *               findActiveProvisionJobBySlug / claimNextProvisionJob /
 *               requeueProvisionJob / completeProvisionJob / listProvisionJobs
 *               (durable platform provisioning queue — separate from tenant
 *               sandbox jobs so `/internal/jobs` never exposes them; input
 *               payloads are only returned by claimNextProvisionJob to workers)
 *   diagnostics inspect
 *
 * Two implementations are provided:
 *
 *   createMemoryStore({ tenants })  synchronous, in-process — used by the
 *                                   contract tests and the local demo runner.
 *   createPgStore({ pool })         PostgreSQL (pg Pool), transactional:
 *                                   wallet holds use SELECT … FOR UPDATE and
 *                                   idempotency relies on unique constraints,
 *                                   so concurrent requests are safe across
 *                                   processes. Run `ensureControlPlaneSchema`
 *                                   once against the control-plane database.
 *
 * Methods are sync on the memory store and async on the PG store; the control
 * plane awaits every store call, so both behave identically over HTTP.
 */

const ROUND = 1e6;
const EPSILON = 1e-9;

function roundUsd(n) {
  return Math.round((Number(n) || 0) * ROUND) / ROUND;
}

function remainingOfWallet(w) {
  if (!w) return 0;
  return Math.max(0, roundUsd(w.allowanceUsd - w.usedUsd - w.reservedUsd));
}

function walletFromInput(w) {
  const src = w || {};
  return {
    allowanceUsd: Number(src.allowanceUsd ?? 0),
    usedUsd: Number(src.usedUsd ?? 0),
    reservedUsd: 0,
    periodEnd: src.periodEnd ?? null,
  };
}

function cloneWallet(w) {
  return {
    allowanceUsd: Number(w.allowanceUsd ?? 0),
    usedUsd: Number(w.usedUsd ?? 0),
    reservedUsd: Number(w.reservedUsd ?? 0),
    periodEnd: w.periodEnd ?? null,
  };
}

// ─────────────────────────────────────────────────────────────────────────────
// Memory store
// ─────────────────────────────────────────────────────────────────────────────

export function createMemoryStore({ tenants = [] } = {}) {
  const byId = new Map();
  const bySlug = new Map();
  const byDomain = new Map();
  const wallets = new Map();
  /** requestId → { reservationId, tenantId, amountUsd, status, result } */
  const reservations = new Map();
  const usedNonces = new Set();
  const usageKeys = new Set();
  const usageEvents = [];
  const jobs = new Map();
  const jobsByRequest = new Map();
  /** jobId → payload (kept out of the public job shape; only the worker sees it) */
  const jobPayloads = new Map();
  const provJobs = new Map();
  /** provJobId → internal input (plan, companyName, adminEmail, region) — never serialized to clients */
  const provJobInputs = new Map();

  const ACTIVE_PROV_STATUSES = new Set(['queued', 'running']);

  function activeProvJobForSlug(slug) {
    const s = String(slug || '').trim().toLowerCase();
    for (const job of provJobs.values()) {
      if (job.slug === s && ACTIVE_PROV_STATUSES.has(job.status)) return job;
    }
    return null;
  }

  function indexTenant(t) {
    byId.set(t.id, t);
    if (t.slug) bySlug.set(String(t.slug).trim().toLowerCase(), t);
    for (const d of t.domains || []) byDomain.set(String(d).trim().toLowerCase(), t);
  }

  for (const t of tenants) {
    indexTenant(t);
    wallets.set(t.id, walletFromInput(t.wallet));
  }

  function getTenant(tenantId) {
    return byId.get(String(tenantId || '')) || null;
  }

  function findTenantBySlug(slug) {
    return bySlug.get(String(slug || '').trim().toLowerCase()) || null;
  }

  function findTenantByDomain(host) {
    return byDomain.get(String(host || '').trim().toLowerCase()) || null;
  }

  function registerTenant(tenant) {
    if (!tenant || typeof tenant !== 'object' || !tenant.id) throw new Error('tenant id is required');
    if (byId.has(tenant.id)) throw new Error(`tenant already exists: ${tenant.id}`);
    const slug = tenant.slug ? String(tenant.slug).trim().toLowerCase() : '';
    if (slug && bySlug.has(slug)) throw new Error(`tenant slug already exists: ${slug}`);
    indexTenant(tenant);
    wallets.set(tenant.id, walletFromInput(tenant.wallet));
    return tenant;
  }

  function updateTenant(tenantId, patch = {}) {
    const t = byId.get(String(tenantId || ''));
    if (!t) return null;
    if (patch.slug !== undefined) {
      const nextSlug = String(patch.slug || '').trim().toLowerCase();
      if (nextSlug && nextSlug !== t.slug) {
        if (bySlug.has(nextSlug)) throw new Error(`tenant slug already exists: ${nextSlug}`);
        if (t.slug) bySlug.delete(String(t.slug).trim().toLowerCase());
        t.slug = nextSlug;
        bySlug.set(nextSlug, t);
      }
    }
    if (patch.domains !== undefined) {
      for (const d of t.domains || []) byDomain.delete(String(d).trim().toLowerCase());
      t.domains = Array.isArray(patch.domains) ? patch.domains : [];
      for (const d of t.domains) byDomain.set(String(d).trim().toLowerCase(), t);
    }
    for (const [key, value] of Object.entries(patch)) {
      if (key === 'slug' || key === 'domains' || key === 'id') continue;
      t[key] = value;
    }
    if (patch.wallet !== undefined) {
      const w = patch.wallet || {};
      const prev = wallets.get(t.id) || { reservedUsd: 0 };
      wallets.set(t.id, {
        allowanceUsd: Number(w.allowanceUsd ?? prev.allowanceUsd ?? 0),
        usedUsd: Number(w.usedUsd ?? prev.usedUsd ?? 0),
        reservedUsd: prev.reservedUsd || 0,
        periodEnd: w.periodEnd ?? prev.periodEnd ?? null,
      });
    }
    return t;
  }

  function getWallet(tenantId) {
    const w = wallets.get(String(tenantId || ''));
    return w ? cloneWallet(w) : null;
  }

  function findReservation(requestId) {
    const r = reservations.get(requestId);
    return r ? { ...r } : null;
  }

  function authorizeHold({ requestId, reservationId, tenantId, amountUsd }) {
    const existing = reservations.get(requestId);
    if (existing) return { outcome: 'existing', reservationId: existing.reservationId };
    const wallet = wallets.get(tenantId);
    if (!wallet) return { outcome: 'insufficient', remainingUsd: 0 };
    const amount = roundUsd(amountUsd);
    const available = roundUsd(wallet.allowanceUsd - wallet.usedUsd - wallet.reservedUsd);
    if (amount > available + EPSILON) return { outcome: 'insufficient', remainingUsd: Math.max(0, available) };
    wallet.reservedUsd = roundUsd(wallet.reservedUsd + amount);
    reservations.set(requestId, {
      reservationId,
      tenantId,
      amountUsd: amount,
      status: 'held',
      result: null,
    });
    return { outcome: 'held', reservationId, remainingUsd: remainingOfWallet(wallet) };
  }

  function settleReservation({ requestId, failed, chargedUsd }) {
    const r = reservations.get(requestId);
    if (!r) return { outcome: 'unknown' };
    if (r.status !== 'held') return { outcome: 'existing', result: r.result };
    const wallet = wallets.get(r.tenantId) || { allowanceUsd: 0, usedUsd: 0, reservedUsd: 0, periodEnd: null };
    wallet.reservedUsd = Math.max(0, roundUsd(wallet.reservedUsd - r.amountUsd));
    const charge = failed ? 0 : roundUsd(chargedUsd);
    wallet.usedUsd = roundUsd(wallet.usedUsd + charge);
    r.status = failed ? 'released' : 'committed';
    r.result = { ok: true, remainingUsd: remainingOfWallet(wallet), chargedUsd: charge };
    return { outcome: 'settled', result: r.result };
  }

  function recordUsage(events) {
    let accepted = 0;
    for (const event of events) {
      const key = event && event.idempotencyKey ? String(event.idempotencyKey) : null;
      if (key) {
        if (usageKeys.has(key)) continue;
        usageKeys.add(key);
      }
      usageEvents.push(event);
      accepted += 1;
    }
    return accepted;
  }

  function getComputeUsage(tenantId, period) {
    let sum = 0;
    for (const e of usageEvents) {
      if (!e || e.kind !== 'sandbox.compute') continue;
      if (tenantId && e.tenantId !== tenantId) continue;
      if (period && e.period !== period) continue;
      const q = Number(e.qty);
      if (Number.isFinite(q) && q > 0) sum += q;
    }
    return sum;
  }

  function consumeHandoffNonce(nonce, tenantId) {
    if (!nonce || !tenantId) return false;
    if (!byId.has(tenantId)) return false;
    if (usedNonces.has(nonce)) return false;
    usedNonces.add(nonce);
    return true;
  }

  function findJobByRequest(requestId) {
    const id = jobsByRequest.get(requestId);
    return id ? jobs.get(id) || null : null;
  }

  function createJob({ requestId, job, payload = null }) {
    const existing = findJobByRequest(requestId);
    if (existing) return { existing };
    jobs.set(job.id, job);
    jobsByRequest.set(requestId, job.id);
    jobPayloads.set(job.id, payload ?? null);
    return { job };
  }

  function getJob(jobId, tenantId) {
    const job = jobs.get(jobId);
    if (!job || (tenantId && job.tenantId !== tenantId)) return null;
    return job;
  }

  /** Claim the oldest queued job (FIFO by insertion) and mark it running. */
  function claimNextJob({ now = Date.now() } = {}) {
    for (const job of jobs.values()) {
      if (job.status !== 'queued') continue;
      job.status = 'running';
      job.startedAt = now;
      return { ...job, payload: jobPayloads.get(job.id) ?? null };
    }
    return null;
  }

  /** Finish a running job. Returns the updated job, or null if it is not running. */
  function completeJob(jobId, { status, result = null, error = null, finishedAt = Date.now() } = {}) {
    const job = jobs.get(String(jobId || ''));
    if (!job || job.status !== 'running') return null;
    if (status !== 'completed' && status !== 'failed' && status !== 'canceled') {
      throw new Error(`invalid job status: ${status}`);
    }
    job.status = status;
    job.result = result ?? null;
    job.error = error ?? null;
    job.finishedAt = finishedAt;
    return { ...job };
  }

  function enqueueProvisionJob({ job, input = null }) {
    if (!job || !job.id || !job.slug) throw new Error('provision job id and slug are required');
    const active = activeProvJobForSlug(job.slug);
    if (active) return { existing: { ...active } };
    const rec = {
      id: String(job.id),
      slug: String(job.slug).trim().toLowerCase(),
      status: 'queued',
      attempts: 0,
      maxAttempts: Math.max(1, Math.floor(Number(job.maxAttempts) || 3)),
      runAfter: Number(job.runAfter) || 0,
      leaseUntil: 0,
      createdAt: job.createdAt ?? Date.now(),
      startedAt: null,
      finishedAt: null,
      result: null,
      error: null,
    };
    if (provJobs.has(rec.id)) throw new Error(`provision job already exists: ${rec.id}`);
    provJobs.set(rec.id, rec);
    provJobInputs.set(rec.id, input ?? null);
    return { job: { ...rec } };
  }

  function getProvisionJob(jobId) {
    const job = provJobs.get(String(jobId || ''));
    return job ? { ...job } : null;
  }

  function findActiveProvisionJobBySlug(slug) {
    const active = activeProvJobForSlug(slug);
    return active ? { ...active } : null;
  }

  /** Atomic claim (single-threaded JS): oldest ready queued job, or a running job whose lease expired (crash recovery). */
  function claimNextProvisionJob({ now = Date.now(), leaseMs = 15 * 60 * 1000 } = {}) {
    for (const job of provJobs.values()) {
      const readyQueued = job.status === 'queued' && (job.runAfter || 0) <= now;
      const staleLease = job.status === 'running' && job.leaseUntil > 0 && job.leaseUntil < now;
      if (!readyQueued && !staleLease) continue;
      job.status = 'running';
      job.attempts += 1;
      job.startedAt = job.startedAt ?? now;
      job.leaseUntil = now + Math.max(1000, Number(leaseMs) || 15 * 60 * 1000);
      return { ...job, payload: provJobInputs.get(job.id) ?? null };
    }
    return null;
  }

  function requeueProvisionJob(jobId, { runAfter = 0, error = null } = {}) {
    const job = provJobs.get(String(jobId || ''));
    if (!job || job.status !== 'running') return null;
    job.status = 'queued';
    job.runAfter = Number(runAfter) || 0;
    job.leaseUntil = 0;
    job.error = error === null || error === undefined ? null : String(error);
    return { ...job };
  }

  function completeProvisionJob(jobId, { status, result = null, error = null, finishedAt = Date.now() } = {}) {
    if (status !== 'completed' && status !== 'failed') {
      throw new Error(`invalid provision job terminal status: ${status}`);
    }
    const job = provJobs.get(String(jobId || ''));
    if (!job || job.status !== 'running') return null;
    job.status = status;
    job.result = result ?? null;
    job.error = error === null || error === undefined ? null : String(error);
    job.finishedAt = finishedAt;
    job.leaseUntil = 0;
    // Scrub one-time bootstrap secret from job input on terminal completion —
    // terminal jobs are never claimed again, and plaintext passwords must not
    // linger in the queue table.
    const inp = provJobInputs.get(job.id);
    if (inp && typeof inp === 'object' && 'adminPassword' in inp) {
      const rest = { ...inp };
      delete rest.adminPassword;
      provJobInputs.set(job.id, rest);
    }
    return { ...job };
  }

  function listProvisionJobs({ limit = 50 } = {}) {
    const n = Math.max(0, Math.floor(Number(limit) || 50));
    return [...provJobs.values()].slice(-n).reverse().map((j) => ({ ...j }));
  }

  function inspect() {
    return {
      wallets: Object.fromEntries([...wallets].map(([id, w]) => [id, cloneWallet(w)])),
      reservations: Object.fromEntries([...reservations].map(([id, r]) => [id, { ...r }])),
      usageEvents: usageEvents.length,
      jobs: Object.fromEntries([...jobs].map(([id, j]) => [id, { ...j }])),
      provisionJobs: Object.fromEntries([...provJobs].map(([id, j]) => [id, { ...j }])),
      tenants: Object.fromEntries([...byId].map(([id, t]) => [id, { ...t }])),
    };
  }

  function listTenants() {
    return [...byId.values()].map((t) => structuredClone(t));
  }

  return {
    kind: 'memory',
    getTenant,
    listTenants,
    findTenantBySlug,
    findTenantByDomain,
    registerTenant,
    updateTenant,
    getWallet,
    findReservation,
    authorizeHold,
    settleReservation,
    recordUsage,
    getComputeUsage,
    consumeHandoffNonce,
    findJobByRequest,
    createJob,
    getJob,
    claimNextJob,
    completeJob,
    enqueueProvisionJob,
    getProvisionJob,
    findActiveProvisionJobBySlug,
    claimNextProvisionJob,
    requeueProvisionJob,
    completeProvisionJob,
    listProvisionJobs,
    inspect,
  };
}

// ─────────────────────────────────────────────────────────────────────────────
// PostgreSQL store
// ─────────────────────────────────────────────────────────────────────────────

/** Idempotent DDL for the control-plane database (own database, never a tenant DB). */
export const CONTROL_PLANE_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS cp_tenants (
  id text PRIMARY KEY,
  slug text UNIQUE,
  domains jsonb NOT NULL DEFAULT '[]'::jsonb,
  data jsonb NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS cp_tenants_domains_gin_idx ON cp_tenants USING gin (domains);

CREATE TABLE IF NOT EXISTS cp_wallets (
  tenant_id text PRIMARY KEY REFERENCES cp_tenants(id) ON DELETE CASCADE,
  allowance_usd numeric(18,6) NOT NULL DEFAULT 0,
  used_usd numeric(18,6) NOT NULL DEFAULT 0,
  reserved_usd numeric(18,6) NOT NULL DEFAULT 0,
  period_end text NULL
);

CREATE TABLE IF NOT EXISTS cp_reservations (
  request_id text PRIMARY KEY,
  reservation_id text NOT NULL UNIQUE,
  tenant_id text NOT NULL REFERENCES cp_tenants(id) ON DELETE CASCADE,
  amount_usd numeric(18,6) NOT NULL,
  status text NOT NULL DEFAULT 'held',
  result jsonb NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS cp_reservations_tenant_idx ON cp_reservations (tenant_id);

CREATE TABLE IF NOT EXISTS cp_usage_events (
  id bigserial PRIMARY KEY,
  idempotency_key text UNIQUE NULL,
  tenant_id text NULL,
  kind text NULL,
  qty numeric NULL,
  at timestamptz NULL,
  payload jsonb NOT NULL,
  received_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS cp_usage_events_tenant_idx ON cp_usage_events (tenant_id);

CREATE TABLE IF NOT EXISTS cp_handoff_nonces (
  nonce text PRIMARY KEY,
  tenant_id text NOT NULL,
  used_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS cp_jobs (
  id text PRIMARY KEY,
  request_id text NOT NULL UNIQUE,
  tenant_id text NOT NULL REFERENCES cp_tenants(id) ON DELETE CASCADE,
  user_id text NULL,
  company_id text NULL,
  kind text NOT NULL,
  est_minutes integer NOT NULL,
  status text NOT NULL DEFAULT 'queued',
  payload jsonb NULL,
  result jsonb NULL,
  error text NULL,
  created_at timestamptz NOT NULL,
  started_at timestamptz NULL,
  finished_at timestamptz NULL
);
CREATE INDEX IF NOT EXISTS cp_jobs_tenant_idx ON cp_jobs (tenant_id);

CREATE TABLE IF NOT EXISTS cp_provision_jobs (
  id text PRIMARY KEY,
  slug text NOT NULL,
  status text NOT NULL DEFAULT 'queued',
  attempts integer NOT NULL DEFAULT 0,
  max_attempts integer NOT NULL DEFAULT 3,
  run_after bigint NOT NULL DEFAULT 0,
  lease_until bigint NOT NULL DEFAULT 0,
  input jsonb NULL,
  result jsonb NULL,
  error text NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  started_at timestamptz NULL,
  finished_at timestamptz NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS cp_provision_jobs_active_slug_idx
  ON cp_provision_jobs (slug) WHERE status IN ('queued', 'running');
CREATE INDEX IF NOT EXISTS cp_provision_jobs_claim_idx
  ON cp_provision_jobs (status, run_after);
`;

export async function ensureControlPlaneSchema(pool) {
  if (!pool || typeof pool.query !== 'function') throw new Error('ensureControlPlaneSchema requires a pg Pool');
  await pool.query(CONTROL_PLANE_SCHEMA_SQL);
}

function toMs(value) {
  if (value === null || value === undefined) return null;
  if (typeof value === 'number') return value;
  if (value instanceof Date) return value.getTime();
  const d = new Date(value);
  return Number.isNaN(d.getTime()) ? null : d.getTime();
}

function toIsoOrNull(value) {
  if (value === null || value === undefined) return null;
  if (value instanceof Date) return value.toISOString();
  const d = new Date(value);
  return Number.isNaN(d.getTime()) ? null : d.toISOString();
}

function mapJobRow(row) {
  return {
    id: row.id,
    tenantId: row.tenant_id,
    userId: row.user_id ?? null,
    companyId: row.company_id ?? null,
    kind: row.kind,
    estMinutes: row.est_minutes,
    status: row.status,
    createdAt: toMs(row.created_at),
    startedAt: toMs(row.started_at),
    finishedAt: toMs(row.finished_at),
    result: row.result ?? null,
    error: row.error ?? null,
  };
}

function mapProvisionJobRow(row) {
  return {
    id: row.id,
    slug: row.slug,
    status: row.status,
    attempts: Number(row.attempts) || 0,
    maxAttempts: Number(row.max_attempts) || 0,
    runAfter: Number(row.run_after) || 0,
    leaseUntil: Number(row.lease_until) || 0,
    createdAt: toMs(row.created_at),
    startedAt: toMs(row.started_at),
    finishedAt: toMs(row.finished_at),
    result: row.result ?? null,
    error: row.error ?? null,
  };
}

function mapWalletRow(row) {
  if (!row) return null;
  return {
    allowanceUsd: Number(row.allowance_usd),
    usedUsd: Number(row.used_usd),
    reservedUsd: Number(row.reserved_usd),
    periodEnd: row.period_end ?? null,
  };
}

export function createPgStore({ pool } = {}) {
  if (!pool || typeof pool.query !== 'function' || typeof pool.connect !== 'function') {
    throw new Error('createPgStore requires a pg Pool');
  }

  async function withTx(fn) {
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const out = await fn(client);
      await client.query('COMMIT');
      return out;
    } catch (err) {
      try { await client.query('ROLLBACK'); } catch { /* ignore */ }
      throw err;
    } finally {
      client.release();
    }
  }

  async function getTenant(tenantId) {
    const res = await pool.query('SELECT data FROM cp_tenants WHERE id = $1', [String(tenantId || '')]);
    return res.rowCount > 0 ? res.rows[0].data : null;
  }

  async function listTenants() {
    const res = await pool.query('SELECT data FROM cp_tenants ORDER BY updated_at DESC, created_at DESC');
    return res.rows.map((r) => r.data);
  }

  async function findTenantBySlug(slug) {
    const s = String(slug || '').trim().toLowerCase();
    if (!s) return null;
    const res = await pool.query('SELECT data FROM cp_tenants WHERE slug = $1', [s]);
    return res.rowCount > 0 ? res.rows[0].data : null;
  }

  async function findTenantByDomain(host) {
    const h = String(host || '').trim().toLowerCase();
    if (!h) return null;
    const res = await pool.query(
      `SELECT data FROM cp_tenants
       WHERE EXISTS (
         SELECT 1 FROM jsonb_array_elements_text(domains) AS d(domain)
         WHERE lower(d.domain) = $1
       )
       LIMIT 1`,
      [h],
    );
    return res.rowCount > 0 ? res.rows[0].data : null;
  }

  async function registerTenant(tenant) {
    if (!tenant || typeof tenant !== 'object' || !tenant.id) throw new Error('tenant id is required');
    const slug = tenant.slug ? String(tenant.slug).trim().toLowerCase() : null;
    const domains = Array.isArray(tenant.domains) ? tenant.domains : [];
    const wallet = walletFromInput(tenant.wallet);
    try {
      await withTx(async (client) => {
        const dupId = await client.query('SELECT 1 FROM cp_tenants WHERE id = $1', [tenant.id]);
        if (dupId.rowCount > 0) throw new Error(`tenant already exists: ${tenant.id}`);
        if (slug) {
          const dupSlug = await client.query('SELECT 1 FROM cp_tenants WHERE slug = $1', [slug]);
          if (dupSlug.rowCount > 0) throw new Error(`tenant slug already exists: ${slug}`);
        }
        await client.query(
          'INSERT INTO cp_tenants (id, slug, domains, data) VALUES ($1, $2, $3::jsonb, $4::jsonb)',
          [tenant.id, slug, JSON.stringify(domains), JSON.stringify(tenant)],
        );
        await client.query(
          `INSERT INTO cp_wallets (tenant_id, allowance_usd, used_usd, reserved_usd, period_end)
           VALUES ($1, $2, $3, $4, $5)`,
          [tenant.id, wallet.allowanceUsd, wallet.usedUsd, wallet.reservedUsd, wallet.periodEnd],
        );
      });
    } catch (err) {
      if (err && err.code === '23505') {
        const constraint = String(err.constraint || '');
        throw new Error(constraint.includes('slug')
          ? `tenant slug already exists: ${slug}`
          : `tenant already exists: ${tenant.id}`);
      }
      throw err;
    }
    return tenant;
  }

  async function updateTenant(tenantId, patch = {}) {
    try {
      return await withTx(async (client) => {
        const res = await client.query('SELECT data FROM cp_tenants WHERE id = $1 FOR UPDATE', [tenantId]);
        if (res.rowCount === 0) return null;
        const t = res.rows[0].data || {};
        if (patch.slug !== undefined) {
          const nextSlug = String(patch.slug || '').trim().toLowerCase();
          if (nextSlug && nextSlug !== t.slug) {
            const dup = await client.query('SELECT 1 FROM cp_tenants WHERE slug = $1 AND id <> $2', [nextSlug, tenantId]);
            if (dup.rowCount > 0) throw new Error(`tenant slug already exists: ${nextSlug}`);
            t.slug = nextSlug;
          }
        }
        if (patch.domains !== undefined) {
          t.domains = Array.isArray(patch.domains) ? patch.domains : [];
        }
        for (const [key, value] of Object.entries(patch)) {
          if (key === 'slug' || key === 'domains' || key === 'id') continue;
          t[key] = value;
        }
        if (patch.wallet !== undefined) {
          const w = patch.wallet || {};
          const prevRes = await client.query(
            'SELECT allowance_usd, used_usd, reserved_usd, period_end FROM cp_wallets WHERE tenant_id = $1 FOR UPDATE',
            [tenantId],
          );
          const prev = mapWalletRow(prevRes.rows[0]) || { allowanceUsd: 0, usedUsd: 0, reservedUsd: 0, periodEnd: null };
          const next = {
            allowanceUsd: Number(w.allowanceUsd ?? prev.allowanceUsd),
            usedUsd: Number(w.usedUsd ?? prev.usedUsd),
            reservedUsd: prev.reservedUsd || 0,
            periodEnd: w.periodEnd ?? prev.periodEnd ?? null,
          };
          await client.query(
            `INSERT INTO cp_wallets (tenant_id, allowance_usd, used_usd, reserved_usd, period_end)
             VALUES ($1, $2, $3, $4, $5)
             ON CONFLICT (tenant_id) DO UPDATE SET
               allowance_usd = EXCLUDED.allowance_usd,
               used_usd = EXCLUDED.used_usd,
               reserved_usd = EXCLUDED.reserved_usd,
               period_end = EXCLUDED.period_end`,
            [tenantId, next.allowanceUsd, next.usedUsd, next.reservedUsd, next.periodEnd],
          );
        }
        const slug = t.slug ? String(t.slug).trim().toLowerCase() : null;
        const domains = Array.isArray(t.domains) ? t.domains : [];
        await client.query(
          'UPDATE cp_tenants SET slug = $2, domains = $3::jsonb, data = $4::jsonb, updated_at = now() WHERE id = $1',
          [tenantId, slug, JSON.stringify(domains), JSON.stringify(t)],
        );
        return t;
      });
    } catch (err) {
      if (err && err.code === '23505') {
        throw new Error(`tenant slug already exists: ${String(patch.slug || '').trim().toLowerCase()}`);
      }
      throw err;
    }
  }

  async function getWallet(tenantId) {
    const res = await pool.query(
      'SELECT allowance_usd, used_usd, reserved_usd, period_end FROM cp_wallets WHERE tenant_id = $1',
      [String(tenantId || '')],
    );
    return res.rowCount > 0 ? mapWalletRow(res.rows[0]) : null;
  }

  async function findReservation(requestId) {
    const res = await pool.query(
      'SELECT reservation_id, tenant_id, amount_usd, status, result FROM cp_reservations WHERE request_id = $1',
      [requestId],
    );
    if (res.rowCount === 0) return null;
    const r = res.rows[0];
    return {
      reservationId: r.reservation_id,
      tenantId: r.tenant_id,
      amountUsd: Number(r.amount_usd),
      status: r.status,
      result: r.result ?? null,
    };
  }

  async function authorizeHold({ requestId, reservationId, tenantId, amountUsd }) {
    try {
      return await withTx(async (client) => {
        const existing = await client.query(
          'SELECT reservation_id FROM cp_reservations WHERE request_id = $1',
          [requestId],
        );
        if (existing.rowCount > 0) {
          return { outcome: 'existing', reservationId: existing.rows[0].reservation_id };
        }
        const walletRes = await client.query(
          'SELECT allowance_usd, used_usd, reserved_usd FROM cp_wallets WHERE tenant_id = $1 FOR UPDATE',
          [tenantId],
        );
        if (walletRes.rowCount === 0) return { outcome: 'insufficient', remainingUsd: 0 };
        const w = mapWalletRow(walletRes.rows[0]);
        const amount = roundUsd(amountUsd);
        const available = roundUsd(w.allowanceUsd - w.usedUsd - w.reservedUsd);
        if (amount > available + EPSILON) return { outcome: 'insufficient', remainingUsd: Math.max(0, available) };
        const nextReserved = roundUsd(w.reservedUsd + amount);
        await client.query('UPDATE cp_wallets SET reserved_usd = $2 WHERE tenant_id = $1', [tenantId, nextReserved]);
        await client.query(
          `INSERT INTO cp_reservations (request_id, reservation_id, tenant_id, amount_usd, status)
           VALUES ($1, $2, $3, $4, 'held')`,
          [requestId, reservationId, tenantId, amount],
        );
        return {
          outcome: 'held',
          reservationId,
          remainingUsd: Math.max(0, roundUsd(w.allowanceUsd - w.usedUsd - nextReserved)),
        };
      });
    } catch (err) {
      if (err && err.code === '23505') {
        const existing = await pool.query('SELECT reservation_id FROM cp_reservations WHERE request_id = $1', [requestId]);
        if (existing.rowCount > 0) return { outcome: 'existing', reservationId: existing.rows[0].reservation_id };
      }
      throw err;
    }
  }

  async function settleReservation({ requestId, failed, chargedUsd }) {
    return withTx(async (client) => {
      const res = await client.query(
        'SELECT reservation_id, tenant_id, amount_usd, status, result FROM cp_reservations WHERE request_id = $1 FOR UPDATE',
        [requestId],
      );
      if (res.rowCount === 0) return { outcome: 'unknown' };
      const r = res.rows[0];
      if (r.status !== 'held') return { outcome: 'existing', result: r.result };
      const walletRes = await client.query(
        'SELECT allowance_usd, used_usd, reserved_usd FROM cp_wallets WHERE tenant_id = $1 FOR UPDATE',
        [r.tenant_id],
      );
      const w = walletRes.rowCount > 0
        ? mapWalletRow(walletRes.rows[0])
        : { allowanceUsd: 0, usedUsd: 0, reservedUsd: 0, periodEnd: null };
      const nextReserved = Math.max(0, roundUsd(w.reservedUsd - Number(r.amount_usd)));
      const charge = failed ? 0 : roundUsd(chargedUsd);
      const nextUsed = roundUsd(w.usedUsd + charge);
      await client.query(
        'UPDATE cp_wallets SET reserved_usd = $2, used_usd = $3 WHERE tenant_id = $1',
        [r.tenant_id, nextReserved, nextUsed],
      );
      const result = {
        ok: true,
        remainingUsd: Math.max(0, roundUsd(w.allowanceUsd - nextUsed - nextReserved)),
        chargedUsd: charge,
      };
      await client.query(
        'UPDATE cp_reservations SET status = $2, result = $3::jsonb, updated_at = now() WHERE request_id = $1',
        [requestId, failed ? 'released' : 'committed', JSON.stringify(result)],
      );
      return { outcome: 'settled', result };
    });
  }

  async function recordUsage(events) {
    return withTx(async (client) => {
      let accepted = 0;
      for (const event of events) {
        const key = event && event.idempotencyKey ? String(event.idempotencyKey) : null;
        const payload = event === undefined ? null : event;
        const tenantId = event && typeof event.tenantId === 'string' ? event.tenantId : null;
        const kind = event && typeof event.kind === 'string' ? event.kind : null;
        const qtyNum = event && event.qty !== undefined && event.qty !== null && Number.isFinite(Number(event.qty))
          ? Number(event.qty)
          : null;
        const atVal = event && event.at ? toIsoOrNull(event.at) : null;
        const result = key
          ? await client.query(
            `INSERT INTO cp_usage_events (idempotency_key, tenant_id, kind, qty, at, payload)
             VALUES ($1, $2, $3, $4, $5, $6::jsonb)
             ON CONFLICT (idempotency_key) DO NOTHING`,
            [key, tenantId, kind, qtyNum, atVal, JSON.stringify(payload)],
          )
          : await client.query(
            'INSERT INTO cp_usage_events (tenant_id, kind, qty, at, payload) VALUES ($1, $2, $3, $4, $5::jsonb)',
            [tenantId, kind, qtyNum, atVal, JSON.stringify(payload)],
          );
        accepted += result.rowCount || 0;
      }
      return accepted;
    });
  }

  async function getComputeUsage(tenantId, period) {
    const res = await pool.query(
      `SELECT COALESCE(SUM(qty), 0)::float8 AS total
       FROM cp_usage_events
       WHERE kind = 'sandbox.compute' AND tenant_id = $1 AND payload->>'period' = $2`,
      [String(tenantId || ''), String(period || '')],
    );
    const total = Number(res.rows[0] && res.rows[0].total);
    return Number.isFinite(total) && total > 0 ? total : 0;
  }

  async function consumeHandoffNonce(nonce, tenantId) {
    if (!nonce || !tenantId) return false;
    const tenant = await pool.query('SELECT 1 FROM cp_tenants WHERE id = $1', [tenantId]);
    if (tenant.rowCount === 0) return false;
    const ins = await pool.query(
      'INSERT INTO cp_handoff_nonces (nonce, tenant_id) VALUES ($1, $2) ON CONFLICT (nonce) DO NOTHING',
      [nonce, tenantId],
    );
    return ins.rowCount === 1;
  }

  async function findJobByRequest(requestId) {
    const res = await pool.query('SELECT * FROM cp_jobs WHERE request_id = $1', [requestId]);
    return res.rowCount > 0 ? mapJobRow(res.rows[0]) : null;
  }

  async function createJob({ requestId, job, payload = null }) {
    const inserted = await pool.query(
      `INSERT INTO cp_jobs
         (id, request_id, tenant_id, user_id, company_id, kind, est_minutes, status, payload,
          created_at, started_at, finished_at, result, error)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9::jsonb, $10, $11, $12, $13::jsonb, $14)
       ON CONFLICT (request_id) DO NOTHING
       RETURNING id`,
      [
        job.id,
        requestId,
        job.tenantId,
        job.userId ?? null,
        job.companyId ?? null,
        job.kind,
        job.estMinutes,
        job.status,
        JSON.stringify(payload ?? null),
        toIsoOrNull(job.createdAt),
        toIsoOrNull(job.startedAt),
        toIsoOrNull(job.finishedAt),
        JSON.stringify(job.result ?? null),
        job.error ?? null,
      ],
    );
    if (inserted.rowCount > 0) return { job };
    const existing = await findJobByRequest(requestId);
    return { existing: existing || job };
  }

  async function getJob(jobId, tenantId) {
    if (!jobId) return null;
    const res = tenantId
      ? await pool.query('SELECT * FROM cp_jobs WHERE id = $1 AND tenant_id = $2', [jobId, tenantId])
      : await pool.query('SELECT * FROM cp_jobs WHERE id = $1', [jobId]);
    return res.rowCount > 0 ? mapJobRow(res.rows[0]) : null;
  }

  /**
   * Claim the oldest queued job atomically. `FOR UPDATE SKIP LOCKED` makes
   * concurrent workers (separate processes included) claim different jobs
   * without blocking or double-processing.
   */
  async function claimNextJob({ now = Date.now() } = {}) {
    const res = await pool.query(
      `UPDATE cp_jobs SET status = 'running', started_at = $1
       WHERE id = (
         SELECT id FROM cp_jobs
         WHERE status = 'queued'
         ORDER BY created_at ASC, id ASC
         FOR UPDATE SKIP LOCKED
         LIMIT 1
       )
       RETURNING *`,
      [toIsoOrNull(now)],
    );
    if (res.rowCount === 0) return null;
    return { ...mapJobRow(res.rows[0]), payload: res.rows[0].payload ?? null };
  }

  /** Finish a running job. Returns the updated job, or null if it is not running. */
  async function completeJob(jobId, { status, result = null, error = null, finishedAt = Date.now() } = {}) {
    if (status !== 'completed' && status !== 'failed' && status !== 'canceled') {
      throw new Error(`invalid job status: ${status}`);
    }
    const res = await pool.query(
      `UPDATE cp_jobs SET status = $2, result = $3::jsonb, error = $4, finished_at = $5
       WHERE id = $1 AND status = 'running'
       RETURNING *`,
      [String(jobId || ''), status, JSON.stringify(result ?? null), error ?? null, toIsoOrNull(finishedAt)],
    );
    return res.rowCount > 0 ? mapJobRow(res.rows[0]) : null;
  }

  async function findActiveProvisionJobBySlug(slug) {
    const s = String(slug || '').trim().toLowerCase();
    if (!s) return null;
    const res = await pool.query(
      `SELECT * FROM cp_provision_jobs
       WHERE slug = $1 AND status IN ('queued', 'running')
       ORDER BY created_at ASC, id ASC LIMIT 1`,
      [s],
    );
    return res.rowCount > 0 ? mapProvisionJobRow(res.rows[0]) : null;
  }

  /**
   * Enqueue a provisioning run idempotently per slug. The partial unique index
   * `cp_provision_jobs_active_slug_idx` guarantees that even simultaneous
   * inserts in separate processes produce at most ONE active (queued/running)
   * job per slug; the loser returns `{ existing }`.
   */
  async function enqueueProvisionJob({ job, input = null }) {
    if (!job || !job.id || !job.slug) throw new Error('provision job id and slug are required');
    const slug = String(job.slug).trim().toLowerCase();
    const maxAttempts = Math.max(1, Math.floor(Number(job.maxAttempts) || 3));
    const runAfter = Number(job.runAfter) || 0;
    const inserted = await pool.query(
      `INSERT INTO cp_provision_jobs
         (id, slug, status, attempts, max_attempts, run_after, lease_until, input, created_at)
       VALUES ($1, $2, 'queued', 0, $3, $4, 0, $5::jsonb, COALESCE($6::timestamptz, now()))
       ON CONFLICT DO NOTHING
       RETURNING id`,
      [String(job.id), slug, maxAttempts, runAfter, JSON.stringify(input ?? null), toIsoOrNull(job.createdAt)],
    );
    if (inserted.rowCount > 0) {
      return { job: await getProvisionJob(job.id) };
    }
    const existing = await findActiveProvisionJobBySlug(slug);
    if (existing) return { existing };
    // Conflict was on a non-active id (caller bug) — surface explicitly.
    throw new Error(`provision job already exists: ${job.id}`);
  }

  async function getProvisionJob(jobId) {
    if (!jobId) return null;
    const res = await pool.query('SELECT * FROM cp_provision_jobs WHERE id = $1', [String(jobId)]);
    return res.rowCount > 0 ? mapProvisionJobRow(res.rows[0]) : null;
  }

  /**
   * Claim the oldest ready provisioning job atomically (`FOR UPDATE SKIP LOCKED`),
   * including crash recovery for `running` jobs whose lease has expired.
   * `attempts` is incremented on every claim (including the first).
   */
  async function claimNextProvisionJob({ now = Date.now(), leaseMs = 15 * 60 * 1000 } = {}) {
    const leaseEnd = Number(now) + Math.max(1000, Number(leaseMs) || 15 * 60 * 1000);
    const res = await pool.query(
      `UPDATE cp_provision_jobs SET
         status = 'running',
         attempts = cp_provision_jobs.attempts + 1,
         started_at = COALESCE(cp_provision_jobs.started_at, $1::timestamptz),
         lease_until = $2
       WHERE id = (
         SELECT id FROM cp_provision_jobs
         WHERE (status = 'queued' AND run_after <= $3)
            OR (status = 'running' AND lease_until > 0 AND lease_until < $3)
         ORDER BY created_at ASC, id ASC
         FOR UPDATE SKIP LOCKED
         LIMIT 1
       )
       RETURNING *`,
      [toIsoOrNull(now), leaseEnd, Number(now) || Date.now()],
    );
    if (res.rowCount === 0) return null;
    return { ...mapProvisionJobRow(res.rows[0]), payload: res.rows[0].input ?? null };
  }

  async function requeueProvisionJob(jobId, { runAfter = 0, error = null } = {}) {
    const res = await pool.query(
      `UPDATE cp_provision_jobs
       SET status = 'queued', run_after = $2, lease_until = 0, error = $3
       WHERE id = $1 AND status = 'running'
       RETURNING *`,
      [String(jobId || ''), Number(runAfter) || 0, error === null || error === undefined ? null : String(error)],
    );
    return res.rowCount > 0 ? mapProvisionJobRow(res.rows[0]) : null;
  }

  async function completeProvisionJob(jobId, { status, result = null, error = null, finishedAt = Date.now() } = {}) {
    if (status !== 'completed' && status !== 'failed') {
      throw new Error(`invalid provision job terminal status: ${status}`);
    }
    const res = await pool.query(
      `UPDATE cp_provision_jobs
       SET status = $2, result = $3::jsonb, error = $4, finished_at = $5, lease_until = 0,
           input = CASE WHEN input IS NULL THEN NULL ELSE input - 'adminPassword' END
       WHERE id = $1 AND status = 'running'
       RETURNING *`,
      [String(jobId || ''), status, JSON.stringify(result ?? null), error === null || error === undefined ? null : String(error), toIsoOrNull(finishedAt)],
    );
    return res.rowCount > 0 ? mapProvisionJobRow(res.rows[0]) : null;
  }

  async function listProvisionJobs({ limit = 50 } = {}) {
    const n = Math.min(500, Math.max(1, Math.floor(Number(limit) || 50)));
    const res = await pool.query('SELECT * FROM cp_provision_jobs ORDER BY created_at DESC, id DESC LIMIT $1', [n]);
    return res.rows.map(mapProvisionJobRow);
  }

  async function inspect() {
    const [tenantsRes, walletsRes, reservationsRes, usageRes, jobsRes, provRes] = await Promise.all([
      pool.query('SELECT id, data FROM cp_tenants'),
      pool.query('SELECT tenant_id, allowance_usd, used_usd, reserved_usd, period_end FROM cp_wallets'),
      pool.query('SELECT request_id, reservation_id, tenant_id, amount_usd, status, result FROM cp_reservations'),
      pool.query('SELECT count(*)::int AS n FROM cp_usage_events'),
      pool.query('SELECT * FROM cp_jobs'),
      pool.query('SELECT * FROM cp_provision_jobs'),
    ]);
    return {
      wallets: Object.fromEntries(walletsRes.rows.map((r) => [r.tenant_id, mapWalletRow(r)])),
      reservations: Object.fromEntries(reservationsRes.rows.map((r) => [r.request_id, {
        reservationId: r.reservation_id,
        tenantId: r.tenant_id,
        amountUsd: Number(r.amount_usd),
        status: r.status,
        result: r.result,
      }])),
      usageEvents: usageRes.rows[0] ? usageRes.rows[0].n : 0,
      jobs: Object.fromEntries(jobsRes.rows.map((r) => [r.id, mapJobRow(r)])),
      provisionJobs: Object.fromEntries(provRes.rows.map((r) => [r.id, mapProvisionJobRow(r)])),
      tenants: Object.fromEntries(tenantsRes.rows.map((r) => [r.id, r.data])),
    };
  }

  return {
    kind: 'postgres',
    getTenant,
    listTenants,
    findTenantBySlug,
    findTenantByDomain,
    registerTenant,
    updateTenant,
    getWallet,
    findReservation,
    authorizeHold,
    settleReservation,
    recordUsage,
    getComputeUsage,
    consumeHandoffNonce,
    findJobByRequest,
    createJob,
    getJob,
    claimNextJob,
    completeJob,
    enqueueProvisionJob,
    getProvisionJob,
    findActiveProvisionJobBySlug,
    claimNextProvisionJob,
    requeueProvisionJob,
    completeProvisionJob,
    listProvisionJobs,
    inspect,
  };
}

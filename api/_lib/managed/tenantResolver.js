/**
 * Tenant resolver — Host header → tenant runtime context (managed mode).
 *
 * The runtime is shared by many tenants on one deployment, so the Host
 * header is the tenant key. Resolution is cached in memory for a short TTL
 * (status changes such as suspension must propagate within a minute) and
 * negative results are cached briefly so unknown hosts cannot hammer the
 * platform. Concurrent lookups for the same host share one in-flight request.
 *
 * The platform response is the ONLY source of the database URL. The client
 * never sends one in managed mode, and a client-supplied value is rejected
 * by the relay (managed-client-url-forbidden).
 */

import { createPlatformClient } from './platformClient.js';
import { readManagedConfig } from './config.js';

const HOST_RE = /^(?=.{1,253}$)([a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)(\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*$/;
const DEFAULT_CACHE_TTL_MS = 60_000;
const DEFAULT_NEGATIVE_TTL_MS = 10_000;
const MAX_CACHE_ENTRIES = 500;

export function normalizeHost(hostHeader) {
  const first = Array.isArray(hostHeader) ? hostHeader[0] : hostHeader;
  const raw = String(first || '').split(',')[0].trim().toLowerCase();
  if (!raw) return '';
  const withoutPort = raw.startsWith('[') ? raw : raw.replace(/:\d+$/, '');
  return withoutPort.replace(/\.$/, '');
}

export function isValidHost(host) {
  return !!host && HOST_RE.test(host) && !host.includes('..');
}

function normalizeStatus(value) {
  return String(value || 'active').trim().toLowerCase() || 'active';
}

/**
 * Whitelist only display-safe fields from the platform's provisioning progress
 * — never error strings, URLs or credentials.
 */
export function sanitizeProvisioningProgress(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const strings = (v) => (Array.isArray(v) ? v.filter((x) => typeof x === 'string') : []);
  return {
    state: typeof raw.state === 'string' ? raw.state : 'running',
    currentStep: typeof raw.currentStep === 'string' ? raw.currentStep : null,
    completedSteps: strings(raw.completedSteps),
    failedStep: typeof raw.failedStep === 'string' ? raw.failedStep : null,
    plannedSteps: strings(raw.plannedSteps),
    startedAt: typeof raw.startedAt === 'number' ? raw.startedAt : null,
    finishedAt: typeof raw.finishedAt === 'number' ? raw.finishedAt : null,
  };
}

function normalizeContext(data, host) {
  const tenant = data && data.tenant && typeof data.tenant === 'object' ? data.tenant : {};
  const status = normalizeStatus(tenant.status);
  const dbUrl = typeof data.dbUrl === 'string' ? data.dbUrl.trim() : '';
  // A tenant still being provisioned (or a failed provisioning run awaiting
  // retry) legitimately has no database URL yet. It is allowed through to
  // `/api/runtime-config` so the UI can show its provisioning / failed screen;
  // every data-plane consumer (relay, AI, JEV, jobs, handoff) rejects both
  // `provisioning` and `failed` with 423/403 before ever touching `dbUrl`.
  const isProvisioning = status === 'provisioning' || status === 'failed';
  if (!tenant.id || (!dbUrl && !isProvisioning)) return null;
  const readOnly = tenant.readOnly === true || status === 'suspended' || status === 'failed';
  return {
    ok: true,
    host,
    dbUrl,
    tenant: {
      id: String(tenant.id),
      slug: tenant.slug ? String(tenant.slug) : undefined,
      name: tenant.name ? String(tenant.name) : undefined,
      status,
      readOnly,
      plan: tenant.plan && typeof tenant.plan === 'object' ? tenant.plan : null,
    },
    readOnly,
    features: data.features && typeof data.features === 'object' ? data.features : {},
    limits: data.limits && typeof data.limits === 'object' ? data.limits : {},
    ai: data.ai && typeof data.ai === 'object' ? data.ai : {},
    usage: data.usage && typeof data.usage === 'object' ? data.usage : null,
    provisioning: sanitizeProvisioningProgress(data.provisioning),
    branding: data.branding && typeof data.branding === 'object' ? data.branding : {},
    platform: data.platform && typeof data.platform === 'object' ? data.platform : {},
  };
}

/** Public projection for /api/runtime-config — never includes dbUrl or tokens. */
export function publicRuntimeContext(ctx) {
  return {
    mode: 'managed',
    tenant: ctx.tenant,
    features: ctx.features,
    limits: ctx.limits,
    ai: ctx.ai,
    usage: ctx.usage,
    provisioning: ctx.provisioning ?? null,
    branding: ctx.branding,
    platform: ctx.platform,
  };
}

export function createTenantResolver({
  env = process.env,
  fetchImpl,
  now = () => Date.now(),
  cacheTtlMs = DEFAULT_CACHE_TTL_MS,
  negativeTtlMs = DEFAULT_NEGATIVE_TTL_MS,
  platform,
} = {}) {
  const config = readManagedConfig(env);
  const client = platform || createPlatformClient({ env, fetchImpl, now });
  const cache = new Map();
  const pending = new Map();

  function prune() {
    if (cache.size <= MAX_CACHE_ENTRIES) return;
    let oldestKey = null;
    let oldestAt = Infinity;
    for (const [key, entry] of cache) {
      if (entry.at < oldestAt) { oldestAt = entry.at; oldestKey = key; }
    }
    if (oldestKey) cache.delete(oldestKey);
  }

  async function lookup(host) {
    const res = await client.getRuntimeContext(host);
    if (res && res.ok) {
      const ctx = normalizeContext(res.data, host);
      if (!ctx) {
        return { ok: false, status: 502, code: 'platform-bad-response', error: 'platform returned an incomplete tenant context' };
      }
      return ctx;
    }
    if (res && (res.status === 404 || res.status === 410)) {
      return { ok: false, status: 404, code: 'unknown-tenant', error: 'unknown host' };
    }
    return { ok: false, status: 503, code: 'platform-unavailable', error: 'platform unavailable' };
  }

  async function resolve(hostHeader) {
    const host = normalizeHost(hostHeader);
    if (!isValidHost(host)) {
      return { ok: false, status: 400, code: 'bad-host', error: 'a valid Host header is required' };
    }
    const t = now();
    const hit = cache.get(host);
    if (hit) {
      const ttl = hit.value.ok ? cacheTtlMs : negativeTtlMs;
      if (t - hit.at < ttl) return hit.value;
    }
    let inflight = pending.get(host);
    if (!inflight) {
      inflight = lookup(host).then((value) => {
        // Provisioning contexts are never cached: the provisioning screen
        // polls every few seconds and must see each new step immediately.
        if (!(value && value.ok && value.tenant && (value.tenant.status === 'provisioning' || value.tenant.status === 'failed'))) {
          cache.set(host, { at: t, value });
          prune();
        }
        pending.delete(host);
        return value;
      }).catch((err) => {
        pending.delete(host);
        return { ok: false, status: 503, code: 'platform-unavailable', error: err instanceof Error ? err.message : 'platform unavailable' };
      });
      pending.set(host, inflight);
    }
    return inflight;
  }

  return {
    config,
    resolve,
    clear: () => { cache.clear(); pending.clear(); },
  };
}

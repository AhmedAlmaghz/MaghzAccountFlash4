/**
 * Runtime app mode (client side).
 *
 * Three deployment modes share ONE build:
 *   - desktop     — Electron shell (never asks the server; unchanged)
 *   - selfhosted  — the default web BYOD mode (unchanged)
 *   - managed     — our managed hosting: the server decides via
 *                   GET /api/runtime-config (mode, tenant, status, limits)
 *
 * The decision is server-owned and kept in memory only — never in
 * localStorage (which the user can edit). When the endpoint answers
 * non-JSON / 404 (static hosts, older deployments, vite dev) the app stays
 * self-hosted. A network/5xx failure is surfaced as an error screen with a
 * retry button instead of silently falling back to the BYOD wizard.
 *
 * This module must stay dependency-free (no DB, no React, no stores) so
 * adapters, relayClient, auth and the AI bridge can all import it safely.
 */

export type ManagedTenantStatus =
  | 'provisioning'
  | 'active'
  | 'trialing'
  | 'past_due'
  | 'suspended'
  | 'archived'
  | (string & {});

export interface RuntimeTenant {
  id: string;
  slug?: string;
  name?: string;
  status: ManagedTenantStatus;
  readOnly?: boolean;
  plan?: {
    id?: string;
    name?: string;
    trialEndsAt?: string | null;
    renewsAt?: string | null;
  } | null;
}

export interface RuntimeContext {
  mode: 'selfhosted' | 'managed';
  tenant?: RuntimeTenant;
  features?: Record<string, boolean>;
  limits?: Record<string, number>;
  ai?: { models?: string[]; defaultModel?: string };
  usage?: {
    aiUsedUsd?: number;
    aiAllowanceUsd?: number;
    periodEnd?: string | null;
    sandbox?: {
      usedMinutes?: number;
      limitMinutes?: number;
      remainingMinutes?: number;
      period?: string;
    } | null;
  } | null;
  branding?: { appName?: string; supportUrl?: string };
  platform?: { consoleUrl?: string };
  provisioning?: {
    state?: string;
    currentStep?: string | null;
    completedSteps?: string[];
    failedStep?: string | null;
    plannedSteps?: string[];
    startedAt?: number | null;
    finishedAt?: number | null;
  } | null;
}

export class RuntimeContextError extends Error {
  code: 'unavailable' | 'http_error' | 'bad_response';
  constructor(code: RuntimeContextError['code'], message: string) {
    super(message);
    this.name = 'RuntimeContextError';
    this.code = code;
  }
}

const SELF_HOSTED: RuntimeContext = { mode: 'selfhosted' };
const DEFAULT_TIMEOUT_MS = 4000;

let context: RuntimeContext | null = null;
let inflight: Promise<RuntimeContext> | null = null;

export function isElectronShell(): boolean {
  return (
    typeof window !== 'undefined' &&
    !!(window as { electronEnv?: { isElectron?: boolean } }).electronEnv?.isElectron
  );
}

export function getRuntimeContext(): RuntimeContext | null {
  return context;
}

/** True only after a managed context has been loaded. */
export function isManaged(): boolean {
  return context?.mode === 'managed';
}

export function getRuntimeMode(): 'desktop' | 'selfhosted' | 'managed' {
  if (isElectronShell()) return 'desktop';
  return isManaged() ? 'managed' : 'selfhosted';
}

export function managedTenantStatus(): ManagedTenantStatus {
  return context?.tenant?.status || 'active';
}

export function isManagedReadOnly(): boolean {
  if (!isManaged()) return false;
  const tenant = context?.tenant;
  return tenant?.readOnly === true || tenant?.status === 'suspended';
}

/** True when the managed tenant may load the app at all. */
export function managedAllowsApp(): boolean {
  if (!isManaged()) return false;
  const status = managedTenantStatus();
  return status !== 'provisioning' && status !== 'failed' && status !== 'archived';
}

export function resetRuntimeContextForTests(): void {
  context = null;
  inflight = null;
}

export function setRuntimeContextForTests(next: RuntimeContext | null): void {
  context = next;
  inflight = null;
}

async function loadRuntimeContext(
  fetchImpl: typeof fetch | undefined,
  timeoutMs: number,
): Promise<RuntimeContext> {
  const doFetch = fetchImpl || (typeof fetch === 'function' ? fetch : undefined);
  if (!doFetch) return SELF_HOSTED;

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await doFetch('/api/runtime-config', {
      method: 'GET',
      headers: { accept: 'application/json' },
      cache: 'no-store',
      signal: controller.signal,
    });
    if (res.status === 404) {
      // A managed deployment answers 404 for an unknown tenant host with a
      // JSON body `{ mode: 'managed' }` — that is an error, not a legacy
      // self-hosted host (which answers HTML or no JSON at all).
      const notFoundType = res.headers?.get?.('content-type') || '';
      if (!notFoundType.includes('application/json')) return SELF_HOSTED;
      const notFoundBody = await res.json().catch(() => null) as { mode?: string } | null;
      if (notFoundBody && notFoundBody.mode === 'managed') {
        throw new RuntimeContextError('http_error', 'runtime config failed (404)');
      }
      return SELF_HOSTED;
    }
    if (!res.ok) throw new RuntimeContextError('http_error', `runtime config failed (${res.status})`);
    const contentType = res.headers?.get?.('content-type') || '';
    // Static hosts / dev servers answer HTML — that is a self-hosted page.
    if (contentType && !contentType.includes('application/json')) return SELF_HOSTED;
    let data: unknown;
    try {
      data = await res.json();
    } catch {
      return SELF_HOSTED;
    }
    const record = (data ?? {}) as Partial<RuntimeContext> & { mode?: string };
    if (record.mode !== 'managed') return SELF_HOSTED;
    if (!record.tenant || typeof record.tenant.id !== 'string' || !record.tenant.id) {
      throw new RuntimeContextError('bad_response', 'managed runtime context is incomplete');
    }
    return {
      mode: 'managed',
      tenant: record.tenant,
      features: record.features ?? {},
      limits: record.limits ?? {},
      ai: record.ai ?? {},
      usage: record.usage ?? null,
      branding: record.branding ?? {},
      platform: record.platform ?? {},
      provisioning: record.provisioning ?? null,
    };
  } catch (err) {
    if (err instanceof RuntimeContextError) throw err;
    throw new RuntimeContextError(
      'unavailable',
      err instanceof Error ? err.message : 'runtime config unavailable',
    );
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Load (once) the runtime context. Electron resolves immediately to the
 * self-hosted branch; web calls /api/runtime-config. `force` bypasses both
 * the cached value and any in-flight promise (used by the provisioning
 * screen's polling and by tests).
 */
export async function ensureRuntimeContext(opts: {
  force?: boolean;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
} = {}): Promise<RuntimeContext> {
  if (isElectronShell()) {
    context = context ?? SELF_HOSTED;
    return context;
  }
  if (context && !opts.force) return context;
  if (inflight && !opts.force) return inflight;
  const promise = loadRuntimeContext(opts.fetchImpl, opts.timeoutMs ?? DEFAULT_TIMEOUT_MS)
    .then((next) => {
      context = next;
      return next;
    })
    .finally(() => {
      if (inflight === promise) inflight = null;
    });
  inflight = promise;
  return promise;
}

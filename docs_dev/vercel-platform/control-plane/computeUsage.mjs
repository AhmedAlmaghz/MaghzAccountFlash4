/**
 * computeUsage.mjs — Sandbox compute-minute metering for background jobs.
 *
 * Background jobs run in Vercel Sandbox microVMs; `handlers.mjs` returns
 * `result.usage.activeCpuDurationMs` (from `sandbox.stop()`) alongside the
 * job result. This module turns that signal into billable compute minutes
 * recorded in `cp_usage_events` (kind `sandbox.compute`) and summed per
 * tenant per UTC month against `limits.sandboxMinutes`.
 *
 * Billing basis (in priority order):
 *   1. `result.usage.activeCpuDurationMs` — actual active CPU time reported
 *      by Vercel Sandbox (most accurate).
 *   2. Wall time `finishedAt - startedAt` — when the handler failed/timed out
 *      before reporting CPU usage (compute was still consumed).
 *   3. `estMinutes * 60_000` — defensive fallback (never used on the worker
 *      path because the store always sets startedAt/finishedAt).
 *
 * Rounding: minutes are rounded UP per job with a 1-minute minimum, matching
 * sandbox session startup overhead (`ceil(ms / 60_000)`, floor 1).
 *
 * Idempotency: each job is metered at most once under key
 * `sandbox.compute:<jobId>` (`cp_usage_events.idempotency_key` UNIQUE in
 * PostgreSQL, Set-based dedupe in memory). Re-running a meter for an already
 * metered job is a safe no-op.
 */

export const SANDBOX_USAGE_KIND = 'sandbox.compute';
export const MIN_BILLABLE_MINUTES = 1;
export const MS_PER_MINUTE = 60_000;

/** UTC month bucket `YYYY-MM` for an epoch-ms timestamp. */
export function periodOf(atMs) {
  const d = new Date(Number(atMs) || 0);
  const y = d.getUTCFullYear();
  const m = String(d.getUTCMonth() + 1).padStart(2, '0');
  return `${y}-${m}`;
}

/** Deterministic idempotency key for a job's compute charge. */
export function computeUsageKey(jobId) {
  return `${SANDBOX_USAGE_KIND}:${String(jobId || '')}`;
}

/**
 * Compute the billable duration for a finished job.
 * Returns `{ ms, basis }` where basis is 'cpu' | 'wall' | 'estimate'.
 */
export function billableComputeMs({ result, startedAt, finishedAt, estMinutes } = {}) {
  const cpuMs = result && result.usage && typeof result.usage === 'object'
    ? Number(result.usage.activeCpuDurationMs)
    : NaN;
  if (Number.isFinite(cpuMs) && cpuMs > 0) {
    return { ms: Math.round(cpuMs), basis: 'cpu' };
  }
  const start = Number(startedAt);
  const end = Number(finishedAt);
  if (Number.isFinite(start) && Number.isFinite(end) && end > start) {
    return { ms: Math.round(end - start), basis: 'wall' };
  }
  const est = Number(estMinutes);
  return { ms: (Number.isFinite(est) && est > 0 ? est : 1) * MS_PER_MINUTE, basis: 'estimate' };
}

/**
 * Build the usage event for a finished job (pure — does not write anything).
 * Returns null when the job cannot be metered (missing tenant/id).
 */
export function buildComputeUsageEvent(job, { result = null, finishedAt = Date.now() } = {}) {
  if (!job || !job.id || !job.tenantId) return null;
  const { ms, basis } = billableComputeMs({
    result: result !== null ? result : job.result,
    startedAt: job.startedAt,
    finishedAt: finishedAt !== undefined ? finishedAt : job.finishedAt,
    estMinutes: job.estMinutes,
  });
  const minutes = Math.max(MIN_BILLABLE_MINUTES, Math.ceil(ms / MS_PER_MINUTE));
  const endMs = Number(finishedAt) || Number(job.finishedAt) || Date.now();
  const period = periodOf(endMs);
  return {
    idempotencyKey: computeUsageKey(job.id),
    tenantId: String(job.tenantId),
    kind: SANDBOX_USAGE_KIND,
    qty: minutes,
    at: new Date(endMs).toISOString(),
    period,
    jobId: String(job.id),
    basis,
    billableMs: ms,
  };
}

/**
 * Create a metering function suitable for `createJobWorker({ meterJob })`.
 * Safe under concurrent workers: `recordUsage` dedupes on the idempotency key,
 * and metering errors are caught by the worker (never un-completes a job).
 */
export function createComputeMeter({ store } = {}) {
  if (!store || typeof store.recordUsage !== 'function' || typeof store.getComputeUsage !== 'function') {
    throw new Error('a store with recordUsage/getComputeUsage is required');
  }
  return async function meterJob(job, info = {}) {
    const event = buildComputeUsageEvent(job, info);
    if (!event) return null;
    const accepted = await store.recordUsage([event]);
    const usedMinutes = await store.getComputeUsage(event.tenantId, event.period);
    return { event, recorded: accepted > 0, usedMinutes };
  };
}

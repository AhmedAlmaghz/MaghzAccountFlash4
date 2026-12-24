/**
 * Background job worker for the reference control plane.
 *
 * `/internal/jobs` only records a job as `queued`; this worker executes it:
 *
 *   claimNextJob (queued → running)  →  handlers[kind](job)  →  completeJob
 *                                                              (completed | failed)
 *
 * - Handlers are injected per job kind (`ai-batch`, `excel-import`,
 *   `report-export`…). In production a handler dispatches to Vercel Sandbox /
 *   Workflow and resolves with the job result; the reference ships
 *   `createDemoHandlers()` that resolve immediately with `{ simulated: true }`.
 * - A missing handler, a thrown error, or a timeout marks the job `failed`
 *   with the message in `job.error` — never leaves it `running`.
 * - Claims are atomic in the store (PostgreSQL `FOR UPDATE SKIP LOCKED`), so
 *   several workers — even in different processes — can share the queue
 *   without double-processing.
 * - `start()` polls until `stop()`; `runOnce()` / `drain()` process without a
 *   background loop (handy for cron invocations and tests).
 * - Optional `meterJob(job, { result, finishedAt })` bills compute minutes
 *   after `completeJob` (and on handler failures, which still consume CPU).
 *   Metering errors are isolated (stats `meterErrors`, `job-meter-error`).
 */

const DEFAULT_POLL_MS = 1000;
const DEFAULT_TIMEOUT_MS = 5 * 60 * 1000;
const TERMINAL_STATUSES = new Set(['completed', 'failed', 'canceled']);

function errorMessage(err) {
  return err instanceof Error ? err.message : String(err);
}

function withTimeout(promise, ms, message) {
  if (!Number.isFinite(ms) || ms <= 0) return promise;
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(message)), ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

export function createJobWorker({
  store,
  handlers = {},
  now = () => Date.now(),
  pollMs = DEFAULT_POLL_MS,
  timeoutMs = DEFAULT_TIMEOUT_MS,
  concurrency = 1,
  onEvent = () => {},
  meterJob = null,
} = {}) {
  if (!store || typeof store.claimNextJob !== 'function' || typeof store.completeJob !== 'function') {
    throw new Error('a store with claimNextJob/completeJob is required');
  }
  const handlerMap = { ...(handlers || {}) };
  const maxConcurrency = Math.max(1, Math.floor(Number(concurrency) || 1));
  const stats = { claimed: 0, completed: 0, failed: 0, errors: 0, metered: 0, meterErrors: 0 };
  let running = false;
  let loopPromise = null;
  let wake = null;

  function emit(event) {
    try {
      onEvent(event);
    } catch {
      /* a listener must never break the worker */
    }
  }

  /**
   * Meter compute usage of a finished job. Isolated from the job outcome: a
   * metering failure never flips a completed job or breaks the worker, and
   * `meterJob` is idempotent per jobId (re-running it is safe).
   */
  async function meter(job, info) {
    if (typeof meterJob !== 'function') return;
    try {
      await meterJob(job, info);
      stats.metered += 1;
      emit({ type: 'job-metered', job });
    } catch (err) {
      stats.meterErrors += 1;
      emit({ type: 'job-meter-error', job, error: errorMessage(err) });
    }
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
      wake = done;
    });
  }

  async function execute(job) {
    const handler = handlerMap[job.kind];
    if (typeof handler !== 'function') {
      const updated = await store.completeJob(job.id, {
        status: 'failed',
        result: null,
        error: `no handler for job kind: ${job.kind}`,
        finishedAt: now(),
      });
      stats.failed += 1;
      emit({ type: 'job-failed', job: updated, reason: 'no-handler' });
      return updated;
    }
    try {
      const result = await withTimeout(
        Promise.resolve().then(() => handler(job)),
        timeoutMs,
        `job timed out after ${timeoutMs}ms`,
      );
      const updated = await store.completeJob(job.id, {
        status: 'completed',
        result: result === undefined ? null : result,
        error: null,
        finishedAt: now(),
      });
      stats.completed += 1;
      emit({ type: 'job-completed', job: updated });
      await meter(updated, { result: updated.result, finishedAt: updated.finishedAt });
      return updated;
    } catch (err) {
      const updated = await store.completeJob(job.id, {
        status: 'failed',
        result: null,
        error: errorMessage(err),
        finishedAt: now(),
      });
      stats.failed += 1;
      emit({ type: 'job-failed', job: updated, reason: 'handler-error' });
      // Compute was still consumed before the failure/timeout — meter it
      // (bills wall time when the handler never reported CPU usage).
      await meter(updated, { result: null, finishedAt: updated.finishedAt });
      return updated;
    }
  }

  /** Claim and process one queued job. Returns the finished job, or null if the queue is empty. */
  async function runOnce() {
    const job = await store.claimNextJob({ now: now() });
    if (!job) return null;
    stats.claimed += 1;
    emit({ type: 'job-claimed', job });
    return execute(job);
  }

  /** Process queued jobs until the queue is empty (or `max` jobs were handled). */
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

  /** Start the polling loop. Safe to call once; use `stop()` to end it. */
  function start() {
    if (running) return;
    running = true;
    loopPromise = (async () => {
      while (running) {
        try {
          const batch = await Promise.all(
            Array.from({ length: maxConcurrency }, () => runOnce()),
          );
          // If work was found there may be more queued — loop immediately.
          if (batch.some(Boolean)) continue;
        } catch (err) {
          stats.errors += 1;
          emit({ type: 'worker-error', error: errorMessage(err) });
        }
        if (!running) break;
        await wait(pollMs);
      }
    })();
  }

  /** Stop polling and wait for the current cycle to finish. */
  async function stop() {
    running = false;
    if (wake) wake();
    if (loopPromise) {
      try {
        await loopPromise;
      } catch {
        /* errors are reported through onEvent */
      }
      loopPromise = null;
    }
  }

  return {
    runOnce,
    drain,
    start,
    stop,
    isRunning: () => running,
    isTerminal: (status) => TERMINAL_STATUSES.has(String(status || '')),
    inspect: () => ({
      running,
      concurrency: maxConcurrency,
      pollMs,
      timeoutMs,
      handlers: Object.keys(handlerMap),
      stats: { ...stats },
    }),
  };
}

/**
 * Handlers that complete immediately without side effects — for the local
 * demo runner only. Replace with real handlers (e.g. Vercel Sandbox) in
 * production.
 */
export function createDemoHandlers({ now = () => Date.now() } = {}) {
  return {
    'ai-batch': async (job) => ({
      simulated: true,
      kind: job.kind,
      items: Array.isArray(job.payload && job.payload.items) ? job.payload.items.length : 0,
      at: now(),
    }),
    'excel-import': async (job) => ({
      simulated: true,
      kind: job.kind,
      rows: Number(job.payload && job.payload.rows) || 0,
      at: now(),
    }),
    'report-export': async (job) => ({
      simulated: true,
      kind: job.kind,
      format: (job.payload && job.payload.format) || 'pdf',
      at: now(),
    }),
  };
}

export { DEFAULT_POLL_MS as DEFAULT_JOB_POLL_MS, DEFAULT_TIMEOUT_MS as DEFAULT_JOB_TIMEOUT_MS };

/**
 * Managed background jobs — browser client for `/api/jobs` (Phase D).
 *
 * Thin wrapper the UI can call to queue long-running work on the platform
 * and poll its status. Only available in managed mode when the tenant's
 * plan enables `features.sandboxJobs`; the relay session JWT is sent as the
 * bearer token (the server swaps it for nothing — it verifies the session
 * against the tenant database and forwards to the platform).
 */
import { getRuntimeContext, isManaged } from './appMode';
import { getRelayToken } from '@/core/database/relayClient';

export type JobKind = 'ai-batch' | 'excel-import' | 'report-export';

export interface JobRecord {
  id: string;
  tenantId?: string;
  userId?: string | null;
  companyId?: string | null;
  kind?: string;
  status: string;
  estMinutes?: number;
  createdAt?: number;
  startedAt?: number | null;
  finishedAt?: number | null;
  result?: unknown;
  error?: string | null;
}

export interface SubmitJobInput {
  kind: JobKind;
  payload?: Record<string, unknown>;
  estMinutes?: number;
  requestId?: string;
}

export interface SubmitJobResult {
  success: boolean;
  jobId?: string;
  status?: string;
  code?: string;
  error?: string;
}

export interface JobStatusResult {
  success: boolean;
  job?: JobRecord;
  code?: string;
  error?: string;
}

const TERMINAL_STATUSES = new Set(['completed', 'failed', 'canceled', 'cancelled', 'error']);

export function isTerminalJobStatus(status: string | undefined | null): boolean {
  return TERMINAL_STATUSES.has(String(status || '').toLowerCase());
}

function jobsGate(): { ok: true } | { ok: false; code: string; error: string } {
  if (!isManaged()) {
    return { ok: false, code: 'not-managed', error: 'jobs are only available in managed mode' };
  }
  const features = getRuntimeContext()?.features ?? {};
  if (features.sandboxJobs !== true) {
    return { ok: false, code: 'sandbox-disabled', error: 'sandbox jobs are not enabled on this plan' };
  }
  return { ok: true };
}

function authHeaders(): Record<string, string> {
  const token = getRelayToken();
  return {
    'Content-Type': 'application/json',
    'X-Maghz-Mode': 'managed',
    ...(token ? { Authorization: `Bearer ${token}` } : {}),
  };
}

function errorMessage(data: Record<string, unknown> | null, fallback: string): string {
  return data && typeof data.error === 'string' && data.error ? data.error : fallback;
}

export async function submitJob(input: SubmitJobInput, fetchImpl?: typeof fetch): Promise<SubmitJobResult> {
  const gate = jobsGate();
  if (!gate.ok) return { success: false, code: gate.code, error: gate.error };
  const doFetch = fetchImpl || (typeof fetch === 'function' ? fetch : undefined);
  if (!doFetch) return { success: false, code: 'fetch-unavailable', error: 'fetch unavailable' };

  const body: Record<string, unknown> = { kind: input.kind };
  if (input.payload !== undefined) body.payload = input.payload;
  if (input.estMinutes !== undefined) body.estMinutes = input.estMinutes;
  if (input.requestId) body.requestId = input.requestId;

  try {
    const res = await doFetch('/api/jobs', {
      method: 'POST',
      headers: authHeaders(),
      body: JSON.stringify(body),
      cache: 'no-store',
    });
    const data = (await res.json().catch(() => null)) as Record<string, unknown> | null;
    if (res.ok && data && data.success === true && typeof data.jobId === 'string') {
      return {
        success: true,
        jobId: data.jobId,
        status: typeof data.status === 'string' ? data.status : 'queued',
      };
    }
    return {
      success: false,
      code: data && typeof data.code === 'string' ? data.code : `http-${res.status}`,
      error: errorMessage(data, `job submit failed (${res.status})`),
    };
  } catch (err) {
    return { success: false, code: 'network', error: err instanceof Error ? err.message : String(err) };
  }
}

export async function getJobStatus(jobId: string, fetchImpl?: typeof fetch): Promise<JobStatusResult> {
  const gate = jobsGate();
  if (!gate.ok) return { success: false, code: gate.code, error: gate.error };
  const id = String(jobId || '').trim();
  if (!id) return { success: false, code: 'bad-request', error: 'jobId is required' };
  const doFetch = fetchImpl || (typeof fetch === 'function' ? fetch : undefined);
  if (!doFetch) return { success: false, code: 'fetch-unavailable', error: 'fetch unavailable' };

  try {
    const res = await doFetch(`/api/jobs?jobId=${encodeURIComponent(id)}`, {
      method: 'GET',
      headers: authHeaders(),
      cache: 'no-store',
    });
    const data = (await res.json().catch(() => null)) as Record<string, unknown> | null;
    if (res.ok && data && data.success === true && data.job && typeof data.job === 'object') {
      return { success: true, job: data.job as JobRecord };
    }
    return {
      success: false,
      code: data && typeof data.code === 'string' ? data.code : `http-${res.status}`,
      error: errorMessage(data, `job status failed (${res.status})`),
    };
  } catch (err) {
    return { success: false, code: 'network', error: err instanceof Error ? err.message : String(err) };
  }
}

export interface WaitForJobOptions {
  intervalMs?: number;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
}

/**
 * Poll a job until it reaches a terminal status (completed/failed/canceled)
 * or the timeout elapses. Returns the last successful snapshot on timeout
 * with `code: 'timeout'` so callers can keep polling later.
 */
export async function waitForJob(jobId: string, options: WaitForJobOptions = {}): Promise<JobStatusResult> {
  const intervalMs = Math.max(50, options.intervalMs ?? 2000);
  const timeoutMs = Math.max(0, options.timeoutMs ?? 5 * 60 * 1000);
  const sleep = options.sleep || ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const now = options.now || (() => Date.now());
  const deadline = now() + timeoutMs;
  let last: JobStatusResult = { success: false, code: 'timeout', error: 'job did not finish in time' };

  for (;;) {
    const snapshot = await getJobStatus(jobId, options.fetchImpl);
    if (!snapshot.success) return snapshot;
    last = snapshot;
    if (isTerminalJobStatus(snapshot.job?.status)) return snapshot;
    if (now() >= deadline) return { ...last, success: false, code: 'timeout', error: 'job did not finish in time' };
    await sleep(intervalMs);
  }
}

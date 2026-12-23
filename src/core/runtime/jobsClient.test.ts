import { describe, it, expect, vi, beforeEach } from 'vitest';

const h = vi.hoisted(() => ({
  state: {
    managed: true,
    features: { sandboxJobs: true } as Record<string, boolean>,
    relayToken: 'relay-jwt' as string | null,
  },
}));

vi.mock('./appMode', () => ({
  isManaged: vi.fn(() => h.state.managed),
  getRuntimeContext: vi.fn(() => ({ mode: 'managed', features: h.state.features })),
}));
vi.mock('@/core/database/relayClient', () => ({
  getRelayToken: vi.fn(() => h.state.relayToken),
}));

import { submitJob, getJobStatus, waitForJob, isTerminalJobStatus } from './jobsClient';

function jsonResponse(status: number, body: unknown) {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => body,
  } as unknown as Response;
}

describe('managed jobs client', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    h.state.managed = true;
    h.state.features = { sandboxJobs: true };
    h.state.relayToken = 'relay-jwt';
  });

  it('is refused outside managed mode or when the plan has no sandbox jobs', async () => {
    const fetchMock = vi.fn();
    h.state.managed = false;
    expect(await submitJob({ kind: 'ai-batch' }, fetchMock)).toMatchObject({ success: false, code: 'not-managed' });

    h.state.managed = true;
    h.state.features = {};
    expect(await submitJob({ kind: 'ai-batch' }, fetchMock)).toMatchObject({ success: false, code: 'sandbox-disabled' });
    expect(await getJobStatus('job_1', fetchMock)).toMatchObject({ success: false, code: 'sandbox-disabled' });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('submits a job with the relay JWT and returns the job id', async () => {
    const fetchMock = vi.fn(async () => jsonResponse(202, { success: true, jobId: 'job_42', status: 'queued' }));
    const res = await submitJob({ kind: 'ai-batch', payload: { batchId: 'b1' }, estMinutes: 3, requestId: 'req-1' }, fetchMock);
    expect(res).toEqual({ success: true, jobId: 'job_42', status: 'queued' });

    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe('/api/jobs');
    expect(init.method).toBe('POST');
    expect(init.headers).toMatchObject({
      'Content-Type': 'application/json',
      'X-Maghz-Mode': 'managed',
      Authorization: 'Bearer relay-jwt',
    });
    expect(JSON.parse(String(init.body))).toEqual({
      kind: 'ai-batch',
      payload: { batchId: 'b1' },
      estMinutes: 3,
      requestId: 'req-1',
    });
  });

  it('omits the Authorization header when there is no relay session', async () => {
    h.state.relayToken = null;
    const fetchMock = vi.fn(async () => jsonResponse(401, { success: false, code: 'session-required', error: 'session required' }));
    const res = await submitJob({ kind: 'report-export' }, fetchMock);
    expect(res).toMatchObject({ success: false, code: 'session-required' });
    const [, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(init.headers).not.toHaveProperty('Authorization');
  });

  it('surfaces server refusals (plan limit, disabled) with code and message', async () => {
    const limited = vi.fn(async () => jsonResponse(403, { success: false, code: 'plan-limit-reached', error: 'sandbox minutes exceeded' }));
    expect(await submitJob({ kind: 'ai-batch' }, limited)).toEqual({
      success: false,
      code: 'plan-limit-reached',
      error: 'sandbox minutes exceeded',
    });

    const network = vi.fn(async () => { throw new Error('offline'); });
    expect(await submitJob({ kind: 'ai-batch' }, network)).toEqual({ success: false, code: 'network', error: 'offline' });
  });

  it('polls job status and validates jobId', async () => {
    const fetchMock = vi.fn(async () => jsonResponse(200, { success: true, job: { id: 'job_42', status: 'running' } }));
    expect(await getJobStatus('job_42', fetchMock)).toEqual({ success: true, job: { id: 'job_42', status: 'running' } });
    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe('/api/jobs?jobId=job_42');
    expect(init.method).toBe('GET');

    expect(await getJobStatus('   ', fetchMock)).toMatchObject({ success: false, code: 'bad-request' });
  });

  it('waitForJob polls until a terminal status is reached', async () => {
    const snapshots = [
      { success: true, job: { id: 'job_1', status: 'queued' } },
      { success: true, job: { id: 'job_1', status: 'running' } },
      { success: true, job: { id: 'job_1', status: 'completed', result: { rows: 10 } } },
    ];
    let call = 0;
    const fetchMock = vi.fn(async () => jsonResponse(200, snapshots[Math.min(call++, snapshots.length - 1)]));
    const sleep = vi.fn(async () => {});
    let clock = 1000;
    const res = await waitForJob('job_1', {
      fetchImpl: fetchMock as unknown as typeof fetch,
      sleep,
      now: () => { clock += 100; return clock; },
      intervalMs: 100,
      timeoutMs: 10_000,
    });
    expect(res.success).toBe(true);
    expect(res.job).toMatchObject({ status: 'completed', result: { rows: 10 } });
    expect(fetchMock).toHaveBeenCalledTimes(3);
    expect(sleep).toHaveBeenCalledTimes(2);
  });

  it('waitForJob returns timeout with the last snapshot when the deadline passes', async () => {
    const fetchMock = vi.fn(async () => jsonResponse(200, { success: true, job: { id: 'job_1', status: 'running' } }));
    const res = await waitForJob('job_1', {
      fetchImpl: fetchMock as unknown as typeof fetch,
      sleep: async () => {},
      now: () => 5000,
      intervalMs: 100,
      timeoutMs: 0,
    });
    expect(res).toMatchObject({ success: false, code: 'timeout', job: { status: 'running' } });
  });

  it('recognises terminal statuses', () => {
    for (const s of ['completed', 'FAILED', 'canceled', 'cancelled', 'error']) expect(isTerminalJobStatus(s)).toBe(true);
    for (const s of ['queued', 'running', '', undefined]) expect(isTerminalJobStatus(s)).toBe(false);
  });
});

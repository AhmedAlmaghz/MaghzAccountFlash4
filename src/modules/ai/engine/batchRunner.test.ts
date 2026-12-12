import { describe, it, expect, vi, beforeEach } from 'vitest';

const jevMocks = vi.hoisted(() => ({
  checkJevPostingTool: vi.fn(),
}));

vi.mock('../jev/jevPostingGuard', () => ({
  checkJevPostingTool: jevMocks.checkJevPostingTool,
}));

vi.mock('../api/index', () => ({
  aiApi: {
    batchClaim: vi.fn(),
    batchItemDone: vi.fn(),
    batchItemFail: vi.fn(),
    batchGet: vi.fn(),
    batchList: vi.fn(),
    batchRecover: vi.fn(async () => ({ success: true, data: { recoveredFailed: 0, recoveredSkipped: 0, finalStatus: null } })),
    batchRelease: vi.fn(async () => ({ success: true, data: { released: 0 } })),
    batchFindTwin: vi.fn(async () => ({ success: true, data: null })),
  },
}));

vi.mock('./toolExecutor', () => ({
  executeToolCall: vi.fn(),
}));

import { aiApi } from '../api/index';
import { executeToolCall } from './toolExecutor';
import { runBatch, extractResultRef, batchProgressLine, wavePartition, doomedSeqs, BATCH_WAVE_CONCURRENCY } from './batchRunner';

const mockedApi = vi.mocked(aiApi, true);
const mockedExec = vi.mocked(executeToolCall);

function detail(overrides = {}) {
  return {
    id: 'b1',
    kind: 'mixed',
    title: 'دفعة',
    totalCount: 2,
    doneCount: 0,
    failedCount: 0,
    skippedCount: 0,
    status: 'running',
    createdAt: '',
    updatedAt: '',
    items: [],
    ...overrides,
  } as never;
}

// File-wide hermeticity: the lifecycle/ref suites assert call counts, so
// accumulated calls from earlier tests would poison them (the pre-existing
// red state of this file). Every test starts with zeroed call history.
beforeEach(() => {
  vi.clearAllMocks();
  jevMocks.checkJevPostingTool.mockResolvedValue({
    applicable: false,
    result: {
      verdict: 'allow',
      riskScore: 0,
      periodClosedProb: 0,
      vatOkProb: 1,
      confidence: 0,
      reason: 'JEV غير متاح',
      jevUsed: false,
      latencyMs: 0,
    },
  });
});

describe('runBatch', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    // Header miss by default → syncHeader falls back to a full refresh, i.e.
    // the pre-optimization behavior. Tests for the header path set their own.
    mockedApi.batchList.mockResolvedValue({ success: true, data: [] });
  });

  it('claims, executes and completes every item', async () => {
    mockedApi.batchClaim.mockResolvedValueOnce({
      success: true,
      data: [
        { id: 'i1', seq: 0, toolName: 'sales.create_invoice', args: { x: 1 }, afterSeq: null, attempts: 1 },
        { id: 'i2', seq: 1, toolName: 'sales.create_invoice', args: { x: 2 }, afterSeq: null, attempts: 1 },
      ] as never,
    });
    mockedExec.mockResolvedValue({ ok: true, result: { invoiceNumber: 'INV-1' } });
    mockedApi.batchItemDone.mockResolvedValue({ success: true, data: { finalStatus: null } });
    // Start-of-run read (running) drives the loop; later reads see terminal.
    mockedApi.batchGet
      .mockResolvedValueOnce({ success: true, data: detail({ status: 'running' }) })
      .mockResolvedValue({ success: true, data: detail({ status: 'done', doneCount: 2 }) });

    const progress: string[] = [];
    const final = await runBatch('c1', 'u1', 'b1', {
      onProgress: (d) => progress.push(`${d.doneCount}/${d.totalCount}`),
    });

    expect(mockedExec).toHaveBeenCalledTimes(2);
    expect(mockedExec).toHaveBeenCalledWith('sales.create_invoice', { x: 1 }, { companyId: 'c1', userId: 'u1', postRequested: false });
    expect(mockedApi.batchItemDone).toHaveBeenCalledWith(
      'c1', 'u1', 'b1', 'i1', 'INV-1', { invoiceNumber: 'INV-1' },
    );
    expect(final?.status).toBe('done');
    expect(progress.length).toBeGreaterThan(0);
  });

  it('Phase-23 twin guard: executes when batchFindTwin reports no twin (absent)', async () => {
    mockedApi.batchClaim.mockResolvedValueOnce({
      success: true,
      data: [
        { id: 'i1', seq: 0, toolName: 'sales.create_invoice', args: { x: 1 }, afterSeq: null, attempts: 1, idempotencyKey: 'twin-key-1' },
      ] as never,
    });
    mockedApi.batchFindTwin.mockResolvedValue({ success: true, data: null } as never);
    mockedExec.mockResolvedValue({ ok: true, result: { invoiceNumber: 'INV-1' } });
    mockedApi.batchItemDone.mockResolvedValue({ success: true, data: { finalStatus: null } });
    mockedApi.batchGet
      .mockResolvedValueOnce({ success: true, data: detail({ status: 'running', requestHash: 'req-hash-1' }) })
      .mockResolvedValue({ success: true, data: detail({ status: 'done', doneCount: 1 }) });

    await runBatch('c1', 'u1', 'b1');

    expect(mockedApi.batchFindTwin).toHaveBeenCalledWith('c1', 'u1', 'req-hash-1', 'twin-key-1', 'b1');
    expect(mockedExec).toHaveBeenCalledTimes(1);
  });

  it('tracks progress locally with header-only sync (bounded full reads)', async () => {
    // Regression gate for the UI-thread freeze: the worker used to re-read
    // the FULL detail (every item + args JSON) after EVERY item — O(N²)
    // parsing on the main thread, where PGlite also executes. Now progress
    // is tracked locally and the DB is consulted header-only (no items).
    mockedApi.batchClaim.mockResolvedValueOnce({
      success: true,
      data: [
        { id: 'i1', seq: 0, toolName: 'sales.create_invoice', args: { x: 1 }, afterSeq: null, attempts: 1 },
        { id: 'i2', seq: 1, toolName: 'sales.create_invoice', args: { x: 2 }, afterSeq: null, attempts: 1 },
      ] as never,
    });
    mockedExec.mockResolvedValue({ ok: true, result: { invoiceNumber: 'INV-1' } });
    mockedApi.batchItemDone.mockResolvedValue({ success: true, data: { finalStatus: null } });
    // Start-of-run full read (running) + terminal-close full read (done).
    mockedApi.batchGet
      .mockResolvedValueOnce({ success: true, data: detail({ status: 'running' }) })
      .mockResolvedValue({ success: true, data: detail({ status: 'done', doneCount: 2 }) });
    // Header path: by end-of-round the DB already flipped to done (the fin
    // query fires when no queued/running items remain).
    const headerBase = {
      id: 'b1', kind: 'mixed', title: 'دفعة', totalCount: 2,
      doneCount: 0, failedCount: 0, skippedCount: 0,
      createdAt: '', updatedAt: '',
    };
    mockedApi.batchList.mockResolvedValue({
      success: true,
      data: [{ ...headerBase, status: 'done', doneCount: 2 }],
    });

    const progress: string[] = [];
    const final = await runBatch('c1', 'u1', 'b1', {
      onProgress: (d) => progress.push(`${d.doneCount}/${d.totalCount}`),
    });

    expect(mockedExec).toHaveBeenCalledTimes(2);
    expect(final?.status).toBe('done');
    expect(final?.doneCount).toBe(2);
    // Per-item progress came from local counters…
    expect(progress).toContain('1/2');
    expect(progress).toContain('2/2');
    // …the header path was used…
    expect(mockedApi.batchList).toHaveBeenCalledWith('c1', 'u1');
    // …and full detail was read only twice (start + terminal), not per item.
    expect(mockedApi.batchGet).toHaveBeenCalledTimes(2);
  });

  it('reports retryable failures with classification and keeps going', async () => {
    mockedApi.batchClaim.mockResolvedValueOnce({
      success: true,
      // attempts:1 = first failure → immediate retry (delay 0). Higher
      // attempt counts sleep per the backoff schedule (capped 10s) — a
      // separate concern covered by nextRetryDelayMs unit tests.
      data: [
        { id: 'i1', seq: 0, toolName: 't.a', args: {}, afterSeq: null, attempts: 1 },
        { id: 'i2', seq: 1, toolName: 't.b', args: {}, afterSeq: null, attempts: 1 },
      ] as never,
    });
    mockedExec
      .mockResolvedValueOnce({ ok: false, error: 'timeout', errorClass: { code: 'TIMEOUT', retryable: true } as never })
      .mockResolvedValueOnce({ ok: true, result: {} });
    mockedApi.batchItemFail.mockResolvedValue({ success: true, data: { retried: true, attempts: 1 } });
    mockedApi.batchItemDone.mockResolvedValue({ success: true, data: { finalStatus: null } });
    mockedApi.batchGet
      .mockResolvedValueOnce({ success: true, data: detail({ status: 'running' }) })
      .mockResolvedValue({ success: true, data: detail({ status: 'done', doneCount: 1 }) });

    await runBatch('c1', 'u1', 'b1');

    expect(mockedApi.batchItemFail).toHaveBeenCalledWith(
      'c1', 'u1', 'b1', 'i1', 'timeout', 'TIMEOUT', true,
    );
    // second item still executed after the first failed retryably
    expect(mockedExec).toHaveBeenCalledTimes(2);
  });

  it('P1: a TIMEOUT on a WRITE tool is never retried (abandoned promise may still commit)', async () => {
    // The timeout abandons — never aborts — the underlying promise. For a
    // write tool the abandoned call may commit at any moment, so re-running
    // the item would mint a duplicate financial document. It must fail
    // permanently with an honest code instead.
    const { registerTool, clearToolRegistry } = await import('../tools/registry');
    clearToolRegistry();
    registerTool({
      name: 't.write',
      labelAr: 'كتابة',
      descriptionAr: 'أداة كتابة اختبارية',
      permission: 'core.view',
      dangerLevel: 'write',
      parameters: { type: 'object', properties: {} },
      execute: async () => ({}),
    });
    try {
      mockedApi.batchClaim.mockResolvedValueOnce({
        success: true,
        data: [
          { id: 'i1', seq: 0, toolName: 't.write', args: {}, afterSeq: null, attempts: 1 },
        ] as never,
      });
      mockedExec.mockResolvedValueOnce({ ok: false, error: 'timeout', errorClass: { code: 'TIMEOUT', retryable: true } as never });
      mockedApi.batchItemFail.mockResolvedValue({ success: true, data: { retried: false, finalStatus: 'partial' } });
      mockedApi.batchGet
        .mockResolvedValueOnce({ success: true, data: detail({ status: 'running' }) })
        .mockResolvedValue({ success: true, data: detail({ status: 'partial', failedCount: 1 }) });

      const final = await runBatch('c1', 'u1', 'b1');

      // Code stays TIMEOUT (classifiable by errorTaxonomy); the duplicate
      // protection is retryable=false.
      expect(mockedApi.batchItemFail).toHaveBeenCalledWith(
        'c1', 'u1', 'b1', 'i1', 'timeout', 'TIMEOUT', false,
      );
      expect(final?.status).toBe('partial');
    } finally {
      clearToolRegistry();
    }
  });

  it('stops early when the batch finalizes mid-run', async () => {
    mockedApi.batchClaim.mockResolvedValueOnce({
      success: true,
      data: [{ id: 'i1', seq: 0, toolName: 't.a', args: {}, afterSeq: null, attempts: 1 }] as never,
    });
    mockedExec.mockResolvedValue({ ok: true, result: {} });
    mockedApi.batchItemDone.mockResolvedValue({ success: true, data: { finalStatus: 'partial' } });
    mockedApi.batchGet
      .mockResolvedValueOnce({ success: true, data: detail({ status: 'running' }) })
      .mockResolvedValue({
        success: true,
        data: detail({ status: 'partial', doneCount: 1, failedCount: 1 }),
      });

    const final = await runBatch('c1', 'u1', 'b1');
    expect(final?.status).toBe('partial');
    expect(mockedApi.batchClaim).toHaveBeenCalledTimes(1);
  });

  it('returns null when the batch cannot be read', async () => {
    mockedApi.batchGet.mockResolvedValue({ success: false, error: 'gone' });
    expect(await runBatch('c1', 'u1', 'missing')).toBeNull();
  });

  it('honors shouldStop between waves', async () => {
    // B1: independent items share one wave, so this test chains i2 after i1
    // via a ref (two waves) — stop is honored between waves of work, and
    // in-flight items always finish.
    mockedApi.batchClaim.mockResolvedValueOnce({
      success: true,
      data: [
        { id: 'i1', seq: 0, toolName: 't.a', args: {}, ref: 'w1', afterSeq: null, attempts: 1 },
        { id: 'i2', seq: 1, toolName: 't.b', args: { id: '{{w1.id}}' }, afterSeq: null, attempts: 1 },
      ] as never,
    });
    mockedExec.mockResolvedValue({ ok: true, result: {} });
    mockedApi.batchItemDone.mockResolvedValue({ success: true, data: { finalStatus: null } });
    mockedApi.batchGet
      .mockResolvedValueOnce({ success: true, data: detail({ status: 'running' }) })
      .mockResolvedValue({ success: true, data: detail() });

    let calls = 0;
    await runBatch('c1', 'u1', 'b1', { shouldStop: () => ++calls > 1 });
    // first wave executed (i1), then stop checked before the second wave
    expect(mockedExec).toHaveBeenCalledTimes(1);
  });

  it('P1 stop-wedge: stopping releases the unexecuted chunk remainder (no attempt burned)', async () => {
    // B1: i2/i3 chain off i1's ref so they sit in a later wave — the stop
    // below releases exactly the never-started ids.
    mockedApi.batchClaim.mockResolvedValueOnce({
      success: true,
      data: [
        { id: 'i1', seq: 0, toolName: 't.a', args: {}, ref: 'w1', afterSeq: null, attempts: 1 },
        { id: 'i2', seq: 1, toolName: 't.b', args: { id: '{{w1.id}}' }, afterSeq: null, attempts: 1 },
        { id: 'i3', seq: 2, toolName: 't.c', args: { id: '{{w1.id}}' }, afterSeq: null, attempts: 1 },
      ] as never,
    });
    mockedExec.mockResolvedValue({ ok: true, result: {} });
    mockedApi.batchItemDone.mockResolvedValue({ success: true, data: { finalStatus: null } });
    mockedApi.batchGet
      .mockResolvedValueOnce({ success: true, data: detail({ status: 'running' }) })
      .mockResolvedValue({ success: true, data: detail() });

    let calls = 0;
    await runBatch('c1', 'u1', 'b1', { shouldStop: () => ++calls > 1 });

    expect(mockedExec).toHaveBeenCalledTimes(1);
    // i2 + i3 (never started) are released to queued via the workerId-scoped
    // channel — the next resume claims them immediately, no 30-min wedge.
    expect(mockedApi.batchRelease).toHaveBeenCalledTimes(1);
    expect(mockedApi.batchRelease).toHaveBeenCalledWith('c1', 'u1', 'b1', expect.any(String), ['i2', 'i3']);
  });

  it('P1 RATE_LIMIT: waits out the window and retries in place (no fail call)', async () => {
    mockedApi.batchClaim.mockResolvedValueOnce({
      success: true,
      data: [
        { id: 'i1', seq: 0, toolName: 't.a', args: {}, afterSeq: null, attempts: 1 },
      ] as never,
    });
    mockedExec
      .mockResolvedValueOnce({
        ok: false,
        error: 'تجاوز حد الاستدعاءات — test path',
        errorClass: { code: 'RATE_LIMIT', retryable: true },
      } as never)
      .mockResolvedValueOnce({ ok: true, result: { invoiceId: 'inv-9' } });
    mockedApi.batchItemDone.mockResolvedValue({ success: true, data: { finalStatus: 'done' } });
    mockedApi.batchGet
      .mockResolvedValueOnce({ success: true, data: detail({ status: 'running' }) })
      .mockResolvedValue({ success: true, data: detail({ status: 'done', doneCount: 1 }) });

    // Test-only short cooldown (production waits the real 60s window).
    const final = await runBatch('c1', 'u1', 'b1', { rateLimitWindowMs: 1500 });

    // executed twice (original + in-place retry), failed NEVER — the attempt
    // budget is untouched and no dependent cascade fires.
    expect(mockedExec).toHaveBeenCalledTimes(2);
    expect(mockedApi.batchItemFail).not.toHaveBeenCalled();
    expect(mockedApi.batchItemDone).toHaveBeenCalledTimes(1);
    expect(final?.status).toBe('done');
  });
});

describe('runBatch lifecycle guards', () => {
  it('recovers stale running items before starting', async () => {
    mockedApi.batchGet.mockResolvedValue({ success: true, data: detail({ status: 'done', doneCount: 2 }) });
    await runBatch('c1', 'u1', 'b1');
    expect(mockedApi.batchRecover).toHaveBeenCalledWith('c1', 'u1', 'b1');
  });

  it('exits (no infinite loop) when the batch is paused', async () => {
    mockedApi.batchGet.mockResolvedValue({ success: true, data: detail({ status: 'paused' }) });
    const final = await runBatch('c1', 'u1', 'b1');
    expect(final?.status).toBe('paused');
    expect(mockedApi.batchClaim).not.toHaveBeenCalled();
  });

  it('exits when the batch is cancelled', async () => {
    mockedApi.batchGet.mockResolvedValue({ success: true, data: detail({ status: 'cancelled' }) });
    const final = await runBatch('c1', 'u1', 'b1');
    expect(final?.status).toBe('cancelled');
    expect(mockedExec).not.toHaveBeenCalled();
  });

  it('never stacks two workers on the same batch', async () => {
    mockedApi.batchClaim.mockResolvedValue({ success: true, data: [] });
    mockedApi.batchGet.mockResolvedValue({ success: true, data: detail({ status: 'paused' }) });
    const [a, b] = await Promise.all([runBatch('c1', 'u1', 'b1'), runBatch('c1', 'u1', 'b1')]);
    expect(a?.status).toBe('paused');
    expect(b?.status).toBe('paused');
    // second call short-circuits to a refresh instead of a second loop
    expect(mockedApi.batchRecover).toHaveBeenCalledTimes(1);
  });
});

describe('ref substitution', () => {
  it('substitutes {{ref.id}} from a completed dependency before executing', async () => {
    mockedApi.batchClaim.mockResolvedValueOnce({
      success: true,
      data: [
        { id: 'i1', seq: 0, toolName: 't.make', args: {}, afterSeq: null, ref: 'sup', attempts: 1 },
        { id: 'i2', seq: 1, toolName: 't.use', args: { supplierId: '{{sup.id}}' }, afterSeq: 0, ref: null, attempts: 1 },
      ] as never,
    });
    mockedExec
      .mockResolvedValueOnce({ ok: true, result: { id: 's-1', name: 'مورد' } })
      .mockResolvedValueOnce({ ok: true, result: {} });
    mockedApi.batchItemDone.mockResolvedValue({ success: true, data: { finalStatus: null } });
    mockedApi.batchGet
      .mockResolvedValueOnce({ success: true, data: detail({ status: 'running' }) })
      .mockResolvedValue({ success: true, data: detail({ status: 'done', doneCount: 2 }) });

    await runBatch('c1', 'u1', 'b1');

    expect(mockedExec).toHaveBeenNthCalledWith(2, 't.use', { supplierId: 's-1' }, { companyId: 'c1', userId: 'u1', postRequested: false });
    // outputs persisted via resultData on done
    expect(mockedApi.batchItemDone).toHaveBeenCalledWith(
      'c1', 'u1', 'b1', 'i1', 's-1', expect.objectContaining({ id: 's-1' }),
    );
  });

  it('fails loudly with UNRESOLVED_REF when the ref is unknown', async () => {
    mockedApi.batchClaim.mockResolvedValueOnce({
      success: true,
      data: [
        { id: 'i9', seq: 0, toolName: 't.use', args: { supplierId: '{{ghost.id}}' }, afterSeq: null, ref: null, attempts: 1 },
      ] as never,
    });
    mockedApi.batchItemFail.mockResolvedValue({ success: true, data: { retried: false, skipped: 0, finalStatus: null } });
    mockedApi.batchGet
      .mockResolvedValueOnce({ success: true, data: detail({ status: 'running' }) })
      .mockResolvedValue({ success: true, data: detail({ status: 'done', doneCount: 0, failedCount: 1 }) });

    await runBatch('c1', 'u1', 'b1');

    expect(mockedExec).not.toHaveBeenCalled();
    expect(mockedApi.batchItemFail).toHaveBeenCalledWith(
      'c1', 'u1', 'b1', 'i9', expect.stringMatching(/ghost/), 'UNRESOLVED_REF', false,
    );
  });
});

describe('JEV enforcement', () => {
  it('checks JEV before executing a posting batch item', async () => {
    const { registerTool, clearToolRegistry } = await import('../tools/registry');
    clearToolRegistry();
    registerTool({
      name: 'sales.post_invoice',
      labelAr: 'ترحيل فاتورة',
      descriptionAr: 'ترحيل فاتورة مبيعات',
      permission: 'sales.post',
      dangerLevel: 'write',
      parameters: { type: 'object', properties: {} },
      execute: async () => ({}),
    });
    try {
      jevMocks.checkJevPostingTool.mockResolvedValueOnce({
        applicable: true,
        result: {
          verdict: 'block',
          riskScore: 3,
          periodClosedProb: 0.95,
          vatOkProb: 1,
          confidence: 0.95,
          reason: 'الفترة مقفلة',
          jevUsed: true,
          latencyMs: 1,
        },
      });
      mockedApi.batchClaim.mockResolvedValueOnce({
        success: true,
        data: [{ id: 'blocked-1', seq: 0, toolName: 'sales.post_invoice', args: {}, afterSeq: null, attempts: 1 }],
      });
      mockedApi.batchItemFail.mockResolvedValue({
        success: true,
        data: { retried: false, finalStatus: 'partial' },
      });
      mockedApi.batchGet
        .mockResolvedValueOnce({ success: true, data: detail({ status: 'running', postRequested: true }) })
        .mockResolvedValue({ success: true, data: detail({ status: 'partial', failedCount: 1 }) });

      const final = await runBatch('c1', 'u1', 'b1');

      expect(jevMocks.checkJevPostingTool).toHaveBeenCalledWith(
        'c1',
        'sales.post_invoice',
        expect.objectContaining({ name: 'sales.post_invoice' }),
        {},
      );
      expect(mockedExec).not.toHaveBeenCalled();
      expect(mockedApi.batchItemFail).toHaveBeenCalledWith(
        'c1', 'u1', 'b1', 'blocked-1', expect.stringContaining('JEV'), 'JEV_POSTING_BLOCKED', false,
      );
      expect(final?.status).toBe('partial');
    } finally {
      clearToolRegistry();
    }
  });

  it('rechecks JEV after a rate-limit wait before retrying a posting item', async () => {
    const allow = {
      applicable: true,
      result: {
        verdict: 'allow' as const,
        riskScore: 0,
        periodClosedProb: 0,
        vatOkProb: 1,
        confidence: 0.8,
        reason: 'سليم',
        jevUsed: true,
        latencyMs: 1,
      },
    };
    const block = {
      applicable: true,
      result: {
        verdict: 'block' as const,
        riskScore: 3,
        periodClosedProb: 0.95,
        vatOkProb: 1,
        confidence: 0.95,
        reason: 'الفترة مقفلة',
        jevUsed: true,
        latencyMs: 1,
      },
    };
    jevMocks.checkJevPostingTool
      .mockResolvedValueOnce(allow)
      .mockResolvedValueOnce(block);
    mockedApi.batchClaim.mockResolvedValueOnce({
      success: true,
      data: [{ id: 'recheck-1', seq: 0, toolName: 'sales.post_invoice', args: {}, afterSeq: null, attempts: 1 }],
    });
    mockedExec.mockResolvedValueOnce({
      ok: false,
      error: 'تجاوز حد الاستدعاءات — test path',
      errorClass: { code: 'RATE_LIMIT', retryable: true },
    } as never);
    mockedApi.batchItemFail.mockResolvedValue({
      success: true,
      data: { retried: false, finalStatus: 'partial' },
    });
    mockedApi.batchGet
      .mockResolvedValueOnce({ success: true, data: detail({ status: 'running', postRequested: true }) })
      .mockResolvedValue({ success: true, data: detail({ status: 'partial', failedCount: 1 }) });

    const final = await runBatch('c1', 'u1', 'b1', { rateLimitWindowMs: 1 });

    expect(jevMocks.checkJevPostingTool).toHaveBeenCalledTimes(2);
    expect(mockedExec).toHaveBeenCalledTimes(1);
    expect(mockedApi.batchItemFail).toHaveBeenCalledWith(
      'c1', 'u1', 'b1', 'recheck-1', expect.stringContaining('JEV'), 'JEV_POSTING_BLOCKED', false,
    );
    expect(final?.status).toBe('partial');
  });

  it('Phase-24 post gate: posting item refused when batch intent is absent (legacy/null)', async () => {
    const { registerTool, clearToolRegistry } = await import('../tools/registry');
    clearToolRegistry();
    registerTool({
      name: 'sales.post_invoice',
      labelAr: 'ترحيل فاتورة',
      descriptionAr: 'ترحيل فاتورة مبيعات',
      permission: 'sales.post',
      dangerLevel: 'post',
      parameters: { type: 'object', properties: {} },
      execute: async () => ({}),
    });
    try {
      mockedApi.batchClaim.mockResolvedValueOnce({
        success: true,
        data: [{ id: 'gate-1', seq: 0, toolName: 'sales.post_invoice', args: {}, afterSeq: null, attempts: 1 }],
      });
      mockedApi.batchItemFail.mockResolvedValue({
        success: true,
        data: { retried: false, finalStatus: 'partial' },
      });
      // No postRequested on the detail → legacy read as false (fail-closed).
      mockedApi.batchGet
        .mockResolvedValueOnce({ success: true, data: detail({ status: 'running' }) })
        .mockResolvedValue({ success: true, data: detail({ status: 'partial', failedCount: 1 }) });

      const final = await runBatch('c1', 'u1', 'b1');

      expect(mockedExec).not.toHaveBeenCalled();
      expect(jevMocks.checkJevPostingTool).not.toHaveBeenCalled();
      expect(mockedApi.batchItemFail).toHaveBeenCalledWith(
        'c1', 'u1', 'b1', 'gate-1', expect.stringContaining('الترحيل ممنوع'), expect.anything(), false,
      );
      expect(final?.status).toBe('partial');
    } finally {
      clearToolRegistry();
    }
  });
});

describe('B1 wavePartition — producer→consumer order, independent side-by-side', () => {
  const item = (overrides: Record<string, unknown>) =>
    ({
      id: 'x', seq: 0, toolName: 't.a', args: {}, afterSeq: null, ref: null, attempts: 1,
      ...overrides,
    }) as never;

  it('puts independent items in a single wave', () => {
    const waves = wavePartition([
      item({ id: 'a', seq: 0 }),
      item({ id: 'b', seq: 1 }),
      item({ id: 'c', seq: 2 }),
    ]);
    expect(waves).toHaveLength(1);
    expect(waves[0].map((i) => (i as { id: string }).id)).toEqual(['a', 'b', 'c']);
  });

  it('orders ref chains across waves (supplier before its invoices)', () => {
    const waves = wavePartition([
      item({ id: 's', seq: 0, ref: 'sup1', toolName: 'purchases.create_supplier' }),
      item({ id: 'v1', seq: 1, args: { supplierId: '{{sup1.id}}' } }),
      item({ id: 'v2', seq: 2, args: { supplierId: '@sup1' } }),
    ]);
    expect(waves).toHaveLength(2);
    expect(waves[0].map((i) => (i as { id: string }).id)).toEqual(['s']);
    expect(waves[1].map((i) => (i as { id: string }).id).sort()).toEqual(['v1', 'v2']);
  });

  it('doomedSeqs cascades transitively across ALL parents (multi-parent doomed)', () => {
    const items = [
      item({ id: 'a', seq: 0, ref: 'a' }),
      item({ id: 'b', seq: 1, ref: 'b' }),
      item({ id: 'c', seq: 2, ref: 'c', args: { x: '{{a}}', y: '@b' } }),
      item({ id: 'd', seq: 3, args: { z: '{{c}}' } }),
    ];
    expect([...doomedSeqs(items, 0)].sort()).toEqual([0, 2, 3]);
    expect([...doomedSeqs(items, 1)].sort()).toEqual([1, 2, 3]);
    expect([...doomedSeqs(items, 2)].sort()).toEqual([2, 3]);
  });

  it('orders multi-parent consumers after ALL parents ({{a}} + {{b}})', () => {
    const waves = wavePartition([
      item({ id: 'a', seq: 0, ref: 'a' }),
      item({ id: 'b', seq: 1, ref: 'b' }),
      item({ id: 'c', seq: 2, args: { x: '{{a}}', y: '@b' } }),
    ]);
    expect(waves).toHaveLength(2);
    expect(waves[0].map((i) => (i as { id: string }).id).sort()).toEqual(['a', 'b']);
    expect(waves[1].map((i) => (i as { id: string }).id)).toEqual(['c']);
  });

  it('honors numeric after_seq edges inside the chunk', () => {
    const waves = wavePartition([
      item({ id: 'a', seq: 0 }),
      item({ id: 'b', seq: 1, afterSeq: 0 }),
    ]);
    expect(waves).toHaveLength(2);
    expect(waves[0][0]).toMatchObject({ id: 'a' });
    expect(waves[1][0]).toMatchObject({ id: 'b' });
  });

  it('never hangs on cycles — degrades to one sequential tail', () => {
    const waves = wavePartition([
      item({ id: 'a', seq: 0, ref: 'ra', args: { x: '{{rb}}' } }),
      item({ id: 'b', seq: 1, ref: 'rb', args: { x: '{{ra}}' } }),
    ]);
    expect(waves).toHaveLength(1);
    expect(waves[0]).toHaveLength(2);
  });

  it('wave width is 3 (overlap without saturating PGlite/UI)', () => {
    expect(BATCH_WAVE_CONCURRENCY).toBe(3);
  });
});

describe('B1 parallel flights — independent items overlap, dependents wait', () => {
  beforeEach(() => {
    mockedApi.batchList.mockResolvedValue({ success: true, data: [] });
  });

  it('executes an independent chunk concurrently and completes all', async () => {
    mockedApi.batchClaim.mockResolvedValueOnce({
      success: true,
      data: [
        { id: 'i1', seq: 0, toolName: 'sales.create_invoice', args: { x: 1 }, afterSeq: null, attempts: 1 },
        { id: 'i2', seq: 1, toolName: 'sales.create_invoice', args: { x: 2 }, afterSeq: null, attempts: 1 },
        { id: 'i3', seq: 2, toolName: 'sales.create_invoice', args: { x: 3 }, afterSeq: null, attempts: 1 },
      ] as never,
    });
    let inFlight = 0;
    let maxFlight = 0;
    mockedExec.mockImplementation(async () => {
      inFlight += 1;
      maxFlight = Math.max(maxFlight, inFlight);
      await new Promise((r) => setTimeout(r, 10));
      inFlight -= 1;
      return { ok: true, result: { invoiceNumber: 'INV-1' } };
    });
    mockedApi.batchItemDone.mockResolvedValue({ success: true, data: { finalStatus: null } });
    mockedApi.batchGet
      .mockResolvedValueOnce({ success: true, data: detail({ status: 'running' }) })
      .mockResolvedValue({ success: true, data: detail({ status: 'done', doneCount: 3 }) });

    const final = await runBatch('c1', 'u1', 'b1');
    expect(mockedExec).toHaveBeenCalledTimes(3);
    expect(maxFlight).toBeGreaterThan(1);
    expect(maxFlight).toBeLessThanOrEqual(BATCH_WAVE_CONCURRENCY);
    expect(final?.status).toBe('done');
  });

  it('resolves intra-chunk refs in wave order (consumer sees producer output)', async () => {
    mockedApi.batchClaim.mockResolvedValueOnce({
      success: true,
      data: [
        { id: 's', seq: 0, toolName: 'purchases.create_supplier', args: { name: 'الشجاع' }, ref: 'sup1', afterSeq: null, attempts: 1 },
        { id: 'v', seq: 1, toolName: 'purchases.create_invoice', args: { supplierId: '{{sup1.id}}' }, afterSeq: null, attempts: 1 },
      ] as never,
    });
    mockedExec.mockImplementation(async (name: string) => {
      if (name === 'purchases.create_supplier') return { ok: true, result: { supplierId: 'sup-uuid-1' } };
      return { ok: true, result: { invoiceNumber: 'PINV-1' } };
    });
    mockedApi.batchItemDone.mockResolvedValue({ success: true, data: { finalStatus: null } });
    mockedApi.batchGet
      .mockResolvedValueOnce({ success: true, data: detail({ status: 'running' }) })
      .mockResolvedValue({ success: true, data: detail({ status: 'done', doneCount: 2 }) });

    const final = await runBatch('c1', 'u1', 'b1');
    expect(mockedExec).toHaveBeenCalledWith(
      'purchases.create_invoice', { supplierId: 'sup-uuid-1' }, { companyId: 'c1', userId: 'u1', postRequested: false },
    );
    expect(final?.status).toBe('done');
  });
});

describe('extractResultRef / batchProgressLine', () => {
  it('picks the first human document reference', () => {
    expect(extractResultRef({ invoiceNumber: 'INV-1', id: 'x' })).toBe('INV-1');
    expect(extractResultRef({ id: 'abc' })).toBe('abc');
    expect(extractResultRef(null)).toBeNull();
    expect(extractResultRef('text')).toBeNull();
  });

  it('renders the shared Arabic progress line', () => {
    expect(batchProgressLine(detail({ doneCount: 3, failedCount: 1, skippedCount: 0, totalCount: 10 }) as never))
      .toBe('أُنجز 3 — فشل 1 — تُخطّي 0 — متبقٍ 6 (من 10)');
  });
});

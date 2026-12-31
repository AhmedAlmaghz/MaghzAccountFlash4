import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { readFileSync } from 'fs';
import { join } from 'path';
import { PGlite } from '@electric-sql/pglite';
import * as core from './batchQueueCore.js';
import { truncateScalarsForPersist as rendererTruncate } from '../../src/modules/ai/engine/batchQueue.ts';

/**
 * Phase-23 queue core â€” REAL database integration (PGlite runs actual
 * PostgreSQL WASM, so the exact SQL shipped in api/_lib/batchQueueCore.js
 * executes here â€” the same code path both transports use in production).
 * Schema = 0000_init baseline + squashed 0001–0022 (the core's required surface).
 * FK parent rows (company/user) are created with dummy UUIDs disabled â†’
 * we insert minimal parents instead.
 */

const COMPANY = '11111111-1111-4111-8111-111111111111';
const USER = '22222222-2222-4222-8222-222222222222';
const USER2 = '33333333-3333-4333-8333-333333333333';

let db;
let exec;

function item(i, extra = {}) {
  return {
    tool_name: 'sales.create_invoice',
    args: { customerId: `cust-${i}`, amount: i * 10 },
    after_seq: null,
    idempotency_key: `k-${i}`,
    label: `ط¹ظ†طµط± ${i}`,
    ref: null,
    ...extra,
  };
}

beforeAll(async () => {
  db = new PGlite();
  const root = process.cwd();
  const base = readFileSync(join(root, 'drizzle/0000_init.sql'), 'utf8');
  // Post-squash: old 0015+0016 live inside the single consolidated file —
  // apply it ONCE (a second raw pass re-creates 0019 views over their
  // 0021/0022 shapes and fails "cannot drop columns from view").
  const squashed = readFileSync(join(root, 'drizzle/0001_squashed_0001_0022.sql'), 'utf8');
  // Baseline uses statement-breakpoint markers (drizzle runner syntax);
  // strip them and run in one exec â€” the baseline is idempotent by design.
  const clean = (s) => s.replace(/--> statement-breakpoint/g, ';');
  await db.exec(clean(base));
  await db.exec(clean(squashed));
  await db.query(
    `INSERT INTO companies (id, name) VALUES ($1, 'ط´ط±ظƒط© ط§ظ„ط§ط®طھط¨ط§ط±') ON CONFLICT (id) DO NOTHING`,
    [COMPANY],
  );
  await db.query(
    `INSERT INTO users (id, company_id, username, password_hash) VALUES ($1, $2, 'tester', 'x') ON CONFLICT (id) DO NOTHING`,
    [USER, COMPANY],
  );
  await db.query(
    `INSERT INTO users (id, company_id, username, password_hash) VALUES ($1, $2, 'other', 'x') ON CONFLICT (id) DO NOTHING`,
    [USER2, COMPANY],
  );
  exec = {
    query: async (sql, params) => {
      const res = await db.query(sql, params);
      return res.rows;
    },
  };
}, 120_000);

afterAll(async () => {
  await db?.close();
});

describe('batchQueueCore (real PG via PGlite)', () => {
  it('creates 600 items in ONE batch (no 500 cap, chunked inserts)', async () => {
    const items = Array.from({ length: 600 }, (_, i) => item(i));
    const res = await core.createBatch(exec, {
      companyId: COMPANY, userId: USER, title: 'ظƒط¨ظٹط±', kind: 'sales_invoice',
      items,
    });
    expect(res.total).toBe(600);
    expect(res.inserted).toBe(600);
    const detail = await core.getBatch(exec, { companyId: COMPANY, userId: USER, batchId: res.batchId });
    expect(detail.items).toHaveLength(600);
    expect(detail.status).toBe('pending');
  });

  it('dedupes intra-payload keys and reports post-dedupe total', async () => {
    const res = await core.createBatch(exec, {
      companyId: COMPANY, userId: USER, title: 'ظ…ظƒط±ط±',
      items: [item(1, { idempotency_key: 'dup' }), item(2, { idempotency_key: 'dup' }), item(3)],
    });
    expect(res.total).toBe(2);
  });

  it('planâ†’appendâ†’commit lifecycle with cross-append ref edges', async () => {
    const plan = await core.createBatch(exec, {
      companyId: COMPANY, userId: USER, title: 'مسودة', status: 'draft', expectedCount: 3,
      items: [],
    });
    // Append 1: producer with a ref.
    const a1 = await core.appendBatchItems(exec, {
      companyId: COMPANY, userId: USER, batchId: plan.batchId,
      items: [item(10, { idempotency_key: 'p1', ref: 'inv' })],
    });
    expect(a1).toMatchObject({ appended: 1, deduped: 0, total: 1, firstSeq: 0 });
    // Append 2: consumer by ref NAME (prior append) + local dep on sibling.
    const a2 = await core.appendBatchItems(exec, {
      companyId: COMPANY, userId: USER, batchId: plan.batchId,
      items: [
        item(11, { idempotency_key: 'p2', depends_on: { refs: ['inv'] } }),
        item(12, { idempotency_key: 'p3', depends_on: { locals: [0] } }),
      ],
    });
    expect(a2.appended).toBe(2);
    expect(a2.total).toBe(3);
    expect(a2.firstSeq).toBe(1);

    // Re-appending the same items dedupes (no double staging).
    const a3 = await core.appendBatchItems(exec, {
      companyId: COMPANY, userId: USER, batchId: plan.batchId,
      items: [item(11, { idempotency_key: 'p2', depends_on: { refs: ['inv'] } })],
    });
    expect(a3.appended).toBe(0);
    expect(a3.deduped).toBe(1);

    // Draft is NOT claimable before commit.
    const early = await core.claimBatch(exec, {
      companyId: COMPANY, userId: USER, batchId: plan.batchId, workerId: 'w1',
    });
    expect(early).toHaveLength(0);

    const sealed = await core.commitBatch(exec, { companyId: COMPANY, userId: USER, batchId: plan.batchId });
    expect(sealed.total).toBe(3);
    expect(sealed.expectedCount).toBe(3);

    // Claim gate honors the dependency EDGE TABLE: only the producer first.
    const c1 = await core.claimBatch(exec, {
      companyId: COMPANY, userId: USER, batchId: plan.batchId, workerId: 'w1',
    });
    expect(c1.map((i) => i.seq)).toEqual([0]);
    await core.itemDone(exec, {
      companyId: COMPANY, userId: USER, batchId: plan.batchId, itemId: c1[0].id,
      resultRef: 'INV-1', resultData: { id: 'x1' },
    });
    const c2 = await core.claimBatch(exec, {
      companyId: COMPANY, userId: USER, batchId: plan.batchId, workerId: 'w1',
    });
    expect(c2.map((i) => i.seq)).toEqual([1]);
    await core.itemDone(exec, {
      companyId: COMPANY, userId: USER, batchId: plan.batchId, itemId: c2[0].id,
      resultRef: null, resultData: { id: 'x2' },
    });
    const c3 = await core.claimBatch(exec, {
      companyId: COMPANY, userId: USER, batchId: plan.batchId, workerId: 'w1',
    });
    expect(c3.map((i) => i.seq)).toEqual([2]);
    const fin = await core.itemDone(exec, {
      companyId: COMPANY, userId: USER, batchId: plan.batchId, itemId: c3[0].id,
      resultRef: null, resultData: { id: 'x3' },
    });
    expect(fin.finalStatus).toBe('done');
  });

  it('append to a sealed (non-draft) batch is refused', async () => {
    const res = await core.createBatch(exec, {
      companyId: COMPANY, userId: USER, title: 'ظ…ط®طھظˆظ…', items: [item(20)],
    });
    await expect(core.appendBatchItems(exec, {
      companyId: COMPANY, userId: USER, batchId: res.batchId, items: [item(21)],
    })).rejects.toThrow(/مسودة/);
  });

  it('MULTI-producer ref deps gate the claim until ALL producers done', async () => {
    const res = await core.createBatch(exec, {
      companyId: COMPANY, userId: USER, title: 'ظ…طھط¹ط¯ط¯ ط§ظ„ظ…ظ†طھط¬ظٹظ†',
      items: [
        item(30, { idempotency_key: 'm1', ref: 'a' }),
        item(31, { idempotency_key: 'm2', ref: 'b' }),
        item(32, {
          idempotency_key: 'm3',
          args: { x: '{{a.id}}', y: '{{b.id}}' },
          depends_on: { refs: ['a', 'b'] },
        }),
      ],
    });
    const first = await core.claimBatch(exec, {
      companyId: COMPANY, userId: USER, batchId: res.batchId, workerId: 'w2',
    });
    expect(first.map((i) => i.seq).sort()).toEqual([0, 1]);
    for (const it of first) {
      await core.itemDone(exec, {
        companyId: COMPANY, userId: USER, batchId: res.batchId, itemId: it.id,
        resultRef: null, resultData: { id: `id-${it.seq}` },
      });
    }
    const second = await core.claimBatch(exec, {
      companyId: COMPANY, userId: USER, batchId: res.batchId, workerId: 'w2',
    });
    expect(second.map((i) => i.seq)).toEqual([2]);
  });

  it('permanent failure cascades skips over the edge table', async () => {
    const res = await core.createBatch(exec, {
      companyId: COMPANY, userId: USER, title: 'ط´ظ„ط§ظ„',
      items: [
        item(40, { idempotency_key: 'f1', ref: 'root' }),
        item(41, { idempotency_key: 'f2', depends_on: { refs: ['root'] } }),
        item(42, { idempotency_key: 'f3', args: { z: '@root' }, depends_on: { refs: ['root'] } }),
      ],
    });
    const claimed = await core.claimBatch(exec, {
      companyId: COMPANY, userId: USER, batchId: res.batchId, workerId: 'w3',
    });
    expect(claimed).toHaveLength(1);
    const failed = await core.itemFail(exec, {
      companyId: COMPANY, userId: USER, batchId: res.batchId, itemId: claimed[0].id,
      error: 'boom', errorCode: 'X', retryable: false,
    });
    expect(failed.retried).toBe(false);
    expect(failed.skipped).toBe(2);
    expect(failed.finalStatus).toBe('partial');
  });

  it('cross-user isolation: another user cannot see or claim the batch', async () => {
    const res = await core.createBatch(exec, {
      companyId: COMPANY, userId: USER, title: 'ظ…ط¹ط²ظˆظ„', items: [item(50)],
    });
    await expect(core.getBatch(exec, {
      companyId: COMPANY, userId: USER2, batchId: res.batchId,
    })).rejects.toThrow(/not found/i);
    const claimed = await core.claimBatch(exec, {
      companyId: COMPANY, userId: USER2, batchId: res.batchId, workerId: 'wx',
    });
    expect(claimed).toHaveLength(0);
  });

  it('findDoneTwin matches only same request_hash + done items', async () => {
    const res = await core.createBatch(exec, {
      companyId: COMPANY, userId: USER, title: 'طھظˆط£ظ…', requestHash: 'u:abc',
      items: [item(60, { idempotency_key: 'twin-key' })],
    });
    const claimed = await core.claimBatch(exec, {
      companyId: COMPANY, userId: USER, batchId: res.batchId, workerId: 'w4',
    });
    await core.itemDone(exec, {
      companyId: COMPANY, userId: USER, batchId: res.batchId, itemId: claimed[0].id,
      resultRef: null, resultData: { id: 'z' },
    });
    const other = await core.createBatch(exec, {
      companyId: COMPANY, userId: USER, title: 'ط¢ط®ط±', requestHash: 'u:abc', items: [item(61)],
    });
    const hit = await core.findDoneTwin(exec, {
      companyId: COMPANY, requestHash: 'u:abc', idempotencyKey: 'twin-key', excludeBatchId: other.batchId,
    });
    expect(hit).toEqual({ batchId: res.batchId, seq: 0 });
    const miss = await core.findDoneTwin(exec, {
      companyId: COMPANY, requestHash: 'u:DIFFERENT', idempotencyKey: 'twin-key', excludeBatchId: other.batchId,
    });
    expect(miss).toBeNull();
  });

  it('Phase-24: postRequested persists explicitly and reads back fail-closed', async () => {
    const withIntent = await core.createBatch(exec, {
      companyId: COMPANY, userId: USER, title: 'ط¨ظ†ظٹط© طھط±ط­ظٹظ„', postRequested: true, items: [item(80)],
    });
    const d1 = await core.getBatch(exec, { companyId: COMPANY, userId: USER, batchId: withIntent.batchId });
    expect(d1.postRequested).toBe(true);
    const without = await core.createBatch(exec, {
      companyId: COMPANY, userId: USER, title: 'ط¨ط¯ظˆظ† ظ†ظٹط©', items: [item(81)],
    });
    const d2 = await core.getBatch(exec, { companyId: COMPANY, userId: USER, batchId: without.batchId });
    expect(d2.postRequested).toBe(false);
    const listed = await core.listBatches(exec, { companyId: COMPANY, userId: USER });
    expect(listed.find((b) => b.id === withIntent.batchId)?.postRequested).toBe(true);
  });

  it('retryFailed requeues and revives the doomed chain', async () => {
    const res = await core.createBatch(exec, {
      companyId: COMPANY, userId: USER, title: 'ط¥ط­ظٹط§ط،',
      items: [
        item(70, { idempotency_key: 'r1', ref: 'root' }),
        item(71, { idempotency_key: 'r2', depends_on: { refs: ['root'] } }),
      ],
    });
    const claimed = await core.claimBatch(exec, {
      companyId: COMPANY, userId: USER, batchId: res.batchId, workerId: 'w5',
    });
    await core.itemFail(exec, {
      companyId: COMPANY, userId: USER, batchId: res.batchId, itemId: claimed[0].id,
      error: 'x', errorCode: 'X', retryable: false,
    });
    const retried = await core.retryFailedBatch(exec, {
      companyId: COMPANY, userId: USER, batchId: res.batchId,
    });
    expect(retried.requeued).toBe(1);
    expect(retried.unskipped).toBe(1);
    const again = await core.claimBatch(exec, {
      companyId: COMPANY, userId: USER, batchId: res.batchId, workerId: 'w5',
    });
    expect(again.map((i) => i.seq)).toEqual([0]);
  });
});

describe('truncateScalarsForPersist parity with the renderer copy', () => {
  it('produces identical output on a shared corpus', () => {
    const corpus = [
      null,
      {},
      { id: 'abc' },
      { invoiceId: 'x'.repeat(3000), total: 42 },
      { id: 'i'.repeat(5000), a: 1, b: 's'.repeat(3000), c: true },
      { n: 1.5, s: 'ظ†طµ ط¹ط±ط¨ظٹ ط·ظˆظٹظ„ '.repeat(50), flag: false },
    ];
    for (const c of corpus) {
      expect(core.truncateScalarsForPersist(c)).toEqual(rendererTruncate(c));
    }
  });
});

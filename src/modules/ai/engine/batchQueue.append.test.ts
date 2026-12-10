import { describe, it, expect } from 'vitest';
import {
  resolveAppendItems,
  resolveBatchItems,
  hashRequestText,
  summarizeBatchPlan,
  summarizeMission,
  type AppendIndexEntry,
} from './batchQueue';

/**
 * Phase-23 append resolution (pure): dedupe against the draft index,
 * dependency translation (global seqs / prior refs / same-call locals),
 * and dropped-duplicate remapping. The shared core re-validates the same
 * edges at write time (batchQueueCore integration covers the SQL side).
 */

const inv = (n: number) => ({ tool: 'sales.create_invoice', args: { amount: n } });

function idx(...entries: Array<[number, string | null, string]>): AppendIndexEntry[] {
  return entries.map(([seq, ref, idempotencyKey]) => ({ seq, ref, idempotencyKey }));
}

describe('resolveAppendItems', () => {
  it('stages at baseSeq with no deps', () => {
    const res = resolveAppendItems([inv(1), inv(2)], []);
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.baseSeq).toBe(0);
    expect(res.items).toHaveLength(2);
    expect(res.items[0].dependsOn).toEqual({ seqs: [], refs: [], locals: [] });
  });

  it('translates a numeric GLOBAL seq dep (after:<seq> below base)', () => {
    const res = resolveAppendItems(
      [{ ...inv(3), after: 4 }],
      idx([3, 'd3', 'k3'], [4, 'd4', 'k4']),
    );
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.items[0].dependsOn.seqs).toEqual([4]);
    expect(res.items[0].afterSeq).toBe(4);
  });

  it('rejects a numeric dep that does not exist in the draft', () => {
    const res = resolveAppendItems([{ ...inv(3), after: 9 }], idx([0, null, 'k0']));
    expect(res.ok).toBe(false);
  });

  it('reads after>=baseSeq as a same-call local position', () => {
    // baseSeq = 2 (two existing items); after:2 === first item of THIS call.
    const res = resolveAppendItems(
      [inv(5), { ...inv(6), after: 2 }],
      idx([0, null, 'a'], [1, null, 'b']),
    );
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.items[1].dependsOn.locals).toEqual([0]);
  });

  it('resolves ref names against PRIOR appends (seqs) and same call (refs)', () => {
    const res = resolveAppendItems(
      [
        { ...inv(1), ref: 'inv1' },
        { tool: 'accounting.create_receipt_voucher', args: { invoiceId: '{{inv1.id}}' } },
        { tool: 'accounting.create_receipt_voucher', args: { invoiceId: '@prior' } },
      ],
      idx([7, 'prior', 'kp']),
    );
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    // same-call ref → refs; prior-append ref → seqs (stable global).
    expect(res.items[1].dependsOn.refs).toEqual(['inv1']);
    expect(res.items[2].dependsOn.seqs).toEqual([7]);
  });

  it('rejects forward and self dependencies', () => {
    const fwd = resolveAppendItems(
      [{ ...inv(1), after: 'later' }, { ...inv(2), ref: 'later' }],
      [],
    );
    expect(fwd.ok).toBe(false);

    const self = resolveAppendItems(
      [{ ...inv(1), ref: 'me', args: { x: '{{me.id}}' } }],
      [],
    );
    expect(self.ok).toBe(false);
  });

  it('rejects an unknown ref in `after` but tolerates unknown refs in args', () => {
    const badAfter = resolveAppendItems([{ ...inv(1), after: 'ghost' }], []);
    expect(badAfter.ok).toBe(false);

    const tolerated = resolveAppendItems(
      [{ tool: 'accounting.create_receipt_voucher', args: { invoiceId: '{{external.id}}' } }],
      [],
    );
    expect(tolerated.ok).toBe(true);
    if (!tolerated.ok) return;
    expect(tolerated.items[0].dependsOn).toEqual({ seqs: [], refs: [], locals: [] });
  });

  it('dedupes against the draft index and remaps deps to the surviving twin', () => {
    // First resolve to learn the key of inv(42).
    const first = resolveAppendItems([inv(42)], []);
    expect(first.ok).toBe(true);
    if (!first.ok) return;
    const key42 = first.items[0].idempotencyKey;

    const res = resolveAppendItems(
      [
        inv(42), // duplicate of the staged item (seq 0)
        { tool: 'accounting.create_receipt_voucher', args: { invoiceId: '@dup' }, after: 1 },
      ],
      idx([0, 'dup', key42]),
    );
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.deduped).toBe(1);
    expect(res.items).toHaveLength(1);
    // Dep on the dropped twin (global seq 0 here) resolves to seq 0.
    expect(res.items[0].dependsOn.seqs).toEqual([0]);
  });

  it('dedupes within the call (second identical dropped, dep remapped local)', () => {
    const res = resolveAppendItems(
      [
        inv(7),
        inv(7), // identical → dropped
        { tool: 'accounting.create_receipt_voucher', args: { x: 1 }, after: 1 },
      ],
      [],
    );
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.deduped).toBe(1);
    expect(res.items).toHaveLength(2);
    // after:1 was the dropped twin; its survivor is local 0.
    expect(res.items[1].dependsOn.locals).toEqual([0]);
  });

  it('rejects duplicate ref names within the call', () => {
    const res = resolveAppendItems(
      [{ ...inv(1), ref: 'same' }, { ...inv(2), ref: 'same' }],
      [],
    );
    expect(res.ok).toBe(false);
  });

  it('rejects an empty append list', () => {
    expect(resolveAppendItems([], []).ok).toBe(false);
  });
});

describe('resolveBatchItems multi-producer edges (Phase-23)', () => {
  it('collects EVERY ref producer into dependsOn, not just the first', () => {
    const res = resolveBatchItems([
      { ...inv(1), ref: 'a' },
      { ...inv(2), ref: 'b' },
      { tool: 'accounting.create_receipt_voucher', args: { x: '{{a.id}}', y: '{{b.id}}' } },
    ]);
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.items[2].dependsOn).toEqual([0, 1]);
    // Legacy single column still carries the first dep.
    expect(res.items[2].afterSeq).toBe(0);
  });
});

describe('hashRequestText', () => {
  it('is stable across whitespace variations of the same request', () => {
    expect(hashRequestText('  أنشئ  ٥   فواتير  ')).toBe(hashRequestText('أنشئ ٥ فواتير'));
  });

  it('differs for genuinely different requests', () => {
    expect(hashRequestText('أنشئ فواتير المبيعات')).not.toBe(hashRequestText('أنشئ سندات الصرف'));
  });
});

describe('summarizeBatchPlan / mission draft awareness', () => {
  it('renders numbered plan lines and flags an expected/staged mismatch', () => {
    const text = summarizeBatchPlan(
      [
        { seq: 0, toolName: 'sales.create_invoice', label: null, ref: 'inv', afterSeq: null, status: 'queued' },
        { seq: 1, toolName: 'accounting.create_receipt_voucher', label: null, ref: null, afterSeq: 0, status: 'queued' },
      ],
      5,
    );
    expect(text).toContain('1. sales.create_invoice');
    expect(text).toContain('2. accounting.create_receipt_voucher');
    expect(text).toContain('← بعد #1');
    expect(text).toContain('عدم تطابق اكتمال');
  });

  it('excludes drafts from mission progress but counts them separately', () => {
    const text = summarizeMission([
      { title: 'أ', status: 'done', doneCount: 3, failedCount: 0, skippedCount: 0, totalCount: 3 },
      { title: 'ب', status: 'draft', doneCount: 0, failedCount: 0, skippedCount: 0, totalCount: 40 },
    ]);
    expect(text).toContain('مسودة');
    expect(text).toContain('3');
    expect(text).not.toContain('43');
  });
});

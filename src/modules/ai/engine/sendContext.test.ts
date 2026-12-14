import { describe, it, expect } from 'vitest';
import { assembleSendContext } from './sendContext';
import { planRequest } from './requestPlanner';
import type { ResolvedEntity } from './entityService';

const resolvedSame: ResolvedEntity[] = [
  {
    request: { text: 'محمد الأحمدي', kind: 'customer' },
    status: 'same',
    id: 'cust-1',
    name: 'محمد الأحمدي',
    score: 0.97,
    candidates: [{ id: 'cust-1', name: 'محمد الأحمدي', score: 0.97 }],
  },
];

describe('assembleSendContext (Phase-8 extraction)', () => {
  it('entity block reaches BOTH model context and UI correction (P0-1 contract)', () => {
    const a = assembleSendContext({
      wantsSearch: true,
      resolved: resolvedSame,
      planned: planRequest('سجل فاتورة مبيعات للعميل محمد الأحمدي 10 وحدات بسعر 500'),
      dialectChangedCount: 0,
    });
    expect(a.entityBlockText).toContain('cust-1');
    expect(a.modelContext).toContain('cust-1');
    expect(a.correctionMsg).toContain('cust-1');
  });

  it('dialect note goes to the UI bubble only, never pollutes model context', () => {
    const a = assembleSendContext({
      wantsSearch: true,
      resolved: resolvedSame,
      planned: planRequest('مرحبا'),
      dialectChangedCount: 2,
    });
    expect(a.correctionMsg).toContain('لهجة');
    expect(a.modelContext).not.toContain('لهجة');
    expect(a.modelContext).toContain('cust-1');
  });

  it('missing-field directive rides model context for ask plans', () => {
    const a = assembleSendContext({
      wantsSearch: true,
      resolved: [],
      planned: planRequest('سجل فاتورة مبيعات للعميل محمد الأحمدي'),
      dialectChangedCount: 0,
    });
    expect(a.missingDirective).toContain('حقول ناقصة');
    expect(a.modelContext).toContain('الكمية');
    expect(a.modelContext).toContain('لا تخمّنها');
  });

  it('silent turn: nothing resolved, nothing planned, no dialect → all null', () => {
    const a = assembleSendContext({
      wantsSearch: false,
      resolved: null,
      planned: planRequest('مرحبا'),
      dialectChangedCount: 0,
    });
    expect(a).toEqual({
      entityBlockText: null,
      slotsHint: null,
      missingDirective: null,
      correctionMsg: null,
      modelContext: null,
    });
  });

  it('planner slots hint reaches model context with extracted lines', () => {
    const a = assembleSendContext({
      wantsSearch: true,
      resolved: [],
      planned: planRequest('سجل فاتورة مبيعات للعميل محمد الأحمدي 10 وحدات كرتون بسعر 500'),
      dialectChangedCount: 0,
    });
    expect(a.slotsHint).toContain('10');
    expect(a.modelContext).toContain('البنود المستخرجة');
  });
});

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

describe('assembleSendContext (model-only English deterministic context)', () => {
  it('entity block reaches model context WITHOUT polluting the UI with raw UUID bubbles', () => {
    const a = assembleSendContext({
      wantsSearch: true,
      resolved: resolvedSame,
      planned: planRequest('سجل فاتورة مبيعات للعميل محمد الأحمدي 10 وحدات بسعر 500'),
      dialectChangedCount: 0,
    });
    expect(a.entityBlockText).toContain('cust-1');
    expect(a.modelContext).toContain('cust-1');
    expect(a.correctionMsg).toBeNull();
  });

  it('dialect normalization never creates a fake assistant bubble or pollutes model context', () => {
    const a = assembleSendContext({
      wantsSearch: true,
      resolved: resolvedSame,
      planned: planRequest('مرحبا'),
      dialectChangedCount: 2,
    });
    expect(a.correctionMsg).toBeNull();
    expect(a.modelContext).not.toContain('لهجة');
    expect(a.modelContext).toContain('cust-1');
  });

  it('missing-field directive rides model context in English with missing-quantity question', () => {
    const a = assembleSendContext({
      wantsSearch: true,
      resolved: [],
      planned: planRequest('سجل فاتورة مبيعات للعميل محمد الأحمدي'),
      dialectChangedCount: 0,
    });
    expect(a.missingDirective).toContain('<missing_inputs>');
    expect(a.modelContext).toContain('What quantity is needed');
    expect(a.modelContext).toContain('Never invent');
  });

  it('silent turn: nothing resolved, nothing planned → all null', () => {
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

  it('planner slots hint reaches model context with extracted line quantities', () => {
    const a = assembleSendContext({
      wantsSearch: true,
      resolved: [],
      planned: planRequest('سجل فاتورة مبيعات للعميل محمد الأحمدي 10 وحدات كرتون بسعر 500'),
      dialectChangedCount: 0,
    });
    expect(a.slotsHint).toContain('10');
    expect(a.modelContext).toContain('Extracted line slots');
  });
});

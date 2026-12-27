import { describe, it, expect, beforeEach } from 'vitest';
import { buildSystemPrompt } from './systemPrompt';
import { useAppStore } from '@/core/store';
import { useAuthStore } from '@/modules/auth/store';
import { PROMPT_CACHE_BOUNDARY } from '../api/providerPolicy.js';
import type { ToolDefinition } from '../types';
import type { User } from '@/modules/auth/types';

function makeTool(name: string): ToolDefinition {
  return {
    name,
    labelAr: 'أداة',
    descriptionAr: `وصف ${name}`,
    permission: 'core.view',
    dangerLevel: 'read',
    parameters: { type: 'object', properties: {} },
    execute: async () => ({}),
  };
}

describe('buildSystemPrompt (English canonical reference)', () => {
  beforeEach(() => {
    useAuthStore.getState().logout();
  });

  it('includes company name and default currency from app store', () => {
    useAppStore.setState({
      activeCompany: { id: 'c1', name: 'شركة الاختبار', currency: 'USD' },
    });
    const prompt = buildSystemPrompt({ tools: [] });
    expect(prompt).toContain('شركة الاختبار');
    expect(prompt).toContain('USD');
  });

  it('includes user name and role', () => {
    const user: User = {
      id: '1', username: 'ahmed', email: 'a@b.com', role: 'accountant', isActive: true, fullName: 'أحمد محمد',
    };
    useAuthStore.getState().login(user);
    const prompt = buildSystemPrompt({ tools: [] });
    expect(prompt).toContain('أحمد محمد');
    expect(prompt).toContain('accountant');
  });

  it('summarizes domains without dumping raw Arabic tool descriptions into the prompt', () => {
    const tools = [makeTool('sales.get_invoices'), makeTool('inventory.get_products')];
    const prompt = buildSystemPrompt({ tools });
    expect(prompt).toContain('available_domains');
    expect(prompt).toContain('sales (1)');
    expect(prompt).not.toContain('وصف sales.get_invoices');
  });

  it('includes today date in LOCAL ISO format (never the UTC day)', () => {
    const prompt = buildSystemPrompt({ tools: [] });
    const now = new Date();
    const local = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`;
    expect(prompt).toContain(local);
  });

  it('uses an English canonical prompt body (no Arabic "قواعد صارمة" rule wall)', () => {
    const prompt = buildSystemPrompt({ tools: [] });
    expect(prompt).toContain('## Non-Negotiable Grounding & Security Rules');
    expect(prompt).not.toContain('قواعد صارمة');
    expect(prompt).toContain('Canonical ERP Terminology');
  });

  it('documents partial-name resolution and allows one refined lookup on missing (no false ban)', () => {
    const prompt = buildSystemPrompt({ tools: [] });
    expect(prompt).toContain('Partial-name & entity protocol');
    expect(prompt).toContain('NOT proof the entity is missing');
    expect(prompt).toContain('ai.resolve_entities');
    expect(prompt).toContain('Never auto-create a master entity');
  });

  it('encourages calling write tools immediately instead of prose confirmation loops', () => {
    const prompt = buildSystemPrompt({ tools: [] });
    expect(prompt).toContain('mints a human confirmation card automatically');
    expect(prompt).toContain('Shall I confirm?');
  });

  it('routes multi-write requests (>2 writes) to ONE-approval batches with draft staging for large lists', () => {
    const prompt = buildSystemPrompt({ tools: [] });
    expect(prompt).toContain('more than 2 write operations');
    expect(prompt).toContain('ai.enqueue_batch');
    expect(prompt).toContain('ai.plan_batch');
    expect(prompt).toContain('ai.append_batch');
    expect(prompt).toContain('ai.commit_batch');
  });

  it('handles missing company gracefully and forbids imitating tool results', () => {
    useAppStore.setState({ activeCompany: null });
    const prompt = buildSystemPrompt({ tools: [] });
    expect(prompt).toContain('Not set');
    expect(prompt).toContain('YER');
    expect(prompt).toContain('[TOOL_RESULT: …]');
  });

  it('renders actual VAT rate, off flag and missing-rate no-15% warning', () => {
    useAppStore.setState({ activeCompany: { id: 'c1', name: 'شركة', currency: 'YER' } });
    const ratePrompt = buildSystemPrompt({ tools: [], liveContext: { vatRate: 5 } });
    expect(ratePrompt).toContain('5%');

    const offPrompt = buildSystemPrompt({ tools: [], liveContext: { vatRate: 0, vatOnInvoices: false } });
    expect(offPrompt).toContain('invoice.showVat=false');
    expect(offPrompt).toContain('بدون ضريبة');

    const missingPrompt = buildSystemPrompt({ tools: [], liveContext: { vatRate: undefined } });
    expect(missingPrompt).toContain('not configured');
    expect(missingPrompt).toContain('do NOT assume 15%');
  });

  it('states fiscal year start and Hijri/Gregorian calendar handling', () => {
    useAppStore.setState({
      activeCompany: { id: 'c1', name: 'شركة', currency: 'YER', fiscalYearStart: '2026-04-01', calendar: 'hijri' },
    });
    const prompt = buildSystemPrompt({ tools: [] });
    expect(prompt).toContain('2026-04-01');
    expect(prompt).toContain('Hijri');
  });

  it('injects task ledger and memory blocks verbatim inside tagged wrappers in dynamic tail', () => {
    const prompt = buildSystemPrompt({
      tools: [],
      ledgerBlock: '🗂️ سجل المهمة الدائم لهذه الجلسة — الشجاع رصيده 204000',
      memoryBlock: 'حقائق مثبتة: المالك أحمد',
    });
    expect(prompt).toContain('<task_ledger>');
    expect(prompt).toContain('سجل المهمة الدائم لهذه الجلسة — الشجاع رصيده 204000');
    expect(prompt).toContain('<pinned_memory>');
    expect(prompt).toContain('المالك أحمد');
    const clean = buildSystemPrompt({ tools: [] });
    expect(clean).not.toContain('<task_ledger>');
    expect(clean).not.toContain('<pinned_memory>');
  });

  it('teaches remember/recall/forget memory tools', () => {
    const prompt = buildSystemPrompt({ tools: [] });
    expect(prompt).toContain('ai.remember_fact');
    expect(prompt).toContain('ai.recall_facts');
    expect(prompt).toContain('ai.forget_fact');
  });

  it('carries language contract in dynamic tail matching target language and UI language without mixing', () => {
    for (const [lang, label] of [['fr', 'French'], ['es', 'Spanish'], ['en', 'English'], ['ar', 'Arabic']] as const) {
      const p = buildSystemPrompt({ tools: [], responseLanguage: lang, uiLanguage: 'ar' });
      expect(p).toContain(`Target reply language: ${label} (${lang})`);
      expect(p).toContain('UI interface language: Arabic (ar)');
      expect(p).toContain('Never default to English or Arabic');
    }
  });

  it('puts stable core before dynamic tail behind exactly one cache boundary (>5K chars core)', () => {
    useAppStore.setState({ activeCompany: { id: 'c1', name: 'شركة الترتيب', currency: 'YER' } });
    const prompt = buildSystemPrompt({
      tools: [],
      ledgerBlock: 'سجل-مهمة-اختبار',
      memoryBlock: 'ذاكرة-مثبتة-اختبار',
    });
    const rulesAt = prompt.indexOf('Non-Negotiable Grounding');
    const boundaryAt = prompt.indexOf(PROMPT_CACHE_BOUNDARY.trim());
    const companyAt = prompt.indexOf('شركة الترتيب');
    const ledgerAt = prompt.indexOf('سجل-مهمة-اختبار');
    const memoryAt = prompt.indexOf('ذاكرة-مثبتة-اختبار');
    expect(rulesAt).toBeGreaterThan(-1);
    expect(boundaryAt).toBeGreaterThan(rulesAt);
    expect(boundaryAt).toBeGreaterThan(5_000);
    expect(companyAt).toBeGreaterThan(boundaryAt);
    expect(ledgerAt).toBeGreaterThan(boundaryAt);
    expect(memoryAt).toBeGreaterThan(boundaryAt);
    expect(prompt.split(PROMPT_CACHE_BOUNDARY.trim())).toHaveLength(2);
  });
});

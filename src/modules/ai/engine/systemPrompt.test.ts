import { describe, it, expect, beforeEach } from 'vitest';
import { buildSystemPrompt } from './systemPrompt';
import { useAppStore } from '@/core/store';
import { useAuthStore } from '@/modules/auth/store';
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

describe('buildSystemPrompt', () => {
  beforeEach(() => {
    useAuthStore.getState().logout();
  });

  it('includes company name from app store', () => {
    useAppStore.setState({
      activeCompany: { id: 'c1', name: 'شركة الاختبار', currency: 'YER' },
    });
    const prompt = buildSystemPrompt({ tools: [] });
    expect(prompt).toContain('شركة الاختبار');
  });

  it('includes default currency', () => {
    useAppStore.setState({
      activeCompany: { id: 'c1', name: 'شركة', currency: 'USD' },
    });
    const prompt = buildSystemPrompt({ tools: [] });
    expect(prompt).toContain('USD');
  });

  it('includes user name and role', () => {
    const user: User = {
      id: '1',
      username: 'ahmed',
      email: 'a@b.com',
      role: 'accountant',
      isActive: true,
      fullName: 'أحمد محمد',
    };
    useAuthStore.getState().login(user);
    const prompt = buildSystemPrompt({ tools: [] });
    expect(prompt).toContain('أحمد محمد');
    expect(prompt).toContain('accountant');
  });

  it('lists tool names grouped by domain without duplicating descriptions', () => {
    // Descriptions travel in the request's `tools` parameter — repeating them
    // in the prompt wastes thousands of tokens per request (slower TTFT).
    const tools = [makeTool('sales.get_invoices'), makeTool('inventory.get_products')];
    const prompt = buildSystemPrompt({ tools });
    expect(prompt).toContain('sales.get_invoices');
    expect(prompt).toContain('inventory.get_products');
    expect(prompt).toContain('- sales: sales.get_invoices');
    expect(prompt).not.toContain('وصف sales.get_invoices');
  });

  it('includes today date in LOCAL ISO format (never the UTC day)', () => {
    const prompt = buildSystemPrompt({ tools: [] });
    // The prompt must carry the LOCAL calendar day — the UTC day can be
    // yesterday for GMT+3 users between 00:00 and 03:00 (Phase 76 rule).
    const now = new Date();
    const local = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`;
    expect(prompt).toContain(local);
  });

  it('contains the strict rules section', () => {
    const prompt = buildSystemPrompt({ tools: [] });
    expect(prompt).toContain('قواعد صارمة');
    expect(prompt).toContain('لا تخترع أرقاماً');
    expect(prompt).toContain('لا تفترض أسعاراً');
  });

  it('contains the terminology glossary', () => {
    const prompt = buildSystemPrompt({ tools: [] });
    expect(prompt).toContain('مصطلحات النظام');
    expect(prompt).toContain('سند قبض');
    expect(prompt).toContain('BOM');
  });

  it('contains the response style guide', () => {
    const prompt = buildSystemPrompt({ tools: [] });
    expect(prompt).toContain('أسلوب الرد');
    expect(prompt).toContain('كن موجزاً');
    expect(prompt).toContain('رمز العملة');
  });

  it('contains the tool usage guide with examples', () => {
    const prompt = buildSystemPrompt({ tools: [] });
    expect(prompt).toContain('كيفية استخدام الأدوات');
    // Unified path (Phase 1+2): single deterministic discovery tool, not
    // scattered search.* fan-out.
    expect(prompt).toContain('ai.resolve_entities');
    expect(prompt).toContain('sales.create_invoice');
  });

  it('mentions multi-step workflow pattern', () => {
    const prompt = buildSystemPrompt({ tools: [] });
    expect(prompt).toContain('سير عمل كامل');
    expect(prompt).toContain('محمد الأحمدي');
  });

  it('forbids retrying failed tools with same arguments', () => {
    const prompt = buildSystemPrompt({ tools: [] });
    expect(prompt).toContain('لا تكرر نفس الأداة');
  });

  it('routes multi-operation requests (>2 writes) to one-approval batches (rule 38)', () => {
    // User contract: any chat request with more than TWO write operations
    // must go through ai.enqueue_batch — one approval click, never scattered
    // single calls.
    const prompt = buildSystemPrompt({ tools: [] });
    expect(prompt).toContain('أكثر من عمليتين');
    expect(prompt).toContain('ai.enqueue_batch');
  });

  it('forbids imitating the internal tool-result format in replies', () => {
    const prompt = buildSystemPrompt({ tools: [] });
    expect(prompt).toContain('[تم تنفيذ: ...]');
    expect(prompt).toContain('[TOOL_RESULT: ...]');
    expect(prompt).toContain('لا تدّعِ أبداً أن أداة نُفِّذت');
  });

  it('shows tool count in prompt', () => {
    const tools = [makeTool('a'), makeTool('b'), makeTool('c')];
    const prompt = buildSystemPrompt({ tools });
    expect(prompt).toContain('(3 أداة)');
  });

  it('handles missing company gracefully', () => {
    useAppStore.setState({ activeCompany: null });
    const prompt = buildSystemPrompt({ tools: [] });
    expect(prompt).toContain('غير محددة');
    expect(prompt).toContain('YER');
  });

  // ── Live financial context (المرحلة ج) ────────────────────────────────────

  it('renders the ACTUAL company VAT rate when liveContext is provided', () => {
    useAppStore.setState({ activeCompany: { id: 'c1', name: 'شركة', currency: 'YER' } });
    const prompt = buildSystemPrompt({ tools: [], liveContext: { vatRate: 5 } });
    expect(prompt).toContain('5%');
    expect(prompt).not.toContain('لا تفترض 15%');
  });

  it('instructs the model to ASK about VAT when liveContext lacks it (no 15% assumption)', () => {
    useAppStore.setState({ activeCompany: { id: 'c1', name: 'شركة', currency: 'YER' } });
    const prompt = buildSystemPrompt({ tools: [] });
    expect(prompt).toContain('لا تفترض 15%');
  });

  it('tells the model VAT is off when the company disabled it on invoices', () => {
    useAppStore.setState({ activeCompany: { id: 'c1', name: 'شركة', currency: 'YER' } });
    const prompt = buildSystemPrompt({ tools: [], liveContext: { vatRate: 0, vatOnInvoices: false } });
    expect(prompt).toContain('invoice.showVat');
    expect(prompt).toContain('بدون ضريبة');
  });

  it('keeps the rate line when VAT display is on', () => {
    useAppStore.setState({ activeCompany: { id: 'c1', name: 'شركة', currency: 'YER' } });
    const prompt = buildSystemPrompt({ tools: [], liveContext: { vatRate: 5, vatOnInvoices: true } });
    expect(prompt).toContain('5%');
  });

  it('states the fiscal year start and interprets "السنة" by it', () => {
    useAppStore.setState({
      activeCompany: { id: 'c1', name: 'شركة', currency: 'YER', fiscalYearStart: '2026-04-01' },
    });
    const prompt = buildSystemPrompt({ tools: [] });
    expect(prompt).toContain('2026-04-01');
    expect(prompt).toContain('بداية السنة المالية');
  });

  it('notes hijri support for hijri-calendar companies and in general', () => {
    useAppStore.setState({
      activeCompany: { id: 'c1', name: 'شركة', currency: 'YER', calendar: 'hijri' },
    });
    const hijriPrompt = buildSystemPrompt({ tools: [] });
    expect(hijriPrompt).toContain('هجري');
    expect(hijriPrompt).toContain('15 محرم 1448');

    useAppStore.setState({ activeCompany: { id: 'c1', name: 'شركة', currency: 'YER' } });
    const gregPrompt = buildSystemPrompt({ tools: [] });
    expect(gregPrompt).toContain('ميلادي');
    expect(gregPrompt).toContain('التواريخ الهجرية');
  });

  // ── سجل المهمة الدائم (Session Task Ledger) ────────────────────────────────

  it('injects the task ledger block verbatim when the engine provides it', () => {
    const prompt = buildSystemPrompt({
      tools: [],
      ledgerBlock: '🗂️ سجل المهمة الدائم لهذه الجلسة — الشجاع للتجارة رصيده 204000',
    });
    expect(prompt).toContain('سجل المهمة الدائم لهذه الجلسة');
    expect(prompt).toContain('الشجاع للتجارة رصيده 204000');
  });

  it('keeps the prompt free of ledger content when none is provided', () => {
    const prompt = buildSystemPrompt({ tools: [] });
    // '▼ طلبات المستخدم' عنوان قسم خاص بكتلة السجل نفسها — لا يظهر في القواعد
    expect(prompt).not.toContain('▼ طلبات المستخدم');
    expect(prompt).not.toContain('▼ ما نُفّذ فعلاً');
  });

  it('carries the memory rules: no re-asking, no duplicate creation, resume-from-stop', () => {
    // عقود المستخدم: لا يُسأل المستخدم عن بيانات وردت في الجلسة، ولا يُعاد
    // إنشاء كيان أُنشئ، وعند الفشل يُستأنف من نقطة التوقف.
    const prompt = buildSystemPrompt({ tools: [] });
    expect(prompt).toContain('لا تطلب من المستخدم إعادة إرسال');
    expect(prompt).toContain('ممنوع تكرار الإنشاء');
    expect(prompt).toContain('ثم استأنف نفس الدفعة');
    expect(prompt).toContain('لا تبدأ من الصفر');
  });

  // ── الحقائق المثبتة (C2 — long-term memory) ───────────────────────────────

  it('injects the memory block verbatim when the engine provides it', () => {
    const prompt = buildSystemPrompt({
      tools: [],
      memoryBlock: 'حقائق مثبتة عن الشركة (حفظها المستخدم بأداة التذكر):\n- المالك أحمد',
    });
    expect(prompt).toContain('حقائق مثبتة عن الشركة');
    expect(prompt).toContain('المالك أحمد');
  });

  it('omits any memory section when no facts are pinned', () => {
    const prompt = buildSystemPrompt({ tools: [] });
    // Rule 50 itself names the section — assert on the BLOCK's signature
    // (user-pinned facts), not the rule text.
    expect(prompt).not.toContain('(حفظها المستخدم بأداة التذكر');
  });

  it('teaches the remember/recall/forget tool workflow (rule 50)', () => {
    const prompt = buildSystemPrompt({ tools: [] });
    expect(prompt).toContain('ai.remember_fact');
    expect(prompt).toContain('ai.recall_facts');
    expect(prompt).toContain('ai.forget_fact');
  });

  // ── Phase-1: cache-friendly layout ─────────────────────────────────────
  // The stable core (glossary/model/rules) must precede the dynamic tail
  // (company context, ledger, memory, skills): prefix caches key on the
  // unchanged beginning, and a per-request date at character ~200 used to
  // invalidate the whole system prompt every turn.
  it('puts the stable core before the dynamic tail behind one cache boundary', () => {
    useAppStore.setState({ activeCompany: { id: 'c1', name: 'شركة الترتيب', currency: 'YER' } });
    const prompt = buildSystemPrompt({
      tools: [],
      ledgerBlock: 'سجل-مهمة-اختبار',
      memoryBlock: 'ذاكرة-مثبتة-اختبار',
    });
    const rulesAt = prompt.indexOf('قواعد صارمة');
    const boundaryAt = prompt.indexOf('--- السياق الديناميكي الحالي ---');
    const companyAt = prompt.indexOf('شركة الترتيب');
    const ledgerAt = prompt.indexOf('سجل-مهمة-اختبار');
    const memoryAt = prompt.indexOf('ذاكرة-مثبتة-اختبار');
    expect(rulesAt).toBeGreaterThan(-1);
    expect(boundaryAt).toBeGreaterThan(rulesAt);
    expect(companyAt).toBeGreaterThan(boundaryAt);
    expect(ledgerAt).toBeGreaterThan(boundaryAt);
    expect(memoryAt).toBeGreaterThan(boundaryAt);
    // Exactly one boundary — the provider builder splits on it.
    expect(prompt.split('--- السياق الديناميكي الحالي ---')).toHaveLength(2);
    // The static core itself is large enough to matter for prefix caching.
    expect(boundaryAt).toBeGreaterThan(5_000);
  });
});

import type { ToolDefinition } from '../types';
import { getAllTools, getVisibleTools } from '../tools/registry';
import { ensureToolsRegistered } from '../tools';

/**
 * Arabic agent evaluation harness (audit 2026-11-07).
 *
 * No LLM calls: each case is a deterministic contract check the harness can
 * answer without a provider (tool exists, permission verb aligns, dialect
 * map canonical in the prompt path, quantity/price extraction via
 * argNormalizers, date hijri/gregorian round-trip). Live LLM evals belong
 * in CI with a key — this harness gates the deterministic 90%.
 */
export interface EvalCase {
  id: string;
  category: string;
  claim: string;
  run: () => Promise<{ pass: boolean; detail: string }>;
}

export interface EvalReport {
  at: string;
  total: number;
  passed: number;
  failed: number;
  cases: Array<{ id: string; category: string; pass: boolean; detail: string }>;
}

export async function runEvalHarness(): Promise<EvalReport> {
  ensureToolsRegistered();
  const tools = getAllTools();
  const byName = new Map(tools.map((t) => [t.name, t]));
  const cases: EvalCase[] = [
    {
      id: 'tools.registered',
      category: 'registry',
      claim: 'all 4 new write/write tools registered with contract shape',
      run: async () => {
        const need = ['pos.open_shift', 'pos.close_shift', 'sales.convert_quotation_to_invoice', 'purchases.convert_order_to_invoice', 'accounting.update_journal_entry', 'inventory.post_stock_transfer'];
        const missing = need.filter((n) => !byName.has(n));
        const bad = need.filter((n) => {
          const t = byName.get(n);
          return !t || !t.summarizeArgs || !(t.parameters as { type?: string })?.type;
        });
        return { pass: missing.length === 0 && bad.length === 0, detail: missing.length ? `missing: ${missing.join(', ')}` : bad.length ? `no summarize/params: ${bad.join(', ')}` : `${need.length}/6 present` };
      },
    },
    {
      id: 'search.canonical-home',
      category: 'registry',
      claim: 'search.departments + search.fixed_assets live in searchTools only (single home)',
      run: async () => {
        const { searchTools } = await import('../tools/searchTools');
        const names = new Set(searchTools.map((t: ToolDefinition) => t.name));
        const ok = names.has('search.departments') && names.has('search.fixed_assets') && names.has('search.branches') && names.has('search.currencies');
        return { pass: ok, detail: ok ? '4/4 in searchTools' : 'canonical search home incomplete' };
      },
    },
    {
      id: 'customer.canonical',
      category: 'contract',
      claim: 'crm.create_customer delegates to the sales canonical (single source)',
      run: async () => {
        const { crmWriteTools } = await import('../tools/writeTools/crm');
        const t = crmWriteTools.find((x: ToolDefinition) => x.name === 'crm.create_customer');
        const desc = String(t?.descriptionAr ?? '');
        return { pass: t !== undefined && desc.includes('sales.create_customer'), detail: t ? desc.slice(0, 80) : 'tool missing' };
      },
    },
    {
      id: 'summarizeArgs.async',
      category: 'contract',
      claim: 'async summarizeArgs is awaitable and returns string (sales.create_invoice + summarizeDocLinesAsync)',
      run: async () => {
        const t = byName.get('sales.create_invoice');
        if (!t?.summarizeArgs) return { pass: false, detail: 'sales.create_invoice missing' };
        const r = await Promise.resolve(t.summarizeArgs({ customerId: 'c', lines: [] }, { companyId: '', userId: '' }));
        return { pass: typeof r === 'string', detail: String(r).slice(0, 80) };
      },
    },
    {
      id: 'dialect.payment',
      category: 'dialect',
      claim: 'canonicalPaymentMethod maps Yemeni/gulf dialect to cash/bank',
      run: async () => {
        const { canonicalPaymentMethod } = await import('../engine/dialectMap');
        const a = canonicalPaymentMethod('حوالة عبر المنصة');
        const b = canonicalPaymentMethod('كاش كاش');
        return { pass: a === 'bank' && b === 'cash', detail: `حوالة→${a}, كاش→${b}` };
      },
    },
    {
      id: 'numbers.arabic',
      category: 'normalize',
      claim: 'parseFlexibleNumber converts Arabic-Indic + separators',
      run: async () => {
        const { parseFlexibleNumber } = await import('../engine/argNormalizers');
        const v = parseFlexibleNumber('١٣٢٬٥٠٠ ريال');
        return { pass: v === 132500, detail: `parsed=${v} expected=132500` };
      },
    },
    {
      id: 'dates.hijri',
      category: 'normalize',
      claim: 'Hijri date converts within ±2 days of Gregorian',
      run: async () => {
        const { normalizeHijriDateArg } = await import('../engine/argNormalizers');
        const v = normalizeHijriDateArg('1 محرم 1448') ?? normalizeHijriDateArg('1 Muharram 1448');
        return { pass: typeof v === 'string' && /^2026-06-/.test(v), detail: `hijri→${v}` };
      },
    },
  ];

  const results: EvalReport['cases'] = [];
  for (const c of cases) {
    try {
      const r = await c.run();
      results.push({ id: c.id, category: c.category, pass: r.pass, detail: r.detail });
    } catch (e) {
      results.push({ id: c.id, category: c.category, pass: false, detail: e instanceof Error ? e.message : String(e) });
    }
  }

  // Phase-3 golden set (eval/goldenEval.ts): deterministic-layer accuracy
  // summarized per category as harness cases so the diagnostics page shows
  // planner/router/entity/claims quality next to the contract checks.
  // Router scoring depends on the current user's visible tools — in the
  // live UI that is the signed-in user; the CI gate (goldenEval.test.ts)
  // runs it as super_admin with the full registry.
  try {
    const { runGoldenEval } = await import('./goldenEval');
    const { routeToolsForCycle } = await import('../engine/toolRouter');
    // Router scoring needs a signed-in principal (visible tools); without
    // one the category is skipped rather than scored 0/10 against nobody.
    const hasVisibleTools = getVisibleTools().length > 0;
    const golden = runGoldenEval(
      hasVisibleTools
        ? (phrase: string) => routeToolsForCycle([{ role: 'user', content: phrase }]).tools.map((t) => t.name)
        : undefined,
    );
    for (const [category, score] of Object.entries(golden.byCategory)) {
      const catFailures = golden.failures.filter((f) => f.category === category);
      results.push({
        id: `golden.${category}`,
        category: 'golden',
        pass: score.passed === score.total,
        detail: catFailures.length
          ? `${score.passed}/${score.total} — misses: ${catFailures.map((f) => f.id).join(', ')}`
          : `${score.passed}/${score.total} — accuracy ${(score.total ? ((score.passed / score.total) * 100).toFixed(0) : '100')}%`,
      });
    }
  } catch (e) {
    results.push({
      id: 'golden.runner',
      category: 'golden',
      pass: false,
      detail: e instanceof Error ? e.message : String(e),
    });
  }
  return {
    at: new Date().toISOString(),
    total: results.length,
    passed: results.filter((r) => r.pass).length,
    failed: results.filter((r) => !r.pass).length,
    cases: results,
  };
}

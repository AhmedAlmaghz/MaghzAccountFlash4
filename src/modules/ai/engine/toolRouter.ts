import type { LlmMessage } from '../types';
import { getVisibleTools } from '../tools/registry';
import { normalizeArabic } from '@/core/utils/normalizeArabic';

/**
 * Tool router — selects a bounded subset of tools to advertise to the LLM
 * per cycle. Without routing, every visible tool (~200+) reaches the wire,
 * which providers (and our own main-process guard, cap 128) reject outright.
 *
 * Selection is intent-based:
 *   1. An ALWAYS-ON core (navigation, meta, batch, unified search) travels
 *      every cycle so the assistant is never blind in a basic conversation.
 *   2. Intent keywords in the last user messages route the matching DOMAIN
 *      group (sales / purchases / inventory / hr / crm / manufacturing /
 *      settings / accounting) into the advertised set.
 *   3. Workflow continuity (C1): domains of tools the model ALREADY called
 *      in recent turns stay routed — a keyword-less follow-up ("تابع")
 *      mid-chain (create → post → voucher) keeps the whole workflow.
 *   4. Adaptive expansion: when the model calls a registered tool that was
 *      not advertised, that tool (and its domain siblings) join the set for
 *      the rest of the cycle — a mistaken route degrades to one wasted turn,
 *      never a hard failure.
 *
 * RBAC is never bypassed: the router only ever narrows `getVisibleTools()`.
 */

/** Hard cap on advertised tools — safely under the main-process limit (128). */
export const MAX_ADVERTISED_TOOLS = 48;

/** How many trailing user messages are scanned for intent keywords. */
const INTENT_LOOKBACK = 3;

const ALWAYS_ON_TOOLS: readonly string[] = [
  // navigation + meta
  'app.list_pages',
  'app.navigate',
  // Tool discovery: the model can always search the (permission-filtered)
  // registry it cannot see in full — discovered names ride adaptive
  // expansion into the next cycle (chatEngine.runToolCalls).
  'app.find_tools',
  'core.get_company_info',
  'ai.batch_status',
  'ai.classify_document',
  'ai.enqueue_batch',
  'ai.preview_batch',
  // Long-list draft protocol (rule 46): these three MUST be advertised every
  // cycle. They were registered + allowlisted but missing from ALWAYS_ON, so
  // the model never saw their schemas: long lists fell back to one oversized
  // enqueue (truncated args) or multiple split batches/leftover drafts.
  'ai.plan_batch',
  'ai.append_batch',
  'ai.commit_batch',
  'ai.resume_batch',
  'ai.clear_queue',
  // Pinned facts: referenced by prompt rules 50 and previously never
  // advertised — the model had to call a tool whose schema it never saw.
  'ai.remember_fact',
  'ai.recall_facts',
  'ai.forget_fact',
  // Utility lookups the write rules depend on (rules 26/28/31/36/37). These
  // are NOT entity discovery (that stays ai.resolve_entities); they resolve
  // the reference data a write needs (cash box, unit, expense account).
  'search.cash_boxes',
  'search.product_units',
  'search.units',
  'search.accounts',
  // Unified search is the ONLY always-on search path (session 2026-09-24:
  // advertising search.* next to jev.search_all split the model across two
  // search paths — one LLM turn + one 200-row fetch PER family, up to the
  // iteration cap. Individual search.* tools ride their domain groups below
  // and stay reachable for single-entity verification + adaptive expansion).
  // Phase 1 unification: ai.resolve_entities is the single deterministic
  // entry point (local fuzzy first, JEV fallback). search.* stay registered
  // but are NOT advertised by intent — reachable via adaptive expansion only.
  'jev.search_all',
  'ai.resolve_entities',
  // Phase-0: `analytics.query` (+ its saved-query sibling) rides here even
  // though analytics has a domain group below. When one phrase routes three
  // other families the tier-2 round-robin still squeezed the four cheap
  // analytics tools out of the 48 — but adding all four to ALWAYS_ON starved
  // the cap and pushed inventory.* out instead. Two names is the balance.
  // NOTE: tax.* got its own fix (vocabulary in its domain group below) and
  // is deliberately NOT here.
  'analytics.query',
  'analytics.run_saved_query',
  // Complex-report pair (2026-12-26): period comparison + multi-section
  // bundles must be advertised on EVERY cycle — a report turn whose
  // keywords route three other families used to squeeze the cheap
  // analytics tools out of the 48 cap and degrade to sequential calls.
  'analytics.compare',
  'analytics.multi_query',
  'analytics.describe_view',
];

interface DomainGroup {
  /** Domain of tools routed in when this group's keywords match. */
  prefixes: readonly string[];
  /** Arabic keywords that signal the user's intent involves this domain. */
  keywords: readonly string[];
  /**
   * Mega-groups (the reports bundle: 9 domains) route on keywords ONLY —
   * workflow continuity must not drag all nine domains in just because the
   * model called one sales tool mid-chain.
   */
  keywordOnly?: boolean;
}

/**
 * Intent keyword map (Arabic-first). Order matters only for ALWAYS_ON
 * dedup; groups are unioned, first-match-wins is NOT applied — a message
 * mentioning "فاتورة مشتريات" routes BOTH sales and purchases groups.
 */
const DOMAIN_GROUPS: readonly DomainGroup[] = [
  {
    // P3 fix: the read.* names here were ghosts from a pre-Phase-94 layout
    // (read.ar_aging, read.customer_statement… do not exist — the only
    // read.* tools are the six in readTools.ts). Ghost prefixes are harmless
    // (visibleByName filters) but lie to the reader; domain prefixes alone
    // already route the whole family (see the reports group below).
    // P1 (JEV): jev.rank_customers_churn rides the sales intent.
    // Search unification (2026-09-24, superseded Phase 1): search.* NO
    // LONGER ride domains — ai.resolve_entities (always-on) is the single
    // discovery path; search.* stay reachable via adaptive expansion only.
    // Phase 1 unification: search.* REMOVED from intent advertisement.
    // The model must use ai.resolve_entities (always-on) for discovery;
    // search.* remain registered + reachable via adaptive expansion
    // (a called-but-unadvertised tool joins the next cycle) for rare
    // single-entity verification. This ends the multi-fan-out loop.
    prefixes: [
      'sales.', 'jev.rank_customers_churn',
    ],
    keywords: [
      'بيع', 'مبيعات', 'فاتورة بيع', 'فواتير بيع', 'عميل', 'عملاء', 'عرض سعر', 'عروض أسعار',
      'مردود', 'مرتجع', 'تسعيرة', 'مردودات', 'أجل', 'مدين', 'ذمم', 'أرصدة العملاء',
      'تحصيل', 'العميل',
      // Bare "فاتورة/فواتير" routes BOTH sides (undirected invoices are
      // decided from the resolved party type — rule 55 — so both create
      // tools must be advertised).
      'فاتورة', 'فواتير',
    ],
  },
  {
    prefixes: ['purchases.'],
    keywords: [
      'شراء', 'مشتريات', 'فاتورة شراء', 'فواتير شراء', 'مورد', 'موردين', 'أمر شراء',
      'أوامر شراء', 'مردود مشتريات', 'مديونية', 'أرصدة الموردين', 'دائن', 'سداد',
      'فاتورة', 'فواتير',
    ],
  },
  {
    // P1 (JEV): jev.score_stock rides the inventory intent.
    // Phase 1: search.* removed from advertisement (see sales group note).
    prefixes: [
      'inventory.', 'jev.score_stock',
    ],
    keywords: [
      'مخزن', 'مخازن', 'مخزون', 'منتج', 'منتجات', 'صنف', 'أصناف', 'مستودع', 'مستودعات',
      'جرد', 'تحويل مخزني', 'تسويات', 'كرتون', 'درزن', 'كميات', 'تالفة', 'راكد',
      // Movement/ledger reads (live 2026-12-15): "كشف حركة التمر باللوز في
      // المبيعات" routed sales only — inventory.product_ledger stayed
      // invisible and the model looped on product search instead.
      'حركة', 'حركات', 'كشف حركة', 'دفتر صنف', 'رصيد صنف',
    ],
  },
  {
    prefixes: [
      'hr.', 'read.attendance_summary', 'read.employee_payroll_history', 'read.end_of_service',
    ],
    keywords: [
      'موظف', 'موظفين', 'موظفون', 'راتب', 'رواتب', 'مسير', 'حضور', 'غياب', 'انصراف',
      'إجازة', 'إجازات', 'دوام', 'علاوة', 'استقطاع', 'نهاية خدمة', 'قسم', 'أقسام',
      'مستحقات', 'بدل', 'خصم',
    ],
  },
  {
    // P1 (JEV): jev.score_lead rides the CRM intent.
    // Phase 1: search.* removed from advertisement (see sales group note).
    prefixes: [
      'crm.', 'manufacturing.check_bom_availability', 'jev.score_lead',
    ],
    keywords: [
      'عميل محتمل', 'عملاء محتملين', 'فرصة', 'فرص', 'مرشح', 'مرشحين', 'قيادة', 'عملاء جدد',
      'متابعة', 'مهمة', 'مهام', 'نشاط', 'أنشطة', 'مكالمة', 'مسار البيع', 'قمع',
      'تحويل عميل', 'تصفية العميل', 'تأهيل',
    ],
  },
  {
    // Phase 1: search.* removed from advertisement (see sales group note).
    prefixes: [
      'manufacturing.',
    ],
    keywords: [
      'تصنيع', 'إنتاج', 'تشغيل', 'أمر تشغيل', 'أوامر تشغيل', 'bom', 'قائمة مواد',
      'تكلفة الإنتاج', 'خطة الإنتاج', 'منتج نهائي', 'تجميع', 'تصنيعي',
    ],
  },
  {
    prefixes: ['pos.'],
    keywords: [
      'نقطة بيع', 'نقطة البيع', 'كاشير', 'الكاشير', 'وردية', 'ورديات', 'شيفت',
      'إيصال', 'إيصالات', 'تقرير z', 'مبيعات نقدية', 'بيع نقدي',
      'pos', 'cashier', 'shift', 'receipt', 'z',
    ],
  },
  {
    // Phase 1: search.* removed from advertisement (see sales group note).
    prefixes: ['settings.'],
    keywords: [
      'إعدادات', 'اعدادات', 'ثيم', 'ثيمات', 'ألوان', 'مظهر', 'واجهة', 'فرع', 'فروع',
      'صندوق', 'صناديق', 'مركز تكلفة', 'وحدة', 'وحدات', 'نوع منتج', 'أنواع منتجات',
      'تسلسل', 'ترقيم', 'قوالب', 'قالب',
    ],
  },
  {
    // Tax & fixed-assets intent. Phase-0: 'ضريبة' was missing here (it lived
    // only in the accounting group), so "ما هي الضريبة هذا الشهر؟" routed
    // accounting.* and left tax.* unreachable — the golden case `tax-vat`
    // had been failing silently under the ≥90% floor.
    // Phase-0 (second fix): this group does NOT declare 'accounting.' as a
    // prefix any more. It used to (to pull in the close/depreciation/vat
    // tools), but that made `domainTierOf` return THIS group's index for
    // every accounting.* tool too — one shared round-robin bucket. Because
    // taxTools is registered late, all six tax.* tools took the highest
    // positions in that bucket and the 48-cap sliced every one of them off
    // (diagnostics showed 27 accounting + 0 tax). The accounting group
    // below already routes all accounting.* on its own, so the duplicate
    // prefix was pure harm.
    prefixes: ['tax.'],
    keywords: [
      'دولة', 'الدولة', 'السعودية', 'الإمارات', 'مصر', 'اليمن',
      'إقرار', 'الإقرار', 'فترة ضريبية', 'فترات ضريبية', 'فترة', 'فترات',
      'إعادة تقييم', 'فروق صرف', 'مخصص إجازات',
      'أصل', 'أصول', 'الأصول', 'أصل ثابت', 'إهلاك', 'الإهلاك', 'استبعاد',
      'إقفال', 'الإقفال', 'سنة مالية', 'قفل الفترة',
      'ضريبة', 'الضريبة', 'ضريبة القيمة المضافة', 'القيمة المضافة', 'vat',
      'tax', 'country', 'return', 'period', 'revalue',
      'fixed', 'depreciation', 'depreciate', 'year-end', 'fiscal',
    ],
  },
  {
    // P3 fix: the catch-all 'read.' suffix made ANY accounting-ish word pull
    // every read.* tool (fine for "حساب" reports, but document the intent).
    // Ghost names (read.profit_loss, read.balance_sheet) removed — only the
    // six real read.* tools (readTools.ts) may be named explicitly.
    prefixes: [
      'accounting.',
    ],
    keywords: [
      'قيود', 'قيد', 'يومية', 'حساب', 'حسابات', 'شجرة الحسابات', 'ميزان', 'ميزانية',
      'أرباح', 'خسائر', 'تدفق نقدي', 'تدفقات', 'سند', 'سندات', 'قبض', 'صرف',
      'مصروف', 'مصروفات', 'رصيد', 'أرصدة', 'ضريبة', 'ضريبة القيمة المضافة', 'vat',
      'مراكز', 'تحليل مالي', 'كشف حساب', 'صافي',
      // Fixed-asset / year-end intent (audit 2026-12-19): depreciation and
      // fiscal-year close are accounting.* tools, but these keywords lived
      // ONLY in the tax group (prefixes ['tax.']) — "شغّل إهلاك الأصول ثم
      // الإقفال السنوي" routed tax.* and left accounting.run_depreciation /
      // close_fiscal_year invisible. Adding the vocabulary here routes the
      // accounting family too (separate round-robin bucket; the key tools
      // are additionally pinned via FIXED_ASSET_PINNED_TOOLS below).
      'إهلاك', 'الإهلاك', 'إقفال', 'الإقفال', 'سنة مالية', 'أصل ثابت', 'أصول ثابتة',
      'استبعاد', 'إعادة تقييم', 'depreciation', 'depreciate', 'year-end', 'fiscal',
      'revalue',
    ],
  },
  {
    prefixes: ['diagnose.', 'reports.'],
    keywords: [
      'تشخيص', 'خطأ', 'أخطاء', 'مشكلة', 'مشاكل', 'فحص', 'لماذا', 'لم', 'تفشل',
      'داشبورد', 'لوحة', 'مؤشرات', 'kpi', 'أداء',
    ],
  },
  {
    // Phase-0: the analytics.* family (list_views / describe_view / query /
    // run_saved_query, added in v0.52.0) had NO domain group and was not
    // ALWAYS-ON, so it was reachable only by accident through app.find_tools →
    // adaptive expansion. "أعطني تحليل المبيعات حسب المستخدم" routed sales.*
    // only and the four analytics tools stayed invisible for the whole turn.
    // Routed on its own analysis vocabulary (keywordOnly so a mid-chain
    // sales call never drags the explorer in).
    keywordOnly: true,
    prefixes: ['analytics.'],
    keywords: [
      'تحليل حر', 'تحليلات حر', 'استعلام', 'استعلامات', 'مستكشف', 'explorer',
      'منظر', 'مناظر', 'view', 'views', 'analytics', 'saved query', 'محفوظ',
      'views المحفوظة', 'استعلام محفوظ',
    ],
  },
  {
    // Reports family is expensive to advertise (large schemas) — route it
    // whenever the user asks for analysis/summary/comparison vocabulary.
    // keywordOnly: a called sales.* tool mid-workflow must NOT pull all nine
    // domains in (continuity routes the tool's own narrow domain only).
    keywordOnly: true,
    prefixes: ['sales.', 'purchases.', 'inventory.', 'hr.', 'crm.', 'manufacturing.', 'accounting.', 'reports.', 'read.', 'jev.', 'analytics.'],
    keywords: [
      'تقرير', 'تقارير', 'تحليل', 'توليد', 'ملخص', 'أفضل', 'أعلى', 'أقل', 'قارن',
      'مقارنة', 'إحصائيات', 'رتب', 'ترتيب', 'نسب', 'معدل', 'متوسط', 'نمو',
    ],
  },
];

/** Advertised-tool set for the current cycle, RBAC- and registry-respecting. */
export interface RoutedTools {
  /** Tool definitions to advertise this cycle. */
  tools: ReturnType<typeof getVisibleTools>;
  /** Number of tools dropped by the cap (0 = everything fit). */
  dropped: number;
  /** Whether intent routing added any domain group beyond ALWAYS_ON. */
  routedByIntent: boolean;
}

/** Extract intent text from the trailing user messages of a conversation. */
function recentUserText(messages: LlmMessage[], lookback: number): string {
  const texts: string[] = [];
  for (let i = messages.length - 1; i >= 0 && texts.length < lookback; i--) {
    const m = messages[i];
    if (m.role !== 'user') continue;
    const content = m.content;
    if (typeof content === 'string') {
      texts.push(content);
    } else if (Array.isArray(content)) {
      texts.push(content.filter((p): p is { type: 'text'; text: string } => p.type === 'text').map((p) => p.text).join(' '));
    }
  }
  return texts.join(' ');
}

/** Tool names the model called in recent turns (C1 workflow continuity). */
function recentCalledToolNames(messages: LlmMessage[], lookback: number): string[] {
  const out: string[] = [];
  for (let i = messages.length - 1; i >= 0 && out.length < lookback; i--) {
    const m = messages[i];
    if (m.role !== 'assistant') continue;
    const calls = (m as { tool_calls?: Array<{ function?: { name?: string }; name?: string }> }).tool_calls;
    if (!Array.isArray(calls)) continue;
    for (const tc of calls) {
      const name = typeof tc?.function?.name === 'string' && tc.function.name
        ? tc.function.name
        : typeof tc?.name === 'string' ? tc.name : '';
      if (name && !out.includes(name)) out.push(name);
    }
  }
  return out;
}

/**
 * Phase-2 keyword matching on NORMALIZED Arabic (ة/ه، أ/ا folds + lowercase):
 * "فاتوره" now matches keyword "فاتورة". Short keywords (≤2 chars after
 * normalization, e.g. "لم" / "z") match only as WHOLE TOKENS — substring
 * matching made "لم" fire inside علم/حلم/مكالمة and "z" inside Latin names
 * and UUID fragments, dragging whole domains in on noise.
 */
const normalizedKeywordCache = new Map<string, string>();
function keywordMatches(normText: string, tokens: Set<string>, keywordRaw: string): boolean {
  let k = normalizedKeywordCache.get(keywordRaw);
  if (!k) {
    k = normalizeArabic(keywordRaw);
    normalizedKeywordCache.set(keywordRaw, k);
  }
  if (!k) return false;
  if (k.length <= 2) return tokens.has(k);
  return normText.includes(k);
}

/**
 * Movement/ledger intents pin their tools to the head of the advertised set
 * (live 2026-12-15): product_ledger sits late in registry order inside a
 * ~25-tool inventory tier, so the 48-cap slice dropped it cycle after cycle
 * and the model kept re-searching for a tool it could not call.
 *
 * Phase-0: `inventory.movements_detailed` was dropped the same way — it is
 * registered after the 22 inventory WRITE tools, so a movement phrase
 * (inventory group + the 4 pins + ALWAYS_ON = 48 exactly) sliced the tail
 * off and the golden case `inventory-movements` failed. Pin it too: these
 * are tier-1, which the cap fills last.
 */
const MOVEMENT_PINNED_TOOLS: readonly string[] = [
  'inventory.product_ledger', 'inventory.get_products',
  'inventory.movements_detailed',
  'sales.sales_by_product', 'purchases.purchases_by_product',
];
const MOVEMENT_PIN_RE = /حركه|حركات|كشف/;

/**
 * Fixed-asset / year-end tools are registered deep inside the accounting
 * family (writeTools/accounting.ts) and the fixed-asset family is registered
 * late, so the 48-cap slice dropped them whenever tax + accounting + always-on
 * overflowed. Pin the tools the intent explicitly needs to tier 1.
 */
const FIXED_ASSET_PINNED_TOOLS: readonly string[] = [
  'accounting.run_depreciation',
  'accounting.preview_depreciation',
  'accounting.close_fiscal_year',
  'accounting.list_fixed_assets',
  'accounting.fixed_assets_summary',
  'accounting.create_fixed_asset',
  'accounting.dispose_fixed_asset',
];
const FIXED_ASSET_PIN_RE = /اهلاك|اقفال|سنه ماليه|depreciation|depreciate|year-end|fiscal|اصل ثابت|اصول ثابته|استبعاد|اعاده تقييم/;

/** Compute the routed tool set for a cycle. */
export function routeToolsForCycle(messages: LlmMessage[], extraToolNames: ReadonlySet<string> = new Set()): RoutedTools {
  const visible = getVisibleTools();
  const visibleByName = new Map(visible.map((t) => [t.name, t]));

  const selected = new Set<string>();
  // ALWAYS-ON core first — highest priority, always present.
  for (const name of ALWAYS_ON_TOOLS) {
    if (visibleByName.has(name)) selected.add(name);
  }

  // Intent-based domain routing. Matched groups are recorded IN ORDER so
  // relevance ordering below can prioritize them.
  const intentText = recentUserText(messages, INTENT_LOOKBACK);
  let routedByIntent = false;
  const matchedGroups: DomainGroup[] = [];
  if (intentText.trim().length > 0) {
    const intentNorm = normalizeArabic(intentText);
    const intentTokens = new Set(intentNorm.split(/[^\p{L}\p{N}]+/u).filter(Boolean));
    for (const group of DOMAIN_GROUPS) {
      const matches = group.keywords.some((k) => keywordMatches(intentNorm, intentTokens, k));
      if (!matches) continue;
      routedByIntent = true;
      matchedGroups.push(group);
      for (const t of visible) {
        if (group.prefixes.some((p) => t.name.startsWith(p))) selected.add(t.name);
      }
    }
  }

  // C1 — workflow continuity: the model just called these tools (create →
  // post → voucher chains), so their DOMAINS stay routed even when the
  // follow-up carries no keywords at all ("تابع", "استمر", "تمام").
  // Keyword matching alone would drop the whole workflow mid-chain.
  const recentCalled = recentCalledToolNames(messages, 6);
  for (const called of recentCalled) {
    if (visibleByName.has(called)) selected.add(called);
    for (const group of DOMAIN_GROUPS) {
      if (matchedGroups.includes(group)) continue;
      if (group.keywordOnly) continue;
      if (!group.prefixes.some((p) => called.startsWith(p))) continue;
      routedByIntent = true;
      matchedGroups.push(group);
      for (const t of visible) {
        if (group.prefixes.some((p) => t.name.startsWith(p))) selected.add(t.name);
      }
    }
  }

  // Adaptive expansion — tools the model already called this cycle stay in.
  for (const name of extraToolNames) {
    if (visibleByName.has(name)) selected.add(name);
  }

  // Proven-intent set: tools the model called last turn, tools it discovered
  // via app.find_tools (extraToolNames), and movement-pinned tools rank
  // ABOVE broad intent domains in the cap slice below. Before this, adaptive
  // tools sat in the lowest tier and the 48-cap dropped the very tool the
  // model had just asked for — the loop behind the 2026-12-15 transcript.
  const adaptiveSet = new Set<string>([...extraToolNames, ...recentCalled]);
  const normalizedIntent = normalizeArabic(intentText);
  if (MOVEMENT_PIN_RE.test(normalizedIntent)) {
    for (const pin of MOVEMENT_PINNED_TOOLS) {
      if (visibleByName.has(pin)) { selected.add(pin); adaptiveSet.add(pin); }
    }
  }
  if (FIXED_ASSET_PIN_RE.test(normalizedIntent)) {
    for (const pin of FIXED_ASSET_PINNED_TOOLS) {
      if (visibleByName.has(pin)) { selected.add(pin); adaptiveSet.add(pin); }
    }
  }

  // P1 fix: relevance-ordered slicing. The old code sliced by REGISTRY
  // insertion order, so a broad intent ("تقارير" → ~150 tools across 9
  // domains) kept the first 48 registered — all reads/searches/sales — and
  // silently dropped the very hr./crm./manufacturing. tools the intent had
  // routed. Ordering now:
  //   tier 0 — ALWAYS-ON core (navigation, batching, classify…): protected,
  //            the model must never lose these mid-conversation;
  //   tier 1 — proven intent: tools called last turn, tools discovered via
  //            app.find_tools, and keyword-pinned tools (movement ledger).
  //            These outrank broad domains — the model has already asked
  //            for them by name; dropping them to the cap tail was the
  //            retry loop in the 2026-12-15 transcript.
  //   tier 2 — intent-matched domains, ROUND-ROBIN interleaved by domain
  //            (declaration order), so every routed domain stays
  //            REPRESENTED instead of the first domains eating the cap;
  //   tier 3 — anything else selected (continuity leftovers).
  // Within a tier the registry order is preserved (still deterministic for
  // provider caching).
  const inAlwaysOn = (name: string): boolean => (ALWAYS_ON_TOOLS as readonly string[]).includes(name);
  const domainTierOf = (name: string): number => {
    for (let g = 0; g < DOMAIN_GROUPS.length; g++) {
      if (DOMAIN_GROUPS[g].prefixes.some((p) => name.startsWith(p))) return g;
    }
    return -1;
  };
  const matchedDomainSet = new Set(matchedGroups.flatMap((g) => g.prefixes));
  const inMatchedDomain = (name: string): boolean =>
    matchedDomainSet.size > 0 && [...matchedDomainSet].some((p) => name.startsWith(p));
  // Position of each tool among its own domain-tier peers (registry order).
  const posInTier = new Map<string, number>();
  {
    const counters = new Map<string, number>();
    for (const t of visible) {
      if (!selected.has(t.name)) continue;
      const key = inAlwaysOn(t.name) ? 'core' : adaptiveSet.has(t.name) ? 'adaptive1' : inMatchedDomain(t.name) ? `d${domainTierOf(t.name)}` : 'other';
      const n = counters.get(key) ?? 0;
      counters.set(key, n + 1);
      posInTier.set(t.name, n);
    }
  }
  const tierOf = (name: string): number => {
    if (inAlwaysOn(name)) return 0;
    if (adaptiveSet.has(name)) return 1;
    if (inMatchedDomain(name)) return 2;
    return 3;
  };
  const ordered = visible
    .filter((t) => selected.has(t.name))
    .map((t, idx) => ({ t, tier: tierOf(t.name), pos: posInTier.get(t.name) ?? idx, idx }))
    .sort((a, b) => a.tier - b.tier || ((a.tier === 1 || a.tier === 2) ? (a.pos - b.pos || a.idx - b.idx) : (a.idx - b.idx)))
    .map((x) => x.t);
  const capped = ordered.length > MAX_ADVERTISED_TOOLS ? ordered.slice(0, MAX_ADVERTISED_TOOLS) : ordered;
  const dropped = ordered.length - capped.length;

  return {
    tools: capped,
    dropped,
    routedByIntent,
  };
}

/** Whether an intent-routed or always-on tool set should degrade gracefully. */
export function describeRouting(routed: RoutedTools): string | null {
  if (routed.dropped > 0) {
    return `تم الاقتصاص إلى ${MAX_ADVERTISED_TOOLS} أداة (سقطت ${routed.dropped} أداة من التوجيه)`;
  }
  return null;
}

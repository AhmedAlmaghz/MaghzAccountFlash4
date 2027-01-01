import type { ToolDefinition } from '../types';
import { salesApi } from '@/modules/sales/api';
import { purchasesApi } from '@/modules/purchases/api';
import { inventoryApi } from '@/modules/inventory/api';
import { accountingApi } from '@/modules/accounting/api';
import { crmApi } from '@/modules/crm/api';
import { hrApi } from '@/modules/hr/api';
import { fixedAssetsApi } from '@/modules/accounting/assets';
import { manufacturingApi } from '@/modules/manufacturing/api';
import type { Account } from '@/modules/accounting/types';
import * as settingsApi from '@/core/api';
import { findAllFuzzyMatches } from '@/core/utils/normalizeArabic';
import { rankEntityList } from '../engine/entityMatching';
import { toLatinDigits } from '../engine/argNormalizers';

/**
 * Cap for fuzzy-match fetches. Datasets are small enough that fetching all rows
 * + fuzzy-matching in JS is faster and more reliable than ILIKE-with-normalized
 * pattern (which silently fails because PG stores raw characters while our
 * normalized pattern uses alef/yeh/teh variants).
 */
const FUZZY_FETCH_LIMIT = 200;

/**
 * Multilingual partial-name + code search over an in-memory list, powered by
 * the shared `entityMatching` scorer (order-insensitive token coverage,
 * Arabic orthography fold + Latin diacritic fold, generic-word down-weighting).
 * Unlike the old "ANY single token ≥ 0.35" OR rule, a query with two specific
 * tokens no longer ranks a row that matched only the generic word first.
 */
function fuzzySearch<T>(
  query: string,
  items: T[],
  keyFn: (item: T) => string,
  limit = 8,
  threshold = 0.35,
): Array<{ item: T; score: number }> {
  const q = String(query ?? '').trim();
  if (!q) return [];
  return rankEntityList(q, items, (item) => ({ name: keyFn(item) }), limit, threshold)
    .map(({ item, score }) => ({ item, score }));
}

/**
 * Phase-44: append server-side search hits (ILIKE pass over the full
 * table) after the fuzzy newest-200 window matches, deduped by id. The
 * window keeps typo tolerance on recent rows; the server pass finds
 * exact-substring rows beyond it. Caller slices to 8 after merging —
 * exact-number tools additionally rank exact hits first (Phase-43).
 */
function appendServerHits<T extends { id: string }>(
  matched: Array<{ item: T }>,
  serverItems: readonly T[] | undefined,
): Array<{ item: T }> {
  if (!serverItems?.length) return matched;
  const seen = new Set(matched.map((m) => m.item.id));
  const out = [...matched];
  for (const item of serverItems) {
    if (item?.id && !seen.has(item.id)) {
      seen.add(item.id);
      out.push({ item });
    }
  }
  return out;
}

/**
 * Empty-query browse (live 2026-10-02): the model sprayed EMPTY searches
 * across families ("بحث عن منتج: نص البحث مطلوب" ×N) when it had no text
 * to pass. An error there is a dead end that invites another empty retry;
 * listing the head is data the model can act on. Rendered as a 💡 hint via
 * the standard `suggestion` field so both card and model see it.
 */
const SEARCH_DEFAULT_LIMIT = 8;
const SEARCH_MAX_LIMIT = 100;

/**
 * Row cap for search tools. Defaults to 8 (fast interactive lookups) but
 * callers can raise it up to 100 — bulk requests ("post ALL invoices")
 * must be able to see the full result set instead of a silent sample.
 */
function searchLimit(args: Record<string, unknown>): number {
  const raw = Number(args?.limit);
  if (!Number.isFinite(raw) || raw <= 0) return SEARCH_DEFAULT_LIMIT;
  return Math.min(Math.max(Math.floor(raw), 1), SEARCH_MAX_LIMIT);
}

function browseHint(label: string): string {
  return `عرض أول النتائج لأن البحث كان فارغاً — مرّر اسماً أدق في query للتضييق على ${label}`;
}

/**
 * Search tools — resolve human names ("العميل محمد") to entity IDs.
 * The LLM must call these BEFORE any tool that takes an entity ID.
 */

function searchParam(description: string): Record<string, unknown> {
  // Phase-1: query is intentionally NOT required — empty query is designed
  // browse-head behavior (see browseHint above), and the executor's schema
  // gate enforces `required` literally. Description still steers the model
  // to always pass a name.
  return {
    type: 'object',
    properties: { query: { type: 'string', description }, limit: { type: 'number', description: 'أقصى عدد نتائج (افتراضي 8، أقصى 100) — ارفعه عند الحاجة لمعالجة كل النتائج' } },
  };
}

/** Flatten the hierarchical accounts tree for text search. */
function flattenAccounts(accounts: Account[]): Account[] {
  const out: Account[] = [];
  const walk = (list: Account[]) => {
    for (const a of list) {
      out.push(a);
      if (a.children?.length) walk(a.children);
    }
  };
  walk(accounts);
  return out;
}

export const searchTools: ToolDefinition[] = [
  {
    name: 'search.customers',
    labelAr: 'بحث عن عميل',
    descriptionAr: 'يبحث عن عميل بالاسم ويعيد معرفه (id) وبياناته. استخدمه دائماً قبل أي عملية تحتاج معرف عميل.',
    permission: 'sales.view',
    dangerLevel: 'read',
    parameters: searchParam('اسم العميل أو جزء منه'),
    execute: async (args, ctx) => {
      const query = String(args.query || '').trim();
      // Phase-44: parallel server search pass (ILIKE) so deep rows beyond
      // the newest-200 fuzzy window are findable by exact name/phone/code.
      const [res, serverRes] = await Promise.all([
        salesApi.getCustomersPaginated(ctx.companyId, 1, FUZZY_FETCH_LIMIT),
        query
          ? salesApi.getCustomersPaginated(ctx.companyId, 1, FUZZY_FETCH_LIMIT, { search: query })
          : Promise.resolve({ success: true as const, data: null }),
      ]);
      if (!res.success || !res.data) return { error: res.error || 'فشل البحث' };
      if (!query) {
        const head = res.data.items.slice(0, searchLimit(args));
        return {
          matches: head.map((c) => ({ id: c.id, name: c.name, phone: c.phone, balance: c.balance })),
          totalMatches: head.length,
          suggestion: browseHint('العملاء'),
        };
      }
      // Token-aware matching (same as search.accounts): multi-word requests
      // ("شوكلاتة صغير") almost never appear verbatim inside entity names —
      // per-token scoring finds them while exact hits still rank highest.
      const matches = appendServerHits(
        fuzzySearch(query, res.data.items, (c) => `${c.name} ${c.phone ?? ''} ${c.code ?? ''}`, searchLimit(args)).slice(0, searchLimit(args)),
        serverRes.success && serverRes.data ? serverRes.data.items : undefined,
      ).slice(0, searchLimit(args));
      return {
        matches: matches.map((m) => ({
          id: m.item.id,
          name: m.item.name,
          phone: m.item.phone,
          balance: m.item.balance,
        })),
        totalMatches: matches.length,
      };
    },
  },
  {
    name: 'search.suppliers',
    labelAr: 'بحث عن مورد',
    descriptionAr: 'يبحث عن مورد بالاسم ويعيد معرفه (id) وبياناته. استخدمه دائماً قبل أي عملية تحتاج معرف مورد.',
    permission: 'purchases.view',
    dangerLevel: 'read',
    parameters: searchParam('اسم المورد أو جزء منه'),
    execute: async (args, ctx) => {
      const query = String(args.query || '').trim();
      const [res, serverRes] = await Promise.all([
        purchasesApi.getSuppliersPaginated(ctx.companyId, 1, FUZZY_FETCH_LIMIT),
        query
          ? purchasesApi.getSuppliersPaginated(ctx.companyId, 1, FUZZY_FETCH_LIMIT, { search: query })
          : Promise.resolve({ success: true as const, data: null }),
      ]);
      if (!res.success || !res.data) return { error: res.error || 'فشل البحث' };
      if (!query) {
        const head = res.data.items.slice(0, searchLimit(args));
        return {
          matches: head.map((s) => ({ id: s.id, name: s.name, phone: s.phone, balance: s.balance })),
          totalMatches: head.length,
          suggestion: browseHint('الموردين'),
        };
      }
      const matches = appendServerHits(
        fuzzySearch(query, res.data.items, (s) => `${s.name} ${s.phone ?? ''} ${s.code ?? ''}`, searchLimit(args)).slice(0, searchLimit(args)),
        serverRes.success && serverRes.data ? serverRes.data.items : undefined,
      ).slice(0, searchLimit(args));
      return {
        matches: matches.map((m) => ({
          id: m.item.id,
          name: m.item.name,
          phone: m.item.phone,
          balance: m.item.balance,
        })),
        totalMatches: matches.length,
      };
    },
  },
  {
    name: 'search.products',
    labelAr: 'بحث عن منتج',
    descriptionAr: 'يبحث عن منتج بالاسم أو الكود ويعيد معرفه (id) وسعر البيع وسعر التكلفة ونوعه (usage: finished=منتج نهائي/تام الإنتاج، raw=مادة أولية/خام، other). استخدمه دائماً قبل أي عملية تحتاج معرف منتج.',
    permission: 'inventory.view',
    dangerLevel: 'read',
    parameters: searchParam('اسم المنتج أو كوده أو جزء منه'),
    execute: async (args, ctx) => {
      const query = String(args.query || '').trim();
      const [res, serverRes] = await Promise.all([
        inventoryApi.getProductsPaginated(ctx.companyId, 1, FUZZY_FETCH_LIMIT),
        query
          ? inventoryApi.getProductsPaginated(ctx.companyId, 1, FUZZY_FETCH_LIMIT, { search: query })
          : Promise.resolve({ success: true as const, data: null }),
      ]);
      if (!res.success || !res.data) return { error: res.error || 'فشل البحث' };
      if (!query) {
        const head = res.data.items.slice(0, searchLimit(args));
        return {
          matches: head.map((p) => ({
            id: p.id,
            code: p.code,
            name: p.nameAr,
            salePrice: p.salePrice,
            costPrice: p.costPrice,
            unit: p.unit,
          })),
          totalMatches: head.length,
          suggestion: browseHint('المنتجات'),
        };
      }
      let typeUsage = new Map<string, { usage: string; name: string }>();
      try {
        const typesRes = await settingsApi.getProductTypes(ctx.companyId);
        if (typesRes.success && typesRes.data) {
          typeUsage = new Map(typesRes.data.map((pt) => [pt.id, { usage: pt.usage || 'other', name: pt.nameAr || '' }]));
        }
      } catch {}
      const matches = appendServerHits(
        fuzzySearch(query, res.data.items, (p) => `${p.nameAr ?? ''} ${p.nameEn ?? ''} ${p.code ?? ''} ${p.barcode ?? ''} ${p.sku ?? ''}`, searchLimit(args)).slice(0, searchLimit(args)),
        serverRes.success && serverRes.data ? serverRes.data.items : undefined,
      ).slice(0, searchLimit(args));
      // U7: surface each product's default sale/purchase unit so the model
      // knows how a unit-less quantity will be interpreted (a carton default
      // means "3" debits 36 base units) and which price matches that unit.
      const unitCache = new Map<string, { defaultSaleUnit?: string; defaultPurchaseUnit?: string; defaultSaleFactor?: number; defaultPurchaseFactor?: number }>();
      await Promise.all(matches.map(async (m) => {
        try {
          const u = await inventoryApi.getProductUnits(m.item.id, ctx.companyId);
          if (u.success && u.data) {
            const { defaultSaleUnit, defaultPurchaseUnit } = await import('@/core/utils/unitConversion');
            const ds = defaultSaleUnit(u.data);
            const dp = defaultPurchaseUnit(u.data);
            unitCache.set(m.item.id, {
              defaultSaleUnit: ds?.unitName,
              defaultSaleFactor: ds?.factor,
              defaultPurchaseUnit: dp?.unitName,
              defaultPurchaseFactor: dp?.factor,
            });
          }
        } catch { /* best-effort enrichment */ }
      }));
      return {
        matches: matches.map((m) => {
          const pt = m.item.productTypeId ? typeUsage.get(m.item.productTypeId) : undefined;
          const du = unitCache.get(m.item.id) || {};
          return {
            id: m.item.id,
            code: m.item.code,
            name: m.item.nameAr,
            salePrice: m.item.salePrice,
            costPrice: m.item.costPrice,
            quantity: m.item.quantity,
            unit: m.item.unit,
            usage: pt?.usage ?? 'other',
            productTypeName: pt?.name ?? '',
            defaultSaleUnit: du.defaultSaleUnit,
            defaultSaleFactor: du.defaultSaleFactor,
            defaultPurchaseUnit: du.defaultPurchaseUnit,
            defaultPurchaseFactor: du.defaultPurchaseFactor,
            ...(du.defaultSaleFactor && du.defaultSaleFactor !== 1
              ? { unitNote: `الكمية بلا unitId تُفسَّر بوحدة ${du.defaultSaleUnit} (×${du.defaultSaleFactor})` }
              : {}),
          };
        }),
        totalMatches: matches.length,
      };
    },
  },
  {
    name: 'search.product_units',
    labelAr: 'وحدات المنتج',
    descriptionAr: 'يعيد وحدات منتج معين (كرتون/درزن/شدة…) مع عامل التحويل وسعر كل وحدة. استخدمه عندما يذكر المستخدم وحدة غير الأساسية، ثم مرّر unitId في سطور الفواتير.',
    permission: 'inventory.view',
    dangerLevel: 'read',
    parameters: {
      type: 'object',
      properties: { productId: { type: 'string', description: 'معرف المنتج (من search.products)' } },
      required: ['productId'],
    },
    execute: async (args, ctx) => {
      const productId = String(args.productId || '').trim();
      if (!productId) return { error: 'productId مطلوب — استخدم search.products أولاً' };
      const res = await inventoryApi.getProductUnits(productId, ctx.companyId);
      if (!res.success || !res.data) return { error: res.error || 'فشل جلب الوحدات' };
      return {
        units: res.data.map((u) => ({
          unitId: u.id,
          name: u.unitName,
          factor: u.factor,
          salePrice: u.salePrice,
          purchasePrice: u.purchasePrice,
          barcode: u.barcode,
          isBase: u.isBase,
          isDefaultSale: u.isDefaultSale,
          isDefaultPurchase: u.isDefaultPurchase,
        })),
      };
    },
  },
  {
    name: 'search.accounts',
    labelAr: 'بحث عن حساب',
    descriptionAr: 'يبحث في شجرة الحسابات بالكود أو الاسم ويعيد معرف الحساب (id) ونوعه. استخدمه قبل أي عملية محاسبية تحتاج معرف حساب.',
    permission: 'accounting.view',
    dangerLevel: 'read',
    parameters: searchParam('كود الحساب أو اسمه أو جزء منه'),
    execute: async (args, ctx) => {
      const query = String(args.query || '').trim();
      if (!query) return { error: 'نص البحث مطلوب' };
      // Phase-53: server-side token search (matches ∪ leaf expenses)
      // instead of downloading the whole chart per call. On a fuzzy
      // miss the full tree is fetched as before — typo recall preserved.
      const res = await accountingApi.searchAccounts(ctx.companyId, query);
      if (!res.success || !res.data) return { error: res.error || 'فشل البحث' };
      let flat = res.data;
      // Token-aware fuzzy matching: "اشتراك انترنت" must find
      // "مصروفات الإنترنت والاتصالات" even though neither phrase is a
      // contiguous substring of the other.
      let matches = fuzzySearch(
        query,
        flat,
        (a) => `${a.code ?? ''} ${a.nameAr} ${a.nameEn ?? ''}`, searchLimit(args));
      if (matches.length === 0) {
        const full = await accountingApi.getAccounts(ctx.companyId);
        if (full.success && full.data) {
          flat = flattenAccounts(full.data);
          matches = fuzzySearch(query, flat, (a) => `${a.code ?? ''} ${a.nameAr} ${a.nameEn ?? ''}`, searchLimit(args));
        }
      }

      // Fallback: no name match at all → suggest suitable leaf EXPENSE
      // accounts so the agent can still complete the posting ("سداد
      // اشتراك الانترنت" → أنسب حساب مصروف متاح) instead of dead-ending.
      if (matches.length === 0) {
        const expenses = flat.filter((a) => a.type === 'expense' && !a.isGroup && a.isActive);
        // Most-relevant expenses first, then fill by chart order so the agent
        // always has a handful of real choices.
        const ranked = fuzzySearch(query, expenses, (a) => `${a.code ?? ''} ${a.nameAr} ${a.nameEn ?? ''}`, 6, 0.15).map((r) => r.item);
        const rankedIds = new Set(ranked.map((a) => a.id));
        const fill = expenses.filter((a) => !rankedIds.has(a.id)).slice(0, Math.max(0, 6 - ranked.length));
        const suggestions = [...ranked, ...fill].map((a) => ({
          id: a.id,
          code: a.code,
          name: a.nameAr,
          type: a.type,
        }));
        return {
          matches: [],
          totalMatches: 0,
          suggestions,
          suggestionNote:
            'لا يوجد حساب باسم مطابق. اختر أنسب حساب من "suggestions" وسجّل عليه، وأخبر المستخدم باسم الحساب المُستخدَم. إذا لم يناسب أي منها اقترح إنشاء حساب جديد مخصص.',
        };
      }

      return {
        matches: matches.map((m) => ({
          id: m.item.id,
          code: m.item.code,
          name: m.item.nameAr,
          type: m.item.type,
          isGroup: m.item.isGroup,
        })),
        totalMatches: matches.length,
      };
    },
  },
  {
    name: 'search.leads',
    labelAr: 'بحث عن عميل محتمل',
    descriptionAr: 'يبحث عن عميل محتمل (lead) بالاسم أو البريد أو الهاتف ويعيد معرفه (id) وحالته. استخدمه قبل crm.create_opportunity أو crm.update_lead_status.',
    permission: 'crm.view',
    dangerLevel: 'read',
    parameters: searchParam('اسم العميل المحتمل أو بريده أو هاتفه'),
    execute: async (args, ctx) => {
      const query = String(args.query || '').trim();
      const [res, serverRes] = await Promise.all([
        crmApi.getLeadsPaginated(ctx.companyId, 1, FUZZY_FETCH_LIMIT),
        query
          ? crmApi.getLeadsPaginated(ctx.companyId, 1, FUZZY_FETCH_LIMIT, { search: query })
          : Promise.resolve({ success: true as const, data: null }),
      ]);
      if (!res.success || !res.data) return { error: res.error || 'فشل البحث' };
      if (!query) {
        const head = res.data.items.slice(0, searchLimit(args));
        return {
          matches: head.map((l) => ({ id: l.id, name: l.name, phone: l.phone, status: l.status })),
          totalMatches: head.length,
          suggestion: browseHint('العملاء المحتملين'),
        };
      }
      const matches = appendServerHits(
        findAllFuzzyMatches(query, res.data.items, (l) => `${l.name} ${l.phone ?? ''} ${l.email ?? ''}`, 0.35).slice(0, searchLimit(args)),
        serverRes.success && serverRes.data ? serverRes.data.items : undefined,
      ).slice(0, searchLimit(args));
      return {
        matches: matches.map((m) => ({
          id: m.item.id,
          name: m.item.name,
          phone: m.item.phone,
          status: m.item.status,
          estimatedValue: m.item.estimatedValue,
        })),
        totalMatches: matches.length,
      };
    },
  },
  {
    name: 'search.opportunities',
    labelAr: 'بحث عن فرصة بيعية',
    descriptionAr: 'يبحث عن فرصة بيعية بالاسم ويعيد معرفها (id) ومرحلتها وقيمتها. استخدمه قبل crm.update_opportunity_stage.',
    permission: 'crm.view',
    dangerLevel: 'read',
    parameters: searchParam('اسم الفرصة البيعية'),
    execute: async (args, ctx) => {
      const query = String(args.query || '').trim();
      const [res, serverRes] = await Promise.all([
        crmApi.getOpportunitiesPaginated(ctx.companyId, 1, FUZZY_FETCH_LIMIT),
        query
          ? crmApi.getOpportunitiesPaginated(ctx.companyId, 1, FUZZY_FETCH_LIMIT, { search: query })
          : Promise.resolve({ success: true as const, data: null }),
      ]);
      if (!res.success || !res.data) return { error: res.error || 'فشل البحث' };
      if (!query) {
        const head = res.data.items.slice(0, searchLimit(args));
        return {
          matches: head.map((m) => ({
            id: m.id,
            name: m.name,
            stage: m.stage,
            value: m.value,
          })),
          totalMatches: head.length,
          suggestion: browseHint('الفرص البيعية'),
        };
      }
      const matches = appendServerHits(
        findAllFuzzyMatches(query, res.data.items, (o) => o.name, 0.35).slice(0, searchLimit(args)),
        serverRes.success && serverRes.data ? serverRes.data.items : undefined,
      ).slice(0, searchLimit(args));
      return {
        matches: matches.map((m) => ({
          id: m.item.id,
          name: m.item.name,
          stage: m.item.stage,
          value: m.item.value,
          probability: m.item.probability,
        })),
        totalMatches: matches.length,
      };
    },
  },
  {
    name: 'search.employees',
    labelAr: 'بحث عن موظف',
    descriptionAr: 'يبحث عن موظف بالاسم أو رقم الموظف أو البريد ويعيد معرفه (id) وبياناته. استخدمه قبل hr.create_employee أو أي عملية HR.',
    permission: 'hr.view',
    dangerLevel: 'read',
    parameters: searchParam('اسم الموظف أو رقمه أو بريده'),
    execute: async (args, ctx) => {
      const query = String(args.query || '').trim();
      const [res, serverRes] = await Promise.all([
        hrApi.getEmployeesPaginated(ctx.companyId, 1, FUZZY_FETCH_LIMIT),
        query
          ? hrApi.getEmployeesPaginated(ctx.companyId, 1, FUZZY_FETCH_LIMIT, { search: query })
          : Promise.resolve({ success: true as const, data: null }),
      ]);
      if (!res.success || !res.data) return { error: res.error || 'فشل البحث' };
      if (!query) {
        const head = res.data.items.slice(0, searchLimit(args));
        return {
          matches: head.map((e) => ({ id: e.id, name: e.fullName, employeeNumber: e.employeeNumber })),
          totalMatches: head.length,
          suggestion: browseHint('الموظفين'),
        };
      }
      const matches = appendServerHits(
        findAllFuzzyMatches(query, res.data.items, (e) => `${e.fullName ?? ''} ${e.employeeNumber ?? ''} ${e.email ?? ''}`, 0.35).slice(0, searchLimit(args)),
        serverRes.success && serverRes.data ? serverRes.data.items : undefined,
      ).slice(0, searchLimit(args));
      return {
        matches: matches.map((m) => ({
          id: m.item.id,
          name: m.item.fullName,
          employeeNumber: m.item.employeeNumber,
          phone: m.item.phone,
          position: m.item.position,
          departmentId: m.item.departmentId,
          isActive: m.item.isActive,
        })),
        totalMatches: matches.length,
      };
    },
  },
  {
    name: 'search.quotations',
    labelAr: 'بحث عن عرض سعر',
    descriptionAr: 'يبحث عن عرض سعر برقم العرض أو اسم العميل ويعيد معرفه (id) وحالته.',
    permission: 'sales.view',
    dangerLevel: 'read',
    parameters: searchParam('رقم عرض السعر أو جزء من اسم العميل'),
    execute: async (args, ctx) => {
      const query = String(args.query || '').trim();
      // Phase-43: the tracked follow-up is done — a server-side number
      // pass (quotation_number/reference ILIKE) runs in parallel with the
      // newest-200 fuzzy window for digit-bearing queries, mirroring
      // search.sales_invoices. Results merge deduped by id, fuzzy first.
      const looksLikeNumber = /\d/.test(query);
      const [fuzzyRes, numberRes] = await Promise.all([
        salesApi.getQuotationsPaginated(ctx.companyId, 1, FUZZY_FETCH_LIMIT, {}),
        looksLikeNumber
          ? salesApi.getQuotationsPaginated(ctx.companyId, 1, FUZZY_FETCH_LIMIT, { quotationNumber: query })
          : Promise.resolve({ success: true as const, data: null }),
      ]);
      if (!fuzzyRes.success || !fuzzyRes.data) return { error: fuzzyRes.error || 'فشل البحث' };
      if (!query) {
        const head = fuzzyRes.data.items.slice(0, searchLimit(args));
        return {
          matches: head.map((q) => ({
            id: q.id,
            quotationNumber: q.quotationNumber,
            customerName: q.customer?.name,
            totalAmount: q.totalAmount,
            status: q.status,
          })),
          totalMatches: head.length,
          suggestion: browseHint('عروض الأسعار'),
        };
      }
      // Unified fuzzy (Phase 1): token-aware scoring so non-contiguous
      // multi-word queries ("شوكلاتة صغير") match — pure includes() returned
      // zero and forced the model into retry loops.
      const seen = new Set<string>();
      const matches: typeof fuzzyRes.data.items = [];
      const push = (q: (typeof fuzzyRes.data.items)[number]) => {
        if (seen.has(q.id)) return;
        seen.add(q.id);
        matches.push(q);
      };
      // Exact document-number hits outrank fuzzy partials (a window row
      // can fuzzy-match "QTN-0007" at 0.4 while the exact row sits deep).
      const numberItems = numberRes.success && numberRes.data ? numberRes.data.items : [];
      const lowerQuery = query.toLowerCase();
      for (const q of numberItems) if ((q.quotationNumber || '').toLowerCase() === lowerQuery) push(q);
      for (const m of fuzzySearch(
        query,
        fuzzyRes.data.items,
        (q) => `${q.quotationNumber || ''} ${q.customer?.name || ''}`, searchLimit(args)).slice(0, searchLimit(args))) push(m.item);
      for (const q of numberItems) push(q);
      const out = matches.slice(0, searchLimit(args));
      return {
        matches: out.map((q) => ({
          id: q.id,
          quotationNumber: q.quotationNumber,
          customerName: q.customer?.name,
          totalAmount: q.totalAmount,
          status: q.status,
        })),
        totalMatches: matches.length, returned: out.length, ...(matches.length > out.length ? { hasMore: true } : {}),
      };
    },
  },
  {
    name: 'search.warehouses',
    labelAr: 'بحث عن مستودع',
    descriptionAr: 'يبحث عن مستودع بالاسم ويعيد معرفه (id). استخدمه قبل inventory.create_stock_adjustment.',
    permission: 'inventory.view',
    dangerLevel: 'read',
    parameters: searchParam('اسم المستودع'),
    execute: async (args, ctx) => {
      const query = String(args.query || '').trim();
      const res = await inventoryApi.getWarehouses(ctx.companyId);
      if (!res.success || !res.data) return { error: res.error || 'فشل البحث' };
      if (!query) {
        const head = res.data.slice(0, searchLimit(args));
        return {
          matches: head.map((w) => ({ id: w.id, name: w.name, isActive: w.isActive })),
          totalMatches: head.length,
          suggestion: browseHint('المستودعات'),
        };
      }
      // Unified fuzzy (Phase 1): token-aware instead of pure includes().
      const matches = fuzzySearch(query, res.data, (w) => w.name, searchLimit(args)).slice(0, searchLimit(args)).map((m) => m.item);
      return {
        matches: matches.map((w) => ({ id: w.id, name: w.name, isActive: w.isActive })),
        totalMatches: matches.length,
      };
    },
  },
  {
    name: 'search.sales_invoices',
    labelAr: 'بحث عن فاتورة مبيعات',
    descriptionAr: 'يبحث عن فاتورة مبيعات برقم الفاتورة أو اسم العميل ويعيد معرفها (id) وحالتها ومبلغها. استخدمه قبل sales.create_sales_return أو sales.post_invoice.',
    permission: 'sales.view',
    dangerLevel: 'read',
    parameters: searchParam('رقم الفاتورة أو اسم العميل'),
    execute: async (args, ctx) => {
      const query = String(args.query || '').trim();
      // Paginated window instead of the old full-table fetch (getInvoices
      // returned EVERY invoice to the renderer — thousands of rows on real
      // datasets — then filtered in JS).
      // P2 fix: window 100 → FUZZY_FETCH_LIMIT (200) — see quotations note.
      // Plus a server-side number pass when the query looks like a document
      // number (contains a digit): the fuzzy window only sees the newest 200
      // rows, so an old INV-0007 was unfindable and reported nonexistent.
      // Numbers are ASCII — ILIKE needs no Arabic normalization. Results
      // merge below, deduped by id; exact-number hits rank first.
      const looksLikeNumber = /\d/.test(query);
      const [fuzzyRes, numberRes] = await Promise.all([
        salesApi.getInvoicesPaginated(ctx.companyId, 1, FUZZY_FETCH_LIMIT, {}),
        looksLikeNumber
          ? salesApi.getInvoicesPaginated(ctx.companyId, 1, FUZZY_FETCH_LIMIT, { invoiceNumber: query })
          : Promise.resolve({ success: true as const, data: null }),
      ]);
      if (!fuzzyRes.success || !fuzzyRes.data) return { error: fuzzyRes.error || 'فشل البحث' };
      if (!query) {
        const head = fuzzyRes.data.items.slice(0, searchLimit(args));
        return {
          matches: head.map((inv) => ({
            id: inv.id,
            invoiceNumber: inv.invoiceNumber,
            customerName: inv.customer?.name,
            status: inv.status,
            totalAmount: inv.totalAmount,
          })),
          totalMatches: head.length,
          suggestion: browseHint('فواتير المبيعات'),
        };
      }
      const seen = new Set<string>();
      const matches: typeof fuzzyRes.data.items = [];
      const push = (inv: (typeof fuzzyRes.data.items)[number]) => {
        if (seen.has(inv.id)) return;
        seen.add(inv.id);
        matches.push(inv);
      };
      // Unified fuzzy (Phase 1): token-aware name matching + exact number.
      // Pure includes() missed non-contiguous multi-word names.
      const numberItems = numberRes.success && numberRes.data ? numberRes.data.items : [];
      const lowerQuery = query.toLowerCase();
      for (const inv of numberItems) if ((inv.invoiceNumber || '').toLowerCase() === lowerQuery) push(inv);
      for (const m of fuzzySearch(
        query,
        fuzzyRes.data.items,
        (inv) => `${inv.invoiceNumber || ''} ${inv.customer?.name || ''}`, searchLimit(args)).slice(0, searchLimit(args))) push(m.item);
      for (const inv of numberItems) push(inv);
      const out = matches.slice(0, searchLimit(args));
      return {
        matches: out.map((inv) => ({
          id: inv.id,
          invoiceNumber: inv.invoiceNumber,
          customerName: inv.customer?.name,
          status: inv.status,
          totalAmount: inv.totalAmount,
        })),
        totalMatches: matches.length, returned: out.length, ...(matches.length > out.length ? { hasMore: true } : {}),
      };
    },
  },
  {
    name: 'search.purchase_invoices',
    labelAr: 'بحث عن فاتورة مشتريات',
    descriptionAr: 'يبحث عن فاتورة مشتريات برقم الفاتورة أو اسم المورد ويعيد معرفها (id) وحالتها ومبلغها. استخدمه قبل purchases.create_purchase_return أو purchases.post_invoice.',
    permission: 'purchases.view',
    dangerLevel: 'read',
    parameters: searchParam('رقم الفاتورة أو اسم المورد'),
    execute: async (args, ctx) => {
      const query = String(args.query || '').trim();
      // Paginated window instead of the old full-table fetch.
      // P2 fix: window 100 → FUZZY_FETCH_LIMIT (200) — see quotations note.
      // Plus a server-side number pass for digit-bearing queries (mirrors
      // search.sales_invoices): old PINV- numbers live beyond any window.
      const looksLikeNumber = /\d/.test(query);
      const [fuzzyRes, numberRes] = await Promise.all([
        purchasesApi.getInvoicesPaginated(ctx.companyId, 1, FUZZY_FETCH_LIMIT, {}),
        looksLikeNumber
          ? purchasesApi.getInvoicesPaginated(ctx.companyId, 1, FUZZY_FETCH_LIMIT, { invoiceNumber: query })
          : Promise.resolve({ success: true as const, data: null }),
      ]);
      if (!fuzzyRes.success || !fuzzyRes.data) return { error: fuzzyRes.error || 'فشل البحث' };
      if (!query) {
        const head = fuzzyRes.data.items.slice(0, searchLimit(args));
        return {
          matches: head.map((inv) => ({
            id: inv.id,
            invoiceNumber: inv.invoiceNumber,
            supplierName: inv.supplier?.name,
            status: inv.status,
            totalAmount: inv.totalAmount,
          })),
          totalMatches: head.length,
          suggestion: browseHint('فواتير المشتريات'),
        };
      }
      const seen = new Set<string>();
      const matches: typeof fuzzyRes.data.items = [];
      const push = (inv: (typeof fuzzyRes.data.items)[number]) => {
        if (seen.has(inv.id)) return;
        seen.add(inv.id);
        matches.push(inv);
      };
      // Unified fuzzy (Phase 1).
      const numberItems = numberRes.success && numberRes.data ? numberRes.data.items : [];
      const lowerQuery = query.toLowerCase();
      for (const inv of numberItems) if ((inv.invoiceNumber || '').toLowerCase() === lowerQuery) push(inv);
      for (const m of fuzzySearch(
        query,
        fuzzyRes.data.items,
        (inv) => `${inv.invoiceNumber || ''} ${inv.supplier?.name || ''}`, searchLimit(args)).slice(0, searchLimit(args))) push(m.item);
      for (const inv of numberItems) push(inv);
      const out = matches.slice(0, searchLimit(args));
      return {
        matches: out.map((inv) => ({
          id: inv.id,
          invoiceNumber: inv.invoiceNumber,
          supplierName: inv.supplier?.name,
          status: inv.status,
          totalAmount: inv.totalAmount,
        })),
        totalMatches: matches.length, returned: out.length, ...(matches.length > out.length ? { hasMore: true } : {}),
      };
    },
  },
  {
    name: 'search.purchase_orders',
    labelAr: 'بحث عن أمر شراء',
    descriptionAr: 'يبحث عن أمر شراء برقم الأمر أو اسم المورد ويعيد معرفه (id) وحالته. استخدمه قبل purchases.convert_order_to_invoice.',
    permission: 'purchases.view',
    dangerLevel: 'read',
    parameters: searchParam('رقم الأمر أو اسم المورد'),
    execute: async (args, ctx) => {
      const query = String(args.query || '').trim();
      // Phase-45: paginated window + server orderNumber pass instead of
      // the old full-table getOrders fetch. Exact PO- hits rank first.
      const looksLikeNumber = /\d/.test(query);
      const [fuzzyRes, numberRes] = await Promise.all([
        purchasesApi.getOrdersPaginated(ctx.companyId, 1, FUZZY_FETCH_LIMIT),
        looksLikeNumber
          ? purchasesApi.getOrdersPaginated(ctx.companyId, 1, FUZZY_FETCH_LIMIT, { orderNumber: query })
          : Promise.resolve({ success: true as const, data: null }),
      ]);
      if (!fuzzyRes.success || !fuzzyRes.data) return { error: fuzzyRes.error || 'فشل البحث' };
      const poItems = fuzzyRes.data.items || [];
      if (!query) {
        const head = poItems.slice(0, searchLimit(args));
        return {
          matches: head.map((o) => ({
            id: o.id,
            orderNumber: o.orderNumber,
            supplierName: o.supplier?.name,
            status: o.status,
            totalAmount: o.totalAmount,
          })),
          totalMatches: head.length,
          suggestion: browseHint('أوامر الشراء'),
        };
      }
      // Unified fuzzy (Phase 1), exact number hits first, then fuzzy,
      // then remaining server hits — deduped by id.
      const seen = new Set<string>();
      const merged: typeof poItems = [];
      const push = (o: (typeof poItems)[number]) => {
        if (seen.has(o.id)) return;
        seen.add(o.id);
        merged.push(o);
      };
      const numberItems = numberRes.success && numberRes.data ? numberRes.data.items || [] : [];
      const lowerQuery = query.toLowerCase();
      for (const o of numberItems) if ((o.orderNumber || '').toLowerCase() === lowerQuery) push(o);
      for (const m of fuzzySearch(query, poItems, (o) => `${o.orderNumber || ''} ${o.supplier?.name || ''}`, searchLimit(args)).slice(0, searchLimit(args))) push(m.item);
      for (const o of numberItems) push(o);
      const matches = merged.slice(0, searchLimit(args));
      return {
        matches: matches.map((o) => ({
          id: o.id,
          orderNumber: o.orderNumber,
          supplierName: o.supplier?.name,
          status: o.status,
          totalAmount: o.totalAmount,
        })),
        totalMatches: matches.length,
      };
    },
  },
  {
    name: 'search.boms',
    labelAr: 'بحث عن شجرة منتج',
    descriptionAr: 'يبحث عن شجرة منتج (BOM) باسم المنتج أو الإصدار ويعيد معرفها (id) وتكلفتها الإجمالية.',
    permission: 'manufacturing.view',
    dangerLevel: 'read',
    parameters: searchParam('اسم المنتج أو رقم الإصدار'),
    execute: async (args, ctx) => {
      const query = String(args.query || '').trim();
      // Phase-44: paginated window + server search pass instead of the
      // old full-table getBoms fetch (every BOM to the renderer).
      const [res, serverRes] = await Promise.all([
        manufacturingApi.getBomsPaginated(ctx.companyId, 1, FUZZY_FETCH_LIMIT),
        query
          ? manufacturingApi.getBomsPaginated(ctx.companyId, 1, FUZZY_FETCH_LIMIT, { search: query })
          : Promise.resolve({ success: true as const, data: null }),
      ]);
      if (!res.success || !res.data) return { error: res.error || 'فشل البحث' };
      const bomItems = res.data.items || [];
      if (!query) {
        const head = bomItems.slice(0, searchLimit(args));
        return {
          matches: head.map((b) => ({
            id: b.id,
            productName: b.productName,
            version: b.version,
            isActive: b.isActive,
            totalCost: b.totalCost,
          })),
          totalMatches: head.length,
          suggestion: browseHint('أشجار المنتجات'),
        };
      }
      // P3 fix: the match key no longer includes the row UUID — hex-ish
      // queries could score against it (noise), and it never helps recall.
      const matches = appendServerHits(
        fuzzySearch(query, bomItems, (b) => `${b.productName || ''} ${b.version}`, searchLimit(args)).slice(0, searchLimit(args)),
        serverRes.success && serverRes.data ? serverRes.data.items || [] : undefined,
      ).slice(0, searchLimit(args)).map((m) => m.item);
      return {
        matches: matches.map((b) => ({
          id: b.id,
          productName: b.productName,
          version: b.version,
          isActive: b.isActive,
          totalCost: b.totalCost,
        })),
        totalMatches: matches.length,
      };
    },
  },
  {
    name: 'search.work_orders',
    labelAr: 'بحث عن أمر تشغيل',
    descriptionAr: 'يبحث عن أمر تشغيل برقم الأمر أو اسم المنتج ويعيد معرفه (id) وحالته وكميته.',
    permission: 'manufacturing.view',
    dangerLevel: 'read',
    parameters: searchParam('رقم أمر التشغيل أو اسم المنتج'),
    execute: async (args, ctx) => {
      const query = String(args.query || '').trim();
      // Phase-44: paginated window + server orderNumber pass instead of
      // the old full-table getWorkOrders fetch. Exact WO- hits rank first.
      const looksLikeNumber = /\d/.test(query);
      const [fuzzyRes, numberRes] = await Promise.all([
        manufacturingApi.getWorkOrdersPaginated(ctx.companyId, 1, FUZZY_FETCH_LIMIT),
        looksLikeNumber
          ? manufacturingApi.getWorkOrdersPaginated(ctx.companyId, 1, FUZZY_FETCH_LIMIT, { orderNumber: query })
          : Promise.resolve({ success: true as const, data: null }),
      ]);
      if (!fuzzyRes.success || !fuzzyRes.data) return { error: fuzzyRes.error || 'فشل البحث' };
      const woItems = fuzzyRes.data.items || [];
      if (!query) {
        const head = woItems.slice(0, searchLimit(args));
        return {
          matches: head.map((w) => ({
            id: w.id,
            orderNumber: w.orderNumber,
            productName: w.productName,
            status: w.status,
            quantity: w.quantity,
          })),
          totalMatches: head.length,
          suggestion: browseHint('أوامر التشغيل'),
        };
      }
      const seen = new Set<string>();
      const merged: typeof woItems = [];
      const push = (w: (typeof woItems)[number]) => {
        if (seen.has(w.id)) return;
        seen.add(w.id);
        merged.push(w);
      };
      const numberItems = numberRes.success && numberRes.data ? numberRes.data.items || [] : [];
      const lowerQuery = query.toLowerCase();
      for (const w of numberItems) if ((w.orderNumber || '').toLowerCase() === lowerQuery) push(w);
      for (const m of fuzzySearch(query, woItems, (w) => `${w.orderNumber} ${w.productName || ''}`, searchLimit(args)).slice(0, searchLimit(args))) push(m.item);
      for (const w of numberItems) push(w);
      const matches = merged.slice(0, searchLimit(args));
      return {
        matches: matches.map((w) => ({
          id: w.id,
          orderNumber: w.orderNumber,
          productName: w.productName,
          status: w.status,
          quantity: w.quantity,
          producedQuantity: w.producedQuantity,
          totalCost: w.totalCost,
        })),
        totalMatches: matches.length,
      };
    },
  },
  {
    name: 'manufacturing.check_bom_availability',
    labelAr: 'فحص توفر خامات الشجرة',
    descriptionAr: 'يفحص توفر خامات شجرة منتج لكمية مخططة — يرجع لكل مادة: المطلوب/المتاح/يكفي، وأقصى كمية قابلة للإنتاج. استخدم search.boms أولاً للحصول على bomId.',
    permission: 'manufacturing.view',
    dangerLevel: 'read',
    parameters: {
      type: 'object',
      properties: {
        bomId: { type: 'string', description: 'معرف الشجرة (من search.boms)' },
        quantity: { type: 'number', description: 'الكمية المخطط إنتاجها (افتراضي 1)' },
      },
      required: ['bomId'],
    },
    execute: async (args, ctx) => {
      const bomId = String(args.bomId || '').trim();
      if (!bomId) return { error: 'bomId مطلوب — استخدم search.boms أولاً' };
      const qty = Number(args.quantity) > 0 ? Number(args.quantity) : 1;
      const res = await manufacturingApi.getBomAvailability(ctx.companyId, bomId, qty);
      if (!res.success) return { error: res.error || 'فشل فحص التوفر' };
      return {
        quantity: qty,
        fullyAvailable: res.data?.fullyAvailable,
        maxProducible: res.data?.maxProducible,
        lines: (res.data?.lines || []).map((l) => ({
          material: l.materialName || l.materialId.slice(0, 8),
          materialId: l.materialId,
          required: l.required,
          available: l.available,
          sufficient: l.sufficient,
        })),
      };
    },
  },
  {
    name: 'search.receipt_vouchers',
    labelAr: 'بحث عن سند قبض',
    descriptionAr: 'يبحث عن سند قبض برقم السند أو اسم العميل ويعيد معرفه (id) وحالته ومبلغه.',
    permission: 'accounting.view',
    dangerLevel: 'read',
    parameters: searchParam('رقم سند القبض أو اسم العميل'),
    execute: async (args, ctx) => {
      const query = String(args.query || '').trim();
      // Phase-43: server-side number pass via the API's existing `search`
      // filter (voucher_number/reference ILIKE) alongside the newest-200
      // fuzzy window — an RV- number older than the window is findable.
      const looksLikeNumber = /\d/.test(query);
      const [fuzzyRes, numberRes] = await Promise.all([
        accountingApi.getReceiptVouchersPaginated(ctx.companyId, 1, 200, { status: undefined }),
        looksLikeNumber
          ? accountingApi.getReceiptVouchersPaginated(ctx.companyId, 1, 200, { status: undefined, search: query })
          : Promise.resolve({ success: true as const, data: null }),
      ]);
      if (!fuzzyRes.success || !fuzzyRes.data) return { error: fuzzyRes.error || 'فشل البحث' };
      const items = fuzzyRes.data.items || [];
      if (!query) {
        const head = items.slice(0, searchLimit(args));
        return {
          matches: head.map((v) => ({
            id: v.id,
            voucherNumber: v.voucherNumber,
            customerName: v.customerName,
            amount: v.amount,
            status: v.status,
          })),
          totalMatches: head.length,
          suggestion: browseHint('سندات القبض'),
        };
      }
      // Unified fuzzy (Phase 1), then server number hits, deduped by id.
      const seen = new Set<string>();
      const matches: typeof items = [];
      const push = (v: (typeof items)[number]) => {
        if (seen.has(v.id)) return;
        seen.add(v.id);
        matches.push(v);
      };
      const numberItems = numberRes.success && numberRes.data ? numberRes.data.items || [] : [];
      const lowerQuery = query.toLowerCase();
      for (const v of numberItems) if ((v.voucherNumber || '').toLowerCase() === lowerQuery) push(v);
      for (const m of fuzzySearch(
        query,
        items,
        (v) => `${v.voucherNumber || ''} ${v.customerName || ''}`, searchLimit(args)).slice(0, searchLimit(args))) push(m.item);
      for (const v of numberItems) push(v);
      const out = matches.slice(0, searchLimit(args));
      return {
        matches: out.map((v) => ({
          id: v.id,
          voucherNumber: v.voucherNumber,
          customerName: v.customerName,
          amount: v.amount,
          status: v.status,
        })),
        totalMatches: matches.length, returned: out.length, ...(matches.length > out.length ? { hasMore: true } : {}),
      };
    },
  },
  {
    name: 'search.payment_vouchers',
    labelAr: 'بحث عن سند صرف',
    descriptionAr: 'يبحث عن سند صرف برقم السند أو اسم المورد ويعيد معرفه (id) وحالته ومبلغه.',
    permission: 'accounting.view',
    dangerLevel: 'read',
    parameters: searchParam('رقم سند الصرف أو اسم المورد'),
    execute: async (args, ctx) => {
      const query = String(args.query || '').trim();
      // Phase-43: server-side number pass via the existing `search`
      // filter (voucher_number/reference ILIKE), mirroring receipt side.
      const looksLikeNumber = /\d/.test(query);
      const [fuzzyRes, numberRes] = await Promise.all([
        accountingApi.getPaymentVouchersPaginated(ctx.companyId, 1, 200, { status: undefined }),
        looksLikeNumber
          ? accountingApi.getPaymentVouchersPaginated(ctx.companyId, 1, 200, { status: undefined, search: query })
          : Promise.resolve({ success: true as const, data: null }),
      ]);
      if (!fuzzyRes.success || !fuzzyRes.data) return { error: fuzzyRes.error || 'فشل البحث' };
      const items = fuzzyRes.data.items || [];
      if (!query) {
        const head = items.slice(0, searchLimit(args));
        return {
          matches: head.map((v) => ({
            id: v.id,
            voucherNumber: v.voucherNumber,
            supplierName: v.supplierName,
            amount: v.amount,
            status: v.status,
          })),
          totalMatches: head.length,
          suggestion: browseHint('سندات الصرف'),
        };
      }
      // Unified fuzzy (Phase 1), then server number hits, deduped by id.
      const seen = new Set<string>();
      const matches: typeof items = [];
      const push = (v: (typeof items)[number]) => {
        if (seen.has(v.id)) return;
        seen.add(v.id);
        matches.push(v);
      };
      const numberItems = numberRes.success && numberRes.data ? numberRes.data.items || [] : [];
      const lowerQuery = query.toLowerCase();
      for (const v of numberItems) if ((v.voucherNumber || '').toLowerCase() === lowerQuery) push(v);
      for (const m of fuzzySearch(
        query,
        items,
        (v) => `${v.voucherNumber || ''} ${v.supplierName || ''}`, searchLimit(args)).slice(0, searchLimit(args))) push(m.item);
      for (const v of numberItems) push(v);
      const out = matches.slice(0, searchLimit(args));
      return {
        matches: out.map((v) => ({
          id: v.id,
          voucherNumber: v.voucherNumber,
          supplierName: v.supplierName,
          amount: v.amount,
          status: v.status,
        })),
        totalMatches: matches.length, returned: out.length, ...(matches.length > out.length ? { hasMore: true } : {}),
      };
    },
  },
  {
    name: 'search.tasks',
    labelAr: 'بحث عن مهمة',
    descriptionAr: 'يبحث عن مهمة بالعنوان أو اسم المسؤول (بحث ضبابي يتحمل أخطاء الإملاء) ويعيد معرفها (id) وحالتها وأولويتها.',
    permission: 'crm.view',
    dangerLevel: 'read',
    parameters: searchParam('عنوان المهمة أو اسم المسؤول'),
    execute: async (args, ctx) => {
      const query = String(args.query || '').trim();
      const [res, serverRes] = await Promise.all([
        crmApi.getTasksPaginated(ctx.companyId, 1, FUZZY_FETCH_LIMIT),
        query
          ? crmApi.getTasksPaginated(ctx.companyId, 1, FUZZY_FETCH_LIMIT, { search: query })
          : Promise.resolve({ success: true as const, data: null }),
      ]);
      if (!res.success || !res.data) return { error: res.error || 'فشل البحث' };
      if (!query) {
        const head = res.data.items.slice(0, searchLimit(args));
        return {
          matches: head.map((m) => ({
            id: m.id,
            title: m.title,
            status: m.status,
            priority: m.priority,
          })),
          totalMatches: head.length,
          suggestion: browseHint('المهام'),
        };
      }
      const matches = appendServerHits(
        findAllFuzzyMatches(query, res.data.items, (t) => `${t.title} ${t.assignedName ?? ''}`, 0.35).slice(0, searchLimit(args)),
        serverRes.success && serverRes.data ? serverRes.data.items : undefined,
      ).slice(0, searchLimit(args));
      return {
        matches: matches.map((m) => ({
          id: m.item.id,
          title: m.item.title,
          status: m.item.status,
          priority: m.item.priority,
          dueDate: m.item.dueDate,
          assignedName: m.item.assignedName,
        })),
        totalMatches: matches.length,
      };
    },
  },
  {
    name: 'search.activities',
    labelAr: 'بحث عن نشاط',
    descriptionAr: 'يبحث عن نشاط حسب الموضوع أو نوعه (بحث ضبابي يتحمل أخطاء الإملاء) ويعيد معرفه (id) وتاريخه.',
    permission: 'crm.view',
    dangerLevel: 'read',
    parameters: searchParam('موضوع النشاط أو نوعه (call/meeting/email/visit/note)'),
    execute: async (args, ctx) => {
      const query = String(args.query || '').trim();
      const [res, serverRes] = await Promise.all([
        crmApi.getActivitiesPaginated(ctx.companyId, 1, FUZZY_FETCH_LIMIT),
        query
          ? crmApi.getActivitiesPaginated(ctx.companyId, 1, FUZZY_FETCH_LIMIT, { search: query })
          : Promise.resolve({ success: true as const, data: null }),
      ]);
      if (!res.success || !res.data) return { error: res.error || 'فشل البحث' };
      if (!query) {
        const head = res.data.items.slice(0, searchLimit(args));
        return {
          matches: head.map((m) => ({
            id: m.id,
            subject: m.subject,
            type: m.type,
            activityDate: m.activityDate,
          })),
          totalMatches: head.length,
          suggestion: browseHint('الأنشطة'),
        };
      }
      const matches = appendServerHits(
        findAllFuzzyMatches(query, res.data.items, (a) => `${a.subject} ${a.type} ${a.assignedName ?? ''}`, 0.35).slice(0, searchLimit(args)),
        serverRes.success && serverRes.data ? serverRes.data.items : undefined,
      ).slice(0, searchLimit(args));
      return {
        matches: matches.map((m) => ({
          id: m.item.id,
          subject: m.item.subject,
          type: m.item.type,
          activityDate: m.item.activityDate,
          assignedName: m.item.assignedName,
        })),
        totalMatches: matches.length,
      };
    },
  },
  {
    // P0-9 fix: the old combined search.returns searched BOTH return kinds
    // under sales.view alone — purchase-return supplier names, statuses and
    // amounts leaked to users without purchases.view. Split into two
    // permission-scoped tools; also fix the [object Object] entityName bug
    // (mapReturnRow returns customer/supplier as OBJECTS — String(obj)
    // never matched a name search).
    name: 'search.sales_returns',
    labelAr: 'بحث عن مردود مبيعات',
    descriptionAr: 'يبحث عن مردودات المبيعات برقم المردود أو اسم العميل ويعيد معرفها (id) وحالتها ومبلغها.',
    permission: 'sales.view',
    dangerLevel: 'read',
    parameters: searchParam('رقم مردود المبيعات أو اسم العميل'),
    execute: async (args, ctx) => {
      const query = String(args.query || '').trim();
      // Phase-45: paginated window + server returnNumber pass instead of
      // the old full-table getReturns fetch. Exact SRT- hits rank first.
      const looksLikeNumber = /\d/.test(query);
      const [fuzzyRes, numberRes] = await Promise.all([
        salesApi.getReturnsPaginated(ctx.companyId, 1, FUZZY_FETCH_LIMIT),
        looksLikeNumber
          ? salesApi.getReturnsPaginated(ctx.companyId, 1, FUZZY_FETCH_LIMIT, { returnNumber: query })
          : Promise.resolve({ success: true as const, data: null }),
      ]);
      if (!fuzzyRes.success || !fuzzyRes.data) return { error: fuzzyRes.error || 'فشل البحث' };
      const retItems = fuzzyRes.data.items || [];
      const toRow = (r: (typeof retItems)[number]) => {
        const cName = r.customer && typeof r.customer === 'object' ? String((r.customer as { name?: string }).name ?? '') : String(r.customer ?? '');
        return { id: r.id, returnNumber: r.returnNumber || '', entityName: cName, status: r.status, totalAmount: r.totalAmount };
      };
      if (!query) {
        const head = retItems.slice(0, searchLimit(args)).map(toRow);
        return { matches: head, totalMatches: head.length, suggestion: browseHint('مردودات المبيعات') };
      }
      // Unified fuzzy (Phase 1) — keeps the [object Object]-safe name extraction.
      const seen = new Set<string>();
      const merged: typeof retItems = [];
      const push = (r: (typeof retItems)[number]) => {
        if (seen.has(r.id)) return;
        seen.add(r.id);
        merged.push(r);
      };
      const numberItems = numberRes.success && numberRes.data ? numberRes.data.items || [] : [];
      const lowerQuery = query.toLowerCase();
      for (const r of numberItems) if ((r.returnNumber || '').toLowerCase() === lowerQuery) push(r);
      for (const m of fuzzySearch(
        query,
        retItems,
        (r) => {
          const cName = r.customer && typeof r.customer === 'object' ? String((r.customer as { name?: string }).name ?? '') : String(r.customer ?? '');
          return `${r.returnNumber || ''} ${cName}`;
        }, searchLimit(args)).slice(0, searchLimit(args))) push(m.item);
      for (const r of numberItems) push(r);
      const combined = merged.slice(0, searchLimit(args)).map(toRow);
      return { matches: combined, totalMatches: combined.length };
    },
  },
  {
    name: 'search.purchase_returns',
    labelAr: 'بحث عن مردود مشتريات',
    descriptionAr: 'يبحث عن مردودات المشتريات برقم المردود أو اسم المورد ويعيد معرفها (id) وحالتها ومبلغها.',
    permission: 'purchases.view',
    dangerLevel: 'read',
    parameters: searchParam('رقم مردود المشتريات أو اسم المورد'),
    execute: async (args, ctx) => {
      const query = String(args.query || '').trim();
      // Phase-45: paginated window + server returnNumber pass instead of
      // the old full-table getReturns fetch. Exact PRT- hits rank first.
      const looksLikeNumber = /\d/.test(query);
      const [fuzzyRes, numberRes] = await Promise.all([
        purchasesApi.getReturnsPaginated(ctx.companyId, 1, FUZZY_FETCH_LIMIT),
        looksLikeNumber
          ? purchasesApi.getReturnsPaginated(ctx.companyId, 1, FUZZY_FETCH_LIMIT, { returnNumber: query })
          : Promise.resolve({ success: true as const, data: null }),
      ]);
      if (!fuzzyRes.success || !fuzzyRes.data) return { error: fuzzyRes.error || 'فشل البحث' };
      const retItems = fuzzyRes.data.items || [];
      const toRow = (r: (typeof retItems)[number]) => {
        const sName = r.supplier && typeof r.supplier === 'object' ? String((r.supplier as { name?: string }).name ?? '') : String(r.supplier ?? '');
        return { id: r.id, returnNumber: r.returnNumber || '', entityName: sName, status: r.status, totalAmount: r.totalAmount };
      };
      if (!query) {
        const head = retItems.slice(0, searchLimit(args)).map(toRow);
        return { matches: head, totalMatches: head.length, suggestion: browseHint('مردودات المشتريات') };
      }
      // Unified fuzzy (Phase 1).
      const seen = new Set<string>();
      const merged: typeof retItems = [];
      const push = (r: (typeof retItems)[number]) => {
        if (seen.has(r.id)) return;
        seen.add(r.id);
        merged.push(r);
      };
      const numberItems = numberRes.success && numberRes.data ? numberRes.data.items || [] : [];
      const lowerQuery = query.toLowerCase();
      for (const r of numberItems) if ((r.returnNumber || '').toLowerCase() === lowerQuery) push(r);
      for (const m of fuzzySearch(
        query,
        retItems,
        (r) => {
          const sName = r.supplier && typeof r.supplier === 'object' ? String((r.supplier as { name?: string }).name ?? '') : String(r.supplier ?? '');
          return `${r.returnNumber || ''} ${sName}`;
        }, searchLimit(args)).slice(0, searchLimit(args))) push(m.item);
      for (const r of numberItems) push(r);
      const combined = merged.slice(0, searchLimit(args)).map(toRow);
      return { matches: combined, totalMatches: combined.length };
    },
  },
  {
    name: 'search.journal_entries',
    labelAr: 'بحث عن قيود يومية',
    descriptionAr: 'يبحث في القيود اليومية حسب المرجع أو الوصف أو اسم الطرف (عميل/مورد/موظف — تُطابَق أسماء الأطراف الموسومة على بنود القيد أيضاً)، أو مباشرة بـ partyId+partyType، ويعيد معرف القيد (id) وتفاصيله. استخدمه قبل إنشاء قيد لطرفٍ ما للتحقق من عدم وجود قيد مماثل سابقاً (يمنع التكرار).',
    permission: 'accounting.view',
    dangerLevel: 'read',
    parameters: {
      type: 'object',
      properties: {
        ...(searchParam('رقم المرجع أو وصف القيد أو اسم الطرف (عميل/مورد/موظف)').properties as Record<string, unknown>),
        partyId: { type: 'string', description: 'معرف الطرف (UUID) — للبحث الدقيق بقيود طرف بعينه مع partyType' },
        partyType: { type: 'string', enum: ['customer', 'supplier', 'employee'], description: 'نوع الطرف مع partyId' },
      },
    },
    execute: async (args, ctx) => {
      const query = String(args.query || '').trim();
      // Phase-43: server-side reference pass (new `reference` filter,
      // ILIKE on transactions.reference) alongside the newest-200 fuzzy
      // window — a JE- reference beyond the window is findable by number.
      // Description (Arabic) stays fuzzy-window-only by design.
      const looksLikeNumber = /\d/.test(query);
      const [fuzzyRes, numberRes] = await Promise.all([
        accountingApi.getTransactionsPaginated(ctx.companyId, 1, 200),
        looksLikeNumber
          ? accountingApi.getTransactionsPaginated(ctx.companyId, 1, 200, { reference: query })
          : Promise.resolve({ success: true as const, data: null }),
      ]);
      if (!fuzzyRes.success || !fuzzyRes.data) return { error: fuzzyRes.error || 'فشل البحث' };
      const items = fuzzyRes.data.items || [];
      const toRow = (t: (typeof items)[number]) => ({
        id: t.id,
        reference: t.reference,
        description: t.description,
        date: t.date,
        totalAmount: t.totalAmount,
        status: t.status,
        entryCount: t.entries?.length || 0,
      });
      // Party-aware server pass (2027-01-01 audit): a JE tagged to a party
      // was unfindable by the party's name (search matched only
      // reference+description), so the agent recreated an existing 800
      // discount JE — a duplicate posting. Match party names/labels via
      // the journal_entries party dimension, or an exact partyId filter.
      const partyId = typeof args.partyId === 'string' && args.partyId.trim() ? args.partyId.trim() : null;
      const partyTypeRaw = typeof args.partyType === 'string' ? args.partyType : '';
      const partyType = ['customer', 'supplier', 'employee'].includes(partyTypeRaw) ? partyTypeRaw : null;
      type PartyHitRow = ReturnType<typeof toRow>;
      // The party server pass itself runs LAZILY below (only on an explicit
      // partyId or when the fuzzy/number window found nothing) — eager
      // execution would boot a real adapter for every keystroke search.
      if (!query && !partyId) {
        const head = items.slice(0, searchLimit(args)).map(toRow);
        return { matches: head, totalMatches: head.length, suggestion: browseHint('القيود اليومية') };
      }
      // Unified fuzzy (Phase 1), then server reference hits, deduped.
      const seen = new Set<string>();
      const matches: typeof items = [];
      const push = (t: (typeof items)[number]) => {
        if (seen.has(t.id)) return;
        seen.add(t.id);
        matches.push(t);
      };
      const numberItems = numberRes.success && numberRes.data ? numberRes.data.items || [] : [];
      const lowerQuery = query.toLowerCase();
      for (const t of numberItems) if ((t.reference || '').toLowerCase() === lowerQuery) push(t);
      for (const m of fuzzySearch(
        query,
        items,
        (t) => `${t.reference || ''} ${t.description || ''}`, searchLimit(args)).slice(0, searchLimit(args))) push(m.item);
      for (const t of numberItems) push(t);
      // Lazy party pass: explicit partyId, or the window found nothing for
      // a named query (the audit case — JE tagged to a party whose name is
      // in neither reference nor description).
      let partyRows: PartyHitRow[] = [];
      let partyPassError: string | null = null;
      if (partyId || (query && matches.length === 0)) {
        try {
          const { guardedQuery } = await import('./reportCommon');
          const res = await guardedQuery(
            `SELECT DISTINCT t.id, t.reference, t.date, t.description, t.total_amount, t.status,
                    (SELECT COUNT(*) FROM journal_entries x WHERE x.transaction_id = t.id)::int AS entry_count
               FROM transactions t
               JOIN journal_entries je ON je.transaction_id = t.id AND je.company_id = t.company_id
               LEFT JOIN customers c ON je.party_type = 'customer' AND je.party_id = c.id AND c.company_id = t.company_id
               LEFT JOIN suppliers s ON je.party_type = 'supplier' AND je.party_id = s.id AND s.company_id = t.company_id
               LEFT JOIN employees e ON je.party_type = 'employee' AND je.party_id = e.id AND e.company_id = t.company_id
              WHERE t.company_id = $1::uuid AND t.deleted_at IS NULL
                AND (($2::uuid IS NOT NULL AND $3::text IS NOT NULL AND je.party_type = $3::text AND je.party_id = $2::uuid)
                     OR ($4::text IS NOT NULL AND (c.name ILIKE $4 OR s.name ILIKE $4 OR e.full_name ILIKE $4 OR t.description ILIKE $4 OR t.reference ILIKE $4)))
              ORDER BY t.date DESC
              LIMIT 20`,
            [ctx.companyId, partyId, partyType, query ? `%${query}%` : null],
          );
          if (res.success && res.rows) {
            partyRows = (res.rows as Array<Record<string, unknown>>).map((r) => ({
              id: String(r.id),
              reference: r.reference as string,
              description: r.description as string,
              date: r.date as string,
              totalAmount: r.total_amount as number,
              status: r.status as PartyHitRow['status'],
              entryCount: Number(r.entry_count) || 0,
            }));
          } else {
            partyPassError = res.error || 'فشل الاستعلام';
          }
        } catch (e) {
          partyPassError = e instanceof Error ? e.message : String(e);
          partyRows = [];
        }
      }
      // An EXPLICIT partyId lookup must never fail silently into the fuzzy
      // window — "no matches" would invite a duplicate JE. A failed query
      // is reported as an error; name-only degradation keeps fuzzy results.
      if (partyId && partyPassError) {
        return { error: `فشل البحث بقيود الطرف: ${partyPassError}` };
      }
      const mappedMatches = matches.map((t) => ({
        id: t.id,
        reference: t.reference,
        description: t.description,
        date: t.date,
        totalAmount: t.totalAmount,
        status: t.status,
        entryCount: t.entries?.length || 0,
      }));
      // Party hits lead (they are the exact, server-matched set), then the
      // fuzzy/number window — deduped by id, party copy wins.
      const mergedRows: PartyHitRow[] = [];
      const mergedSeen = new Set<string>();
      for (const row of [...partyRows, ...mappedMatches]) {
        const key = String(row.id);
        if (mergedSeen.has(key)) continue;
        mergedSeen.add(key);
        mergedRows.push(row);
      }
      const out = mergedRows.slice(0, searchLimit(args));
      return {
        matches: out,
        totalMatches: mergedRows.length, returned: out.length, ...(mergedRows.length > out.length ? { hasMore: true } : {}),
      };
    },
  },
  {
    name: 'search.stock_movements',
    labelAr: 'بحث عن حركة مخزنية',
    descriptionAr: 'يبحث في حركات المخزون حسب اسم المنتج أو النوع ويعيد معرف الحركة (id) وكميتها.',
    permission: 'inventory.view',
    dangerLevel: 'read',
    parameters: searchParam('اسم المنتج أو نوع الحركة (in/out/transfer)'),
    execute: async (args, ctx) => {
      const query = String(args.query || '').trim();
      if (!query) return { error: 'نص البحث مطلوب' };
      // Phase-47: window + server search pass (product name/type ILIKE).
      const [res, serverRes] = await Promise.all([
        inventoryApi.getInventoryTransactionsPaginated(ctx.companyId, 1, 200),
        inventoryApi.getInventoryTransactionsPaginated(ctx.companyId, 1, 200, { search: query }),
      ]);
      if (!res.success || !res.data) return { error: res.error || 'فشل البحث' };
      const items = res.data.items || [];
      // Unified fuzzy (Phase 1), then deep server hits, deduped.
      const matches = appendServerHits(
        fuzzySearch(query, items, (m) => `${m.productName || ''} ${m.type || ''}`, searchLimit(args)).slice(0, searchLimit(args)),
        serverRes.success && serverRes.data ? serverRes.data.items || [] : undefined,
      ).slice(0, searchLimit(args)).map((m) => m.item);
      return {
        matches: matches.map((m) => ({
          id: m.id,
          productName: m.productName,
          type: m.type,
          quantity: m.quantity,
          warehouseName: m.warehouseName,
          date: m.date,
        })),
        totalMatches: matches.length,
      };
    },
  },
  {
    name: 'search.attendance',
    labelAr: 'بحث عن حضور',
    descriptionAr: 'يبحث في سجلات الحضور حسب اسم الموظف أو التاريخ أو حالة الحضور ويعيد معرف السجل (id).',
    permission: 'hr.view',
    dangerLevel: 'read',
    parameters: searchParam('اسم الموظف أو التاريخ (YYYY-MM-DD) أو الحالة (present/absent/late/on_leave)'),
    execute: async (args, ctx) => {
      const query = String(args.query || '').trim();
      if (!query) return { error: 'نص البحث مطلوب' };
      // P2 fix: a date-like token in the query (2026-08-15) selects that
      // month's records — the old code always searched the CURRENT month,
      // so past-date queries silently returned empty despite existing data.
      const { localDateParts } = await import('../engine/dateUtils');
      const dateTok = query.match(/\b(\d{4})-(\d{1,2})-(\d{1,2})\b/);
      // Phase-52: a date token keeps the month-directed fetch; without
      // one, search across ALL months (paginated window + server pass)
      // instead of silently limiting to the current month.
      let items: NonNullable<Awaited<ReturnType<typeof hrApi.getAttendance>>['data']> = [];
      let serverItems: NonNullable<Awaited<ReturnType<typeof hrApi.getAttendance>>['data']> | undefined;
      if (dateTok) {
        const parts = localDateParts(`${dateTok[1]}-${dateTok[2].padStart(2, '0')}-${dateTok[3].padStart(2, '0')}`);
        const now = new Date();
        const month = parts ? parts.month : now.getMonth() + 1;
        const year = parts ? parts.year : now.getFullYear();
        const res = await hrApi.getAttendance(ctx.companyId, month, year);
        if (!res.success || !res.data) return { error: res.error || 'فشل البحث' };
        items = res.data;
      } else {
        const [res, serverRes] = await Promise.all([
          hrApi.getAttendancePaginated(ctx.companyId, 1, FUZZY_FETCH_LIMIT),
          hrApi.getAttendancePaginated(ctx.companyId, 1, FUZZY_FETCH_LIMIT, { search: query }),
        ]);
        if (!res.success || !res.data) return { error: res.error || 'فشل البحث' };
        items = res.data.items || [];
        serverItems = serverRes.success && serverRes.data ? serverRes.data.items || [] : undefined;
      }
      const matches = appendServerHits(
        fuzzySearch(query, items, (a) => `${a.employeeName ?? ''} ${a.date ?? ''} ${a.status ?? ''}`, searchLimit(args)).slice(0, searchLimit(args)),
        serverItems,
      ).slice(0, searchLimit(args));
      return {
        matches: matches.map((m) => ({
          id: m.item.id,
          employeeName: m.item.employeeName,
          date: m.item.date,
          status: m.item.status,
          checkIn: m.item.checkIn,
          checkOut: m.item.checkOut,
        })),
        totalMatches: matches.length,
      };
    },
  },
  {
    name: 'search.leaves',
    labelAr: 'بحث عن إجازة',
    descriptionAr: 'يبحث في طلبات الإجازات حسب اسم الموظف أو نوع الإجازة أو الحالة أو التاريخ ويعيد معرف الطلب (id) وحالته.',
    permission: 'hr.view',
    dangerLevel: 'read',
    parameters: searchParam('اسم الموظف أو نوع الإجازة (annual/sick/emergency/unpaid) أو الحالة أو التاريخ'),
    execute: async (args, ctx) => {
      const query = String(args.query || '').trim();
      if (!query) return { error: 'نص البحث مطلوب' };
      // Phase-47: window + server search pass (employee/type/status/date).
      const [res, serverRes] = await Promise.all([
        hrApi.getLeavesPaginated(ctx.companyId, 1, FUZZY_FETCH_LIMIT),
        hrApi.getLeavesPaginated(ctx.companyId, 1, FUZZY_FETCH_LIMIT, { search: query }),
      ]);
      if (!res.success || !res.data) return { error: res.error || 'فشل البحث' };
      const items = res.data.items || [];
      const matches = appendServerHits(
        fuzzySearch(query, items, (l) => `${l.employeeName ?? ''} ${l.leaveType} ${l.status} ${l.startDate ?? ''} ${l.endDate ?? ''}`, searchLimit(args)).slice(0, searchLimit(args)),
        serverRes.success && serverRes.data ? serverRes.data.items || [] : undefined,
      ).slice(0, searchLimit(args));
      return {
        matches: matches.map((m) => ({
          id: m.item.id,
          employeeName: m.item.employeeName,
          leaveType: m.item.leaveType,
          startDate: m.item.startDate,
          endDate: m.item.endDate,
          days: m.item.days,
          status: m.item.status,
        })),
        totalMatches: matches.length,
      };
    },
  },
  // ─── Settings: Document Sequences ─────────────────────────────────────────
  {
    name: 'search.document_sequences',
    labelAr: 'بحث في تتابع الأرقام',
    descriptionAr: 'يسترجع قائمة تتابعات الأرقام (Document Sequences) المسجلة في النظام (مثل تتابع فواتير المبيعات، المشتريات، السندات). معرفات التتابع مطلوبة لربط الأرقام التلقائية.',
    permission: 'settings.view',
    dangerLevel: 'read',
    parameters: { type: 'object', properties: {}, required: [] },
    execute: async (_args, ctx) => {
      const res = await settingsApi.getDocumentSequences(ctx.companyId);
      if (!res.success || !res.data) return { error: res.error || 'فشل جلب التتابعات' };
      return {
        matches: res.data.map((s) => ({
          id: s.id,
          documentType: s.documentType,
          prefix: s.prefix,
          suffix: s.suffix,
          nextNumber: s.currentNumber + (s.incrementStep || 1),
          isActive: s.isActive,
        })),
        totalMatches: res.data.length,
      };
    },
  },
  // ─── Settings: Product Types ──────────────────────────────────────────────
  {
    name: 'search.product_types',
    labelAr: 'بحث عن تصنيف منتجات',
    descriptionAr: 'يبحث في تصنيفات المنتجات (Product Types) ويعيد المعرف والاسم. استخدم هذا قبل إنشاء منتج لربطه بالتصنيف المناسب.',
    permission: 'inventory.view',
    dangerLevel: 'read',
    parameters: searchParam('اسم التصنيف (عربي أو إنجليزي)'),
    execute: async (args, ctx) => {
      const query = String(args.query || '').trim();
      const res = await settingsApi.getProductTypes(ctx.companyId);
      if (!res.success || !res.data) return { error: res.error || 'فشل جلب التصنيفات' };
      // Unified fuzzy (Phase 1).
      const matches = (!query
        ? res.data.slice(0, searchLimit(args)).map((item) => ({ item, score: 1 }))
        : fuzzySearch(query, res.data, (t) => `${t.nameAr || ''} ${t.nameEn || ''}`, searchLimit(args))).slice(0, searchLimit(args));
      return {
        matches: matches.map((m) => ({ id: m.item.id, nameAr: m.item.nameAr, nameEn: m.item.nameEn, code: m.item.code, isActive: m.item.isActive })),
        totalMatches: matches.length,
      };
    },
  },
  // ─── Settings: Units ──────────────────────────────────────────────────────
  {
    name: 'search.units',
    labelAr: 'بحث عن وحدة قياس',
    descriptionAr: 'يبحث في وحدات القياس (Units) ويعيد المعرف والاسم. استخدم قبل إنشاء منتج لاختيار الوحدة المناسبة.',
    permission: 'inventory.view',
    dangerLevel: 'read',
    parameters: searchParam('اسم الوحدة (عربي أو إنجليزي)'),
    execute: async (args, ctx) => {
      const query = String(args.query || '').trim();
      const res = await settingsApi.getUnits(ctx.companyId);
      if (!res.success || !res.data) return { error: res.error || 'فشل جلب الوحدات' };
      // Unified fuzzy (Phase 1).
      const matches = (!query
        ? res.data.slice(0, searchLimit(args)).map((item) => ({ item, score: 1 }))
        : fuzzySearch(query, res.data, (u) => `${u.nameAr || ''} ${u.nameEn || ''}`, searchLimit(args))).slice(0, searchLimit(args));
      return {
        matches: matches.map((m) => ({ id: m.item.id, nameAr: m.item.nameAr, nameEn: m.item.nameEn, code: m.item.code, conversionFactor: m.item.conversionFactor, isActive: m.item.isActive })),
        totalMatches: matches.length,
      };
    },
  },
  // ─── Settings: Cash Boxes ─────────────────────────────────────────────────
  {
    name: 'search.cash_boxes',
    labelAr: 'بحث عن خزنة/صندوق',
    descriptionAr: 'يبحث في الخزائن والصناديق النقدية ويعيد المعرف والرصيد. استخدم قبل إنشاء سند قبض/صرف نقدي.',
    permission: 'accounting.view',
    dangerLevel: 'read',
    parameters: searchParam('اسم الخزنة'),
    execute: async (args, ctx) => {
      const query = String(args.query || '').trim();
      const res = await settingsApi.getCashBoxes(ctx.companyId);
      if (!res.success || !res.data) return { error: res.error || 'فشل جلب الخزائن' };
      const matches = query
        ? fuzzySearch(query, res.data, (b) => `${b.name ?? ''} ${b.code ?? ''}`, searchLimit(args))
        : res.data.slice(0, searchLimit(args)).map((item) => ({ item, score: 1 }));
      return {
        matches: matches.map((m) => ({ id: m.item.id, name: m.item.name, code: m.item.code, currentBalance: m.item.currentBalance, isActive: m.item.isActive })),
        totalMatches: matches.length,
      };
    },
  },
  // ─── Settings: Cost Centers ───────────────────────────────────────────────
  {
    name: 'search.cost_centers',
    labelAr: 'بحث عن مركز تكلفة',
    descriptionAr: 'يبحث في مراكز التكلفة ويعيد المعرف والاسم. استخدم قبل إنشاء قيد محاسبي لربطه بمركز التكلفة.',
    permission: 'accounting.view',
    dangerLevel: 'read',
    parameters: searchParam('اسم مركز التكلفة (عربي أو إنجليزي)'),
    execute: async (args, ctx) => {
      const query = String(args.query || '').trim();
      const res = await settingsApi.getCostCenters(ctx.companyId);
      if (!res.success || !res.data) return { error: res.error || 'فشل جلب مراكز التكلفة' };
      // Unified fuzzy (Phase 1).
      const matches = (!query
        ? res.data.slice(0, searchLimit(args)).map((item) => ({ item, score: 1 }))
        : fuzzySearch(query, res.data, (c) => `${c.nameAr || ''} ${c.nameEn || ''}`, searchLimit(args))).slice(0, searchLimit(args));
      return {
        matches: matches.map((m) => ({ id: m.item.id, nameAr: m.item.nameAr, nameEn: m.item.nameEn, code: m.item.code, type: m.item.type, isActive: m.item.isActive })),
        totalMatches: matches.length,
      };
    },
  },
  // ─── HR: Payroll Runs ────────────────────────────────────────────────────
  {
    name: 'search.payroll_runs',
    labelAr: 'بحث في مسيرات الرواتب',
    descriptionAr: 'يبحث في مسيرات الرواتب ويعيد معرف المسير (id) وحالته وشهره وسنته.',
    permission: 'hr.view',
    dangerLevel: 'read',
    parameters: searchParam('شهر (1-12) أو سنة أو الحالة (draft/posted)'),
    execute: async (args, ctx) => {
      const query = String(args.query || '').trim().toLowerCase();
      // Phase-47: extract month/year numbers BEFORE fetching so the
      // server-side month/year equality pass can run in parallel —
      // runs older than the window are findable by "شهر 9 2024".
      const latin = toLatinDigits(query);
      const nums = [...latin.matchAll(/\d+/g)].map((m) => Number(m[0]));
      const monthFilter = nums.find((n) => n >= 1 && n <= 12);
      const yearFilter = nums.find((n) => n > 31);
      const [res, serverRes] = await Promise.all([
        hrApi.getPayrollRunsPaginated(ctx.companyId, 1, FUZZY_FETCH_LIMIT),
        monthFilter !== undefined || yearFilter !== undefined
          ? hrApi.getPayrollRunsPaginated(ctx.companyId, 1, FUZZY_FETCH_LIMIT, { month: monthFilter, year: yearFilter })
          : Promise.resolve({ success: true as const, data: null }),
      ]);
      if (!res.success || !res.data) return { error: res.error || 'فشل البحث' };
      const items = res.data.items || [];
      // Declared BEFORE toRow: the browse path calls toRow with an empty query,
      // and a `const` declared later in the same scope is a TDZ ReferenceError.
      const monthNames = ['يناير', 'فبراير', 'مارس', 'أبريل', 'مايو', 'يونيو', 'يوليو', 'أغسطس', 'سبتمبر', 'أكتوبر', 'نوفمبر', 'ديسمبر'];
      const toRow = (r: (typeof items)[number]) => ({
        id: r.id,
        title: `${monthNames[(r.month - 1) % 12] || r.month} ${r.year}`,
        month: r.month,
        year: r.year,
        totalAmount: r.totalAmount,
        status: r.status,
      });
      if (!query) {
        const head = items.slice(0, searchLimit(args)).map(toRow);
        return { matches: head, totalMatches: head.length, suggestion: browseHint('مسيرات الرواتب') };
      }
      // Live 2026-10-02: "شهر 9" matched nothing — extract month/year
      // NUMBERS from prose (Arabic-Indic included) and compare numerically
      // instead of substring-matching the whole sentence. Server
      // month/year hits (exact equality) rank first, then window matches.
      const seen = new Set<string>();
      const merged: typeof items = [];
      const pushRun = (r: (typeof items)[number]) => {
        if (seen.has(r.id)) return;
        seen.add(r.id);
        merged.push(r);
      };
      const serverItems = serverRes.success && serverRes.data ? serverRes.data.items || [] : [];
      for (const r of serverItems) pushRun(r);
      for (const r of items) {
        if (
          nums.some((n) => n === r.month || n === r.year) ||
          String(r.month).includes(query) ||
          String(r.year).includes(query) ||
          r.status.toLowerCase().includes(query)
        ) pushRun(r);
      }
      const matches = merged.slice(0, searchLimit(args));
      return {
        matches: matches.map((r) => ({
          id: r.id,
          title: `${monthNames[(r.month - 1) % 12] || r.month} ${r.year}`,
          month: r.month,
          year: r.year,
          totalAmount: r.totalAmount,
          status: r.status,
        })),
        totalMatches: matches.length,
        ...(matches.length === 0
          ? { suggestion: 'لا توجد مسيرات مطابقة — جرّب "شهر 9" أو "2026" أو الحالة (draft/posted)، أو أنشئ مسيراً عبر hr.generate_payroll_run' }
          : {}),
      };
    },
  },
  // ─── HR: End of Service ──────────────────────────────────────────────────
  {
    name: 'search.end_of_services',
    labelAr: 'بحث في نهاية الخدمة',
    descriptionAr: 'يبحث في حسابات نهاية الخدمة ويعيد معرف الحساب (id) وحالته واسم الموظف.',
    permission: 'hr.view',
    dangerLevel: 'read',
    parameters: searchParam('اسم الموظف أو الحالة (draft/approved/paid)'),
    execute: async (args, ctx) => {
      const query = String(args.query || '').trim();
      if (!query) return { error: 'نص البحث مطلوب' };
      // Phase-47: window widened 20 → 200 + server search pass.
      const [res, serverRes] = await Promise.all([
        hrApi.getEndOfServicesPaginated(ctx.companyId, 1, FUZZY_FETCH_LIMIT),
        hrApi.getEndOfServicesPaginated(ctx.companyId, 1, FUZZY_FETCH_LIMIT, { search: query }),
      ]);
      if (!res.success || !res.data) return { error: res.error || 'فشل البحث' };
      const items = res.data.items || [];
      // Unified fuzzy (Phase 1), then deep server hits, deduped.
      const matches = appendServerHits(
        fuzzySearch(query, items, (e) => `${e.employeeName || ''} ${e.status || ''}`, searchLimit(args)).slice(0, searchLimit(args)),
        serverRes.success && serverRes.data ? serverRes.data.items || [] : undefined,
      ).slice(0, searchLimit(args));
      return {
        matches: matches.map((m) => ({
          id: m.item.id,
          employeeName: m.item.employeeName,
          terminationDate: m.item.terminationDate,
          serviceYears: m.item.serviceYears,
          eosAmount: m.item.eosAmount,
          status: m.item.status,
        })),
        totalMatches: matches.length,
      };
    },
  },
  // ─── Inventory: Stock Adjustments ─────────────────────────────────────────
  {
    name: 'search.stock_adjustments',
    labelAr: 'بحث في تسويات المخزون',
    descriptionAr: 'يبحث في تسويات المخزون ويعيد معرف التسوية (id) والمنتج والمستودع والفرق والحالة.',
    permission: 'inventory.view',
    dangerLevel: 'read',
    parameters: searchParam('اسم المنتج أو المستودع أو الحالة (draft/approved/posted)'),
    execute: async (args, ctx) => {
      const query = String(args.query || '').trim();
      // Phase-48: paginated window + server search pass instead of the
      // old full-table getStockAdjustments fetch; empty query browses.
      const [res, serverRes] = await Promise.all([
        inventoryApi.getStockAdjustmentsPaginated(ctx.companyId, 1, FUZZY_FETCH_LIMIT),
        query
          ? inventoryApi.getStockAdjustmentsPaginated(ctx.companyId, 1, FUZZY_FETCH_LIMIT, { search: query })
          : Promise.resolve({ success: true as const, data: null }),
      ]);
      if (!res.success || !res.data) return { error: res.error || 'فشل البحث' };
      const adjItems = res.data.items || [];
      if (!query) {
        const head = adjItems.slice(0, searchLimit(args));
        return {
          matches: head.map((a) => ({
            id: a.id,
            title: a.productName,
            date: a.date,
            systemQty: a.systemQty,
            actualQty: a.actualQty,
            difference: a.difference,
            status: a.status,
          })),
          totalMatches: head.length,
          suggestion: browseHint('تسويات المخزون'),
        };
      }
      // Unified fuzzy (Phase 1), then deep server hits, deduped.
      const matches = appendServerHits(
        fuzzySearch(query, adjItems, (a) => `${a.productName || ''} ${a.warehouseName || ''} ${a.status || ''}`, searchLimit(args)).slice(0, searchLimit(args)),
        serverRes.success && serverRes.data ? serverRes.data.items || [] : undefined,
      ).slice(0, searchLimit(args));
      return {
        matches: matches.map((m) => ({
          id: m.item.id,
          title: m.item.productName,
          date: m.item.date,
          systemQty: m.item.systemQty,
          actualQty: m.item.actualQty,
          difference: m.item.difference,
          status: m.item.status,
        })),
        totalMatches: matches.length,
      };
    },
  },
  // ─── Inventory: Stock Transfers ───────────────────────────────────────────
  {
    name: 'search.stock_transfers',
    labelAr: 'بحث في التحويلات المخزنية',
    descriptionAr: 'يبحث في تحويلات المخازن ويعيد معرف التحويل (id) والمستودع المصدر والهدف والحالة.',
    permission: 'inventory.view',
    dangerLevel: 'read',
    parameters: searchParam('المستودع المصدر أو الهدف أو الحالة (draft/approved/posted)'),
    execute: async (args, ctx) => {
      const query = String(args.query || '').trim();
      // Phase-48: paginated window + server search pass instead of the
      // old full-table getStockTransfers fetch; empty query browses.
      const [res, serverRes] = await Promise.all([
        inventoryApi.getStockTransfersPaginated(ctx.companyId, 1, FUZZY_FETCH_LIMIT),
        query
          ? inventoryApi.getStockTransfersPaginated(ctx.companyId, 1, FUZZY_FETCH_LIMIT, { search: query })
          : Promise.resolve({ success: true as const, data: null }),
      ]);
      if (!res.success || !res.data) return { error: res.error || 'فشل البحث' };
      const trItems = res.data.items || [];
      if (!query) {
        const head = trItems.slice(0, searchLimit(args));
        return {
          matches: head.map((t) => ({
            id: t.id,
            title: `${t.fromWarehouseName || '?'} ← ${t.toWarehouseName || '?'}`,
            reference: t.reference,
            totalQuantity: t.totalQuantity,
            date: t.date,
            status: t.status,
          })),
          totalMatches: head.length,
          suggestion: browseHint('التحويلات المخزنية'),
        };
      }
      // Unified fuzzy (Phase 1), then deep server hits, deduped.
      const matches = appendServerHits(
        fuzzySearch(query, trItems, (t) => `${t.fromWarehouseName || ''} ${t.toWarehouseName || ''} ${t.status || ''} ${t.reference || ''} ${t.transferNumber || ''}`, searchLimit(args)).slice(0, searchLimit(args)),
        serverRes.success && serverRes.data ? serverRes.data.items || [] : undefined,
      ).slice(0, searchLimit(args));
      return {
        matches: matches.map((m) => ({
          id: m.item.id,
          title: `${m.item.fromWarehouseName || '?'} ← ${m.item.toWarehouseName || '?'}`,
          reference: m.item.reference,
          totalQuantity: m.item.totalQuantity,
          date: m.item.date,
          status: m.item.status,
        })),
        totalMatches: matches.length,
      };
    },
  },
  // ─── Inventory: Product Categories ────────────────────────────────────────
  {
    name: 'search.categories',
    labelAr: 'بحث في تصنيفات المنتجات',
    descriptionAr: 'يبحث في تصنيفات المنتجات ويعيد معرف التصنيف (id) واسمه.',
    permission: 'inventory.view',
    dangerLevel: 'read',
    parameters: searchParam('اسم التصنيف'),
    execute: async (args, ctx) => {
      const query = String(args.query || '').trim();
      if (!query) return { error: 'نص البحث مطلوب' };
      const res = await inventoryApi.getCategories(ctx.companyId);
      if (!res.success || !res.data) return { error: res.error || 'فشل البحث' };
      // Unified fuzzy (Phase 1).
      const matches = fuzzySearch(query, res.data, (c) => c.name, searchLimit(args)).slice(0, searchLimit(args));
      return {
        matches: matches.map((m) => ({
          id: m.item.id,
          title: m.item.name,
          parentId: m.item.parentId,
        })),
        totalMatches: matches.length,
      };
    },
  },
  // ─── Settings: Branches (read gap closed 2026-11-07) ─────────────────────
  {
    name: 'search.branches',
    labelAr: 'بحث في الفروع',
    descriptionAr: 'يبحث في فروع الشركة ويعيد معرف الفرع (id) واسمه. استخدمه قبل أي عملية تحتاج معرف فرع.',
    permission: 'settings.view',
    dangerLevel: 'read',
    parameters: searchParam('اسم الفرع'),
    execute: async (args, ctx) => {
      const query = String(args.query || '').trim();
      const { guardedQuery } = await import('./reportCommon');
      const res = await guardedQuery('SELECT id, name_ar AS nameAr, name_en AS nameEn, code, is_active AS isActive FROM branches WHERE company_id = $1::uuid', [ctx.companyId]);
      if (!res.success || !res.rows) return { error: res.error || 'فشل جلب الفروع' };
      const rows = res.rows as Array<{ id: string; nameAr?: string | null; nameEn?: string | null; code?: string | null; isActive?: boolean }>;
      const matches = (!query
        ? rows.slice(0, searchLimit(args)).map((item) => ({ item, score: 1 }))
        : fuzzySearch(query, rows, (b) => `${b.nameAr || ''} ${b.nameEn || ''}`, searchLimit(args)).slice(0, searchLimit(args)));
      return {
        matches: matches.map((m) => ({ id: m.item.id, nameAr: m.item.nameAr, nameEn: m.item.nameEn, code: m.item.code, isActive: m.item.isActive })),
        totalMatches: matches.length,
      };
    },
  },
  // ─── Settings: Currencies (read gap closed 2026-11-07) ───────────────────
  {
    name: 'search.currencies',
    labelAr: 'بحث في العملات',
    descriptionAr: 'يبحث في عملات الشركة ويعيد معرف العملة ورمزها وسعر الصرف. استخدمه للفواتير متعددة العملات.',
    permission: 'settings.view',
    dangerLevel: 'read',
    parameters: searchParam('رمز العملة (YER/USD/SAR) أو اسمها'),
    execute: async (args, ctx) => {
      const query = String(args.query || '').trim();
      const { guardedQuery } = await import('./reportCommon');
      const res = await guardedQuery('SELECT id, code, name_ar AS nameAr, name_en AS nameEn, rate FROM currencies WHERE company_id = $1::uuid', [ctx.companyId]);
      if (!res.success || !res.rows) return { error: res.error || 'فشل جلب العملات' };
      const rows = res.rows as Array<{ id: string; code?: string | null; nameAr?: string | null; nameEn?: string | null; rate?: unknown }>;
      const matches = (!query
        ? rows.slice(0, searchLimit(args)).map((item) => ({ item, score: 1 }))
        : fuzzySearch(query, rows, (c) => `${c.code || ''} ${c.nameAr || ''}`, searchLimit(args)).slice(0, searchLimit(args)));
      return {
        matches: matches.map((m) => ({ id: m.item.id, code: m.item.code, nameAr: m.item.nameAr, nameEn: m.item.nameEn, rate: Number(m.item.rate ?? 1) })),
        totalMatches: matches.length,
      };
    },
  },
  // ─── HR: Departments (moved from hrTools.ts — canonical search home) ─────
  {
    name: 'search.departments',
    labelAr: 'البحث في الأقسام',
    descriptionAr: 'يبحث في أقسام الشركة بالاسم أو اسم المدير — يرجع المعرف وعدد الموظفين المرتبطين. استخدمه قبل أي عملية على قسم.',
    permission: 'hr.view',
    dangerLevel: 'read',
    parameters: {
      type: 'object',
      properties: { query: { type: 'string', description: 'اسم القسم أو المدير (نص حر)' }, limit: { type: 'number', description: 'أقصى عدد نتائج (افتراضي 8، أقصى 100)' } },
      required: ['query'],
    },
    execute: async (args, ctx) => {
      const query = typeof args.query === 'string' ? args.query.trim() : '';
      const res = await hrApi.getDepartments(ctx.companyId);
      if (!res.success || !res.data) return { error: res.error || 'فشل جلب الأقسام' };
      if (!query) {
        return {
          departments: (res.data as unknown[]).slice(0, searchLimit(args)),
          suggestion: browseHint('الأقسام'),
        };
      }
      const matches = fuzzySearch(query, res.data, (d) => `${d.name} ${d.managerName ?? ''}`, searchLimit(args));
      if (matches.length === 0) {
        return { departments: [], note: 'لا توجد أقسام مطابقة — جرّب اسماً أدق أو أضف القسم عبر hr.create_department' };
      }
      return {
        departments: matches.map((m) => ({ id: m.item.id, name: m.item.name, managerName: m.item.managerName, employeeCount: m.item.employeeCount })),
      };
    },
  },
  // ─── Fixed Assets (moved from fixedAssetTools.ts — canonical search home) ──
  {
    name: 'search.fixed_assets',
    labelAr: 'بحث عن أصل ثابت',
    descriptionAr: 'يبحث في الأصول الثابتة بالاسم أو الرمز ويعيد معرفها (id) وقيمتها الدفترية وحالتها. استخدمه قبل الاستبعاد أو الإهلاك.',
    permission: 'accounting.view',
    dangerLevel: 'read',
    parameters: {
      type: 'object',
      properties: { query: { type: 'string', description: 'اسم الأصل أو رمزه (فارغ = تصفح الأحدث)' }, limit: { type: 'number', description: 'أقصى عدد نتائج (افتراضي 8، أقصى 100)' } },
    },
    execute: async (args, ctx) => {
      const query = typeof args.query === 'string' ? args.query.trim() : '';
      const res = await fixedAssetsApi.getFixedAssets(ctx.companyId);
      if (!res.success || !res.data) return { error: res.error || 'فشل جلب الأصول الثابتة' };
      const list = res.data;
      const toRow = (a: (typeof list)[number]) => ({ id: a.id, code: a.code, name: a.nameAr, category: a.category, cost: a.cost, netBookValue: a.netBookValue, status: a.status });
      if (!query) {
        const head = list.slice(0, searchLimit(args)).map(toRow);
        return { matches: head, totalMatches: head.length, suggestion: browseHint('الأصول الثابتة') };
      }
      const matches = fuzzySearch(query, list, (a) => `${a.nameAr ?? ''} ${a.code ?? ''}`, searchLimit(args)).slice(0, searchLimit(args));
      return { matches: matches.map((m) => toRow(m.item)), totalMatches: matches.length };
    },
  },
];

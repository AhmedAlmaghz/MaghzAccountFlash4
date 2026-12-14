import { parseFlexibleNumber } from '../../engine/argNormalizers';
import { coreApi } from '@/modules/core/api';
import { guardedQuery } from '../reportCommon';
import { salesApi } from '@/modules/sales/api';
import { purchasesApi } from '@/modules/purchases/api';
import { useAppStore } from '@/core/store';

/**
 * Shared helpers for ALL write-tool domains (Phase 77 split). Extracted
 * verbatim from the former monolithic writeTools.ts — one source of truth
 * for parsing, VAT lookup, line validation and confirmation summaries.
 */

export function num(v: unknown): number {
  // Flexible parsing: Arabic-Indic digits, thousands separators, currency words
  return parseFlexibleNumber(v) ?? 0;
}

export function str(v: unknown): string | undefined {
  return typeof v === 'string' && v.trim() ? v.trim() : undefined;
}

/** Strict UUID shape — PG rejects anything else with "Invalid input". */
export function isUuid(v: string): boolean {
  return /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/.test(v);
}

/**
 * Accept an invoice UUID OR its human number (INV-0001 / PINV-0002…).
 * Live session 2026-10-02: the model posted "فاتورة الشجاع" by passing a
 * name/number where a UUID was required → "id: Invalid input" ×4. Resolving
 * the number here turns that whole failure class into success; a truly
 * unknown value still fails loudly with guidance instead of a PG error.
 */
export async function resolveInvoiceId(
  companyId: string,
  kind: 'sales' | 'purchases',
  idOrNumber: string,
): Promise<{ id?: string; error?: string }> {
  const v = idOrNumber.trim();
  if (!v) return { error: 'invoiceId مطلوب' };
  if (isUuid(v)) return { id: v };
  const api = kind === 'sales' ? salesApi : purchasesApi;
  const res = await api.getInvoicesPaginated(companyId, 1, 50, { invoiceNumber: v });
  const items = res.success && res.data ? res.data.items : [];
  // The server filter is ILIKE-substring ('INV-0001' also matches
  // 'INV-00010'): posting the first partial hit could post the WRONG
  // invoice — a financial integrity hole. Exact number match only.
  const exact = items.find(
    (it) => String(it.invoiceNumber || '').trim().toLowerCase() === v.toLowerCase(),
  );
  if (exact) return { id: exact.id };
  if (items.length > 0) {
    const nums = items
      .slice(0, 5)
      .map((it) => String(it.invoiceNumber || ''))
      .filter(Boolean)
      .join('، ');
    return {
      error: `"${v}" ليس رقم فاتورة كاملاً — المرشحات الجزئية: ${nums}. مرّر المعرف (id) الدقيق من نتيجة البحث.`,
    };
  }
  return {
    error: `لم تُعثر على فاتورة برقم "${v}" — مرّر معرف الفاتورة (id) من نتيجة البحث أو الإنشاء، لا الاسم ولا رقماً تخمينياً`,
  };
}

import { roundMoney, getCompanyDecimalPlaces } from '@/core/utils/locale';

/**
 * Rounds a monetary value to the company's decimal places (0 allowed).
 * Kept under the historic `round2` name so all existing money call sites
 * inherit company precision with no call-site changes; the default is 2.
 */
const round2 = (v: number) => roundMoney(v);
export { round2 };

/**
 * Rich confirmation summary for document tools: line count + estimated
 * pre-VAT total, so the approval card shows real substance the user can
 * verify before consenting. Lines that carry an explicit unit (unitName or
 * unitId the enrichment resolves) are listed with their unit so the user
 * never approves a blind factor ("كرتون (×12)" instead of a mystery ×12).
 */
export function summarizeDocLines(label: string, lines: unknown): string {
  const arr = Array.isArray(lines) ? (lines as Array<Record<string, unknown>>) : [];
  // Estimated pre-VAT total must match execution: flexible number parsing
  // (Arabic digits, thousands separators, currency words) + sanitized args,
  // rounded to company precision. Never `Number(...)||0` which silently
  // zeroes "1,000"/"١٠٠٠" while execution books 1000.
  const total = round2(
    arr.reduce(
      (s, l) =>
        s +
        (num(l?.quantity) || 0) * (num(l?.unitPrice) || 0),
      0,
    ),
  );
  const dp = getCompanyDecimalPlaces();
  const totalStr = new Intl.NumberFormat('ar-YE', { minimumFractionDigits: dp, maximumFractionDigits: dp }).format(total);
  // Approval cards must show the COMPANY currency — the old hardcoded "ر.ي"
  // mislabeled every USD/SAR/AED invoice the agent proposed.
  const currencyCode = useAppStore.getState().activeCompany?.currency || 'YER';
  const unitBits: string[] = [];
  for (const l of arr) {
    const un = l?.unitName || l?.unitId;
    if (un) unitBits.push(`${num(l?.quantity) || 0} × ${String(un)}`);
    if (unitBits.length >= 3) break;
  }
  const unitNote = unitBits.length > 0 ? ` — الوحدات: ${unitBits.join('، ')}` : '';
  return `${label} — ${arr.length} أصناف — الإجمالي قبل الضريبة ≈ ${totalStr} ${currencyCode}${unitNote}`;
}

/**
 * Async confirmation summary for document tools that MUST match execution,
 * not a rough pre-VAT estimate. Mirrors the invoice forms + API arithmetic
 * exactly:
 *   subtotal = Σ(quantity × unitPrice)                                  [chosen unit]
 *   headerDisc = computeHeaderDiscount(subtotal, args, showDiscount)    [percent wins, capped]
 *   netSubtotal = round2(subtotal − headerDisc)
 *   vatRate = showVat ? vatRate : 0   (vatUnset ⇒ 0 + flag, never invented 15%)
 *   vatAmount = round2(netSubtotal × vatRate / 100)
 *   totalAmount = round2(netSubtotal + vatAmount)
 *   baseCurrencyAmount = round2(totalAmount × exchangeRate)             [company base]
 * Units are resolved via resolveLineUnits (unitFactor + baseQuantity + unitName)
 * and material priceMismatchNote is surfaced. Lines that cannot be validated
 * still render raw + the reason; execution re-checks. With no companyId it
 * degrades to the synchronous summarizeDocLines pre-VAT estimate.
 */
export async function summarizeDocLinesAsync(
  label: string,
  lines: unknown,
  opts: {
    companyId?: string;
    mode?: 'sale' | 'purchase';
    args?: Record<string, unknown>;
    currencyCode?: string;
    exchangeRate?: number;
    baseCurrency?: string;
  } = {},
): Promise<string> {
  const arr = Array.isArray(lines) ? (lines as Array<Record<string, unknown>>) : [];
  const dp = getCompanyDecimalPlaces();
  const fmt = (n: number) =>
    new Intl.NumberFormat('ar-YE', { minimumFractionDigits: dp, maximumFractionDigits: dp }).format(round2(n));
  const baseCurrency = opts.baseCurrency ?? useAppStore.getState().activeCompany?.currency ?? 'YER';
  const currencyCode = opts.currencyCode ?? baseCurrency;
  const args = opts.args ?? {};
  const mode = opts.mode ?? 'sale';
  const companyId = opts.companyId;

  const parsed = parseLines(lines);
  const rawTotal = round2(arr.reduce((s, l) => s + (num(l?.quantity) || 0) * (num(l?.unitPrice) || 0), 0));

  // No tenant context ⇒ cannot read settings/units ⇒ synchronous pre-VAT estimate.
  if (!companyId || 'error' in parsed) {
    const unitBits: string[] = [];
    for (const l of arr) {
      const un = l?.unitName || l?.unitId;
      if (un) unitBits.push(`${num(l?.quantity) || 0} × ${String(un)}`);
      if (unitBits.length >= 3) break;
    }
    const unitNote = unitBits.length > 0 ? ` — الوحدات: ${unitBits.join('، ')}` : '';
    const problem = 'error' in parsed ? ` — ${parsed.error}` : '';
    return `${label} — ${arr.length} أصناف — الإجمالي قبل الضريبة ≈ ${fmt(rawTotal)} ${currencyCode}${unitNote}${problem}`;
  }

  const fallbackTax: InvoiceTaxConfig = { vatRate: 0, showVat: true, showDiscount: true, vatUnset: true };
  const [tax, resolved] = await Promise.all([
    getInvoiceTaxConfig(companyId).catch(() => fallbackTax),
    resolveLineUnits(companyId, mode, parsed).catch(
      () => ({ error: 'تعذّر تحديد وحدات الصنف — سيُعاد الفحص عند التنفيذ' }) as { error: string },
    ),
  ]);

  // Card/execution parity: fill unspecified prices from the party's last
  // transacted price (then catalog/card defaults) exactly as execution
  // will — the approval card must show the real totals.
  const resolvedPriced = Array.isArray(resolved)
    ? await applyPartyLastPrices(
        companyId,
        mode,
        resolved,
        mode === 'sale' ? str(args.customerId) : str(args.supplierId),
        { currencyCode: opts.currencyCode ?? null, exchangeRate: opts.exchangeRate ?? num(args.exchangeRate) },
      ).catch(() => resolved)
    : resolved;
  const totalLines = Array.isArray(resolvedPriced) ? resolvedPriced : parsed;
  const subtotal = round2(totalLines.reduce((s, l) => s + (num(l?.quantity) || 0) * (num(l?.unitPrice) || 0), 0));
  const { headerDisc, discountSkipped } = computeHeaderDiscount(subtotal, args, tax.showDiscount);
  const netSubtotal = round2(subtotal - headerDisc);
  const vatRate = tax.showVat ? tax.vatRate : 0;
  const vatAmount = round2((netSubtotal * vatRate) / 100);
  const totalAmount = round2(netSubtotal + vatAmount);
  const exchangeRate = num(opts.exchangeRate ?? args.exchangeRate) || 1;
  const baseCurrencyAmount = round2(totalAmount * exchangeRate);

  const unitBits: string[] = [];
  const notes: string[] = [];
  if (Array.isArray(resolvedPriced)) {
    for (const r of resolvedPriced) {
      const un = r.unitName || r.unitId;
      if (un) unitBits.push(`${num(r.quantity) || 0} × ${String(un)}`);
      if (r.unitFactor && r.unitFactor !== 1) unitBits.push(`×${r.unitFactor}→${round2(r.baseQuantity)}`);
      if (r.priceMismatchNote) notes.push(r.priceMismatchNote);
      if (r.priceNote) notes.push(r.priceNote);
      if (unitBits.length >= 3) break;
    }
  } else {
    notes.push((resolvedPriced as { error: string }).error);
  }
  const unitNote = unitBits.length > 0 ? ` — الوحدات: ${unitBits.join('، ')}` : '';
  if (tax.vatUnset) notes.push('الضريبة غير معروفة — سيُطلب التأكيد');
  if (!tax.showVat) notes.push('الضريبة معطلة في الإعدادات');
  if (discountSkipped) notes.push('الخصم معطل في الإعدادات');
  const note = notes.length > 0 ? ` — ${notes.slice(0, 3).join(' — ')}` : '';
  const discountBit = headerDisc > 0 ? ` − خصم ${fmt(headerDisc)}` : '';
  const vatBit = vatAmount > 0 ? ` + ${vatRate}% ضريبة ${fmt(vatAmount)}` : '';
  const baseBit =
    currencyCode !== baseCurrency || exchangeRate !== 1
      ? ` (المعادل ${fmt(baseCurrencyAmount)} ${baseCurrency} @${exchangeRate})`
      : '';

  return `${label} — ${totalLines.length} أصناف — المجموع الفرعي ${fmt(subtotal)}${discountBit}${vatBit} = ${fmt(totalAmount)} ${currencyCode}${baseBit}${unitNote}${note}`;
}

/**
 * Fetch the company VAT rate — unified single source of truth.
 * Country profile (settings.tax.country_code) wins; legacy vat_settings is
 * fallback only when no country is configured. 0% (YE) is a valid rate and
 * must NOT be treated as unset (the old `rate > 0 ? rate : null` booked
 * phantom 15% for Yemen).
 * Returns null when settings are unreadable — callers must book zero VAT
 * and flag vatUnset so the model asks instead of inventing a rate.
 */
export async function getVatRate(companyId: string): Promise<number | null> {
  // 1) Country-driven rate (FIN-3 unified) — via the guarded SELECT-only
  // path (same allow-list gate every other AI read uses).
  try {
    const taxRes = await guardedQuery(
      `SELECT value FROM settings WHERE company_id = $1 AND key = 'tax.country_code' LIMIT 1`,
      [companyId]
    );
    const taxRows = (taxRes.success ? (taxRes.rows as Array<{ value?: unknown }> | undefined) : undefined) ?? [];
    const rawCC = taxRows[0]?.value ? String(taxRows[0].value).trim().toUpperCase() : '';
    if (rawCC) {
      const { getCountryProfile } = await import('@/modules/tax/registry');
      const profile = getCountryProfile(rawCC);
      // Convert 0.15 -> 15, 0 -> 0, keep 2 decimals
      return Math.round(profile.vat.standard * 100 * 100) / 100;
    }
  } catch {
    /* ignore, fallback below */
  }
  // 2) Legacy fallback: first active vat_settings row
  const res = await coreApi.getVatSettings(companyId);
  if (!res.success || !res.data) return null;
  const rate = num((res.data as unknown as Record<string, unknown>).vatRate ?? (res.data as unknown as Record<string, unknown>).rate);
  return Number.isFinite(rate) ? rate : null;
}

export interface InvoiceTaxConfig {
  /** Effective VAT rate — 0 when the company disabled VAT on invoices OR when settings are unreadable. */
  vatRate: number;
  /** Mirrors settings `invoice.showVat` (default true). */
  showVat: boolean;
  /** Mirrors settings `invoice.showDiscount` (default true). */
  showDiscount: boolean;
  /**
   * True when the VAT rate could NOT be read from settings. The tool layer
   * then books NO VAT (never the old silent 15% fallback — the system
   * prompt explicitly forbids assuming 15%) and the engine omits the rate
   * from live context so the model must ask the user instead.
   */
  vatUnset: boolean;
}

/**
 * Invoice tax/display configuration for ONE company — the same flags the
 * invoice forms obey (`settings.invoice.showVat/showDiscount`, default
 * visible). Document tools MUST go through this instead of getVatRate
 * alone, otherwise the agent books VAT the company switched off.
 */
export async function getInvoiceTaxConfig(companyId: string): Promise<InvoiceTaxConfig> {
  let showVat = true;
  let showDiscount = true;
  let settingsUnread = false;
  try {
    const res = await guardedQuery(
      `SELECT key, value FROM settings WHERE company_id = $1 AND key IN ('invoice.showVat', 'invoice.showDiscount')`,
      [companyId],
    );
    const flagRows = res.success ? (res.rows as Array<{ key: string; value: string }> | undefined) : undefined;
    if (flagRows) {
      for (const row of flagRows) {
        if (row.key === 'invoice.showVat') showVat = row.value === 'true';
        if (row.key === 'invoice.showDiscount') showDiscount = row.value === 'true';
      }
    } else {
      settingsUnread = true;
    }
  } catch {
    // unreadable settings — fall back to visible (previous behavior), but
    // flag it so the VAT rate is never invented downstream.
    settingsUnread = true;
  }
  if (!showVat) return { vatRate: 0, showVat, showDiscount, vatUnset: false };
  // Unreadable show-flags OR unreadable VAT setting ⇒ unknown rate: book
  // ZERO (never a phantom 15%) and flag it so the model asks the user.
  let rate: number | null = null;
  if (!settingsUnread) {
    try {
      rate = await getVatRate(companyId);
    } catch {
      rate = null;
    }
  }
  return {
    vatRate: rate ?? 0,
    showVat,
    showDiscount,
    vatUnset: rate === null,
  };
}

/**
 * Header (below-subtotal) discount — mirrors the invoice forms exactly
 * (InvoicesPage / PurchaseInvoicesPage arithmetic): percent mode wins when
 * both are passed, the amount is capped at the subtotal, and a company that
 * switched discounts off books zero with a skip flag (mirror of vatSkipped).
 */
export interface HeaderDiscount {
  headerDisc: number;
  discountSkipped: boolean;
}

export function computeHeaderDiscount(
  subtotal: number,
  args: Record<string, unknown>,
  showDiscount: boolean,
): HeaderDiscount {
  const askedPct = num(args.discountPercent);
  const askedAmt = num(args.discountAmount);
  if (!showDiscount) return { headerDisc: 0, discountSkipped: askedPct > 0 || askedAmt > 0 };
  let d = 0;
  if (askedPct > 0) d = Math.min((subtotal * askedPct) / 100, subtotal);
  else if (askedAmt > 0) d = Math.min(askedAmt, subtotal);
  return { headerDisc: round2(d), discountSkipped: false };
}

export interface RawLine {
  productId: string;
  quantity: number;
  unitPrice: number;
  /** Optional product_units row id — resolved to a snapshot by resolveLineUnits. */
  unitId?: string;
  /**
   * Optional unit NAME ("كرتون") the model passes in a line — exactly like
   * inventory.create_product accepts it. Resolved against the product's
   * product_units by resolveLineUnits; never silently dropped (the model
   * learned `unitName` from create_product and will keep sending it here).
   */
  unitName?: string;
}

export function parseLines(raw: unknown): RawLine[] | { error: string } {
  if (!Array.isArray(raw) || raw.length === 0) return { error: 'يجب تمرير صنف واحد على الأقل في lines' };
  const lines: RawLine[] = [];
  for (const item of raw) {
    const productId = str((item as Record<string, unknown>).productId);
    const quantity = num((item as Record<string, unknown>).quantity);
    const unitPrice = num((item as Record<string, unknown>).unitPrice);
    const unitId = str((item as Record<string, unknown>).unitId);
    const unitName = str((item as Record<string, unknown>).unitName) ?? str((item as Record<string, unknown>).unit);
    if (!productId) return { error: 'كل صنف يحتاج productId — استخدم search.products لإيجاد المنتج' };
    if (quantity <= 0) return { error: 'الكمية يجب أن تكون أكبر من صفر' };
    if (unitPrice < 0) return { error: 'السعر لا يمكن أن يكون سالباً' };
    // unitPrice 0/missing = unspecified: applyPartyLastPrices fills it from
    // the party's last transacted price, then the product/unit catalog
    // default — the model only sends prices the USER actually stated.
    if (unitId && unitName) return { error: 'مرر unitId أو unitName فقط — لا كليهما' };
    // Phase A-1: per-line discount/VAT removed from invoice lines (0007) —
    // discount/VAT live on the invoice head (discountPercent/vatAmount).
    lines.push({ productId, quantity, unitPrice, ...(unitId ? { unitId } : {}), ...(unitName ? { unitName } : {}) });
  }
  return lines;
}

export const LINES_SCHEMA = {
  type: 'array',
  description: 'أصناف الفاتورة. احصل على productId من search.products. سعر الوحدة اختياري: أرسله فقط إذا ذكره المستخدم صراحة — عند تركه يُجلب تلقائياً آخر سعر لهذا العميل/المورد، ثم سعر الصنف الافتراضي من كرت الصنف',
  items: {
    type: 'object',
    properties: {
      productId: { type: 'string', description: 'معرف المنتج (من search.products)' },
      quantity: { type: 'number', description: 'الكمية بالوحدة المختارة' },
      unitPrice: { type: 'number', description: 'سعر الوحدة كما ذكره المستخدم فقط. اختياري — عند تركه يُستخدم آخر سعر فعلي لهذا العميل/المورد مع هذا الصنف، ثم سعر كرت الصنف الافتراضي' },
      unitId: { type: 'string', description: 'معرف وحدة المنتج (من search.product_units) — اختياري؛ عند تركه تُستخدم الوحدة الافتراضية للمنتج. استخدمه عندما يذكر المستخدم كرتون/درزن/شدة أو أي وحدة غير الأساسية' },
      unitName: { type: 'string', description: 'اسم الوحدة نصاً (كرتون، درزن، شدة…) — بديل لـ unitId؛ يُطابق مع وحدات المنتج ويرفض عند الغموض' },
    },
    required: ['productId', 'quantity'],
  },
};

export interface ResolvedLine extends RawLine {
  /** Frozen factor + base qty snapshot for the document line. */
  unitFactor: number;
  baseQuantity: number;
  /** Per-line discount % (0 — per-line discount lives on the invoice head). */
  discountPercent: number;
  /** Per-line VAT % (0 — VAT lives on the invoice head / settings). */
  vatPercent: number;
  /** Resolved display name of the chosen unit (for cards/results). */
  unitName?: string;
  /**
   * Non-empty when the resolved unit's price differs materially from the
   * model-provided unitPrice (e.g. piece price passed while a carton unit
   * was chosen) — surfaced on the confirmation card and in the result so
   * the mismatch is never silent (stock would debit N×factor while the
   * invoice charges N×base price).
   */
  priceMismatchNote?: string;
  /** Catalog price of the CHOSEN unit (salePrice/purchasePrice) — fallback source. */
  catalogPrice?: number;
  /** Set when unitPrice was auto-filled from this party's last transaction. */
  lastPartyPrice?: { date: string | null; docNumber: string | null };
  /** Human note describing an auto-filled price (surfaced in results). */
  priceNote?: string;
}

/**
 * Resolve each line's unit to a stock-safe snapshot. Resolution order:
 * explicit unitId → explicit unitName (matched against the product's
 * product_units, loud error on unknown/ambiguous) → the product's default
 * sale/purchase unit. When the product has NO unit rows at all, self-heal
 * once via ensureBaseProductUnit (the UI hook does this; the agent path
 * must too — legacy products otherwise silently degrade to factor=1).
 */
export async function resolveLineUnits(
  companyId: string,
  mode: 'sale' | 'purchase',
  lines: RawLine[],
): Promise<ResolvedLine[] | { error: string }> {
  const { inventoryApi } = await import('@/modules/inventory/api');
  const { defaultSaleUnit, defaultPurchaseUnit } = await import('@/core/utils/unitConversion');
  const { normalizeArabic } = await import('@/core/utils/normalizeArabic');
  type UnitRow = {
    id: string;
    factor: number;
    isBase: boolean;
    isDefaultSale: boolean;
    isDefaultPurchase: boolean;
    unitName?: string;
    unitCode?: string;
    salePrice?: number;
    purchasePrice?: number;
  };
  const cache = new Map<string, UnitRow[]>();
  const healed = new Set<string>();
  const fetchUnits = async (productId: string): Promise<UnitRow[] | { error: string }> => {
    const cached = cache.get(productId);
    if (cached) return cached;
    const res = await inventoryApi.getProductUnits(productId, companyId);
    if (!res.success || !res.data) return { error: res.error || 'فشل جلب وحدات المنتج' };
    let rows = res.data as unknown as UnitRow[];
    if (rows.length === 0 && !healed.has(productId)) {
      // Self-heal legacy products (pre-0021 or unmatched unit label): the UI
      // does this on read; without it every line silently lands on factor=1.
      healed.add(productId);
      await inventoryApi.ensureBaseProductUnit(productId, companyId);
      const retry = await inventoryApi.getProductUnits(productId, companyId);
      if (retry.success && retry.data) rows = retry.data as unknown as UnitRow[];
    }
    if (rows.length === 0) {
      // The self-heal can itself fail. Proceeding here would set factor=1 for
      // every line of this product and write a WRONG base_quantity — silent
      // inventory corruption. An unknown unit is already reported loudly
      // (Phase 82); an EMPTY unit list must be just as loud.
      return { error: `تعذّر تحديد وحدات المنتج (${productId}) — لا توجد وحدة أساسية. استخدم search.product_units أو inventory.create_product_unit لإضافتها قبل الإدخال` };
    }
    cache.set(productId, rows);
    return rows;
  };
  const out: ResolvedLine[] = [];
  for (const l of lines) {
    const units = await fetchUnits(l.productId);
    if ('error' in units) return { error: units.error };
    let chosen: UnitRow | undefined;
    if (l.unitId) {
      chosen = units.find((u) => u.id === l.unitId);
      if (!chosen) return { error: `وحدة غير معروفة لهذا المنتج — استخدم search.product_units أولاً لاختيار وحدة صحيحة` };
    } else if (l.unitName) {
      const norm = (s: unknown) => normalizeArabic(String(s || '')).replace(/^(ال|لل)/, '');
      const target = norm(l.unitName);
      const hits = units.filter((u) =>
        [u.unitName || '', u.unitCode || ''].some((c) => {
          const cn = norm(c);
          return !!cn && cn === target;
        }),
      );
      if (hits.length === 0) {
        return { error: `الوحدة "${l.unitName}" غير معرّفة لهذا المنتج — استخدم search.product_units لعرض وحداته أو inventory.create_product_unit لإضافتها` };
      }
      if (hits.length > 1) return { error: `الوحدة "${l.unitName}" ملتبسة (عدة تطابقات) — مرر unitId الدقيق من search.product_units` };
      chosen = hits[0];
    } else {
      chosen = (mode === 'sale' ? defaultSaleUnit(units) : defaultPurchaseUnit(units)) ?? units[0];
    }
    const factor = chosen && chosen.factor > 0 ? chosen.factor : 1;
    // Price reconciliation (U3): a piece price on a carton unit is the
    // classic silent-corruption case. Flag material mismatches so the card
    // and the result disclose them instead of booking 12× the intended stock.
    let priceMismatchNote: string | undefined;
    let catalogPriceValue: number | undefined;
    if (chosen) {
      const catalogPrice = mode === 'sale' ? chosen.salePrice : chosen.purchasePrice;
      const expected = Number(catalogPrice) || 0;
      if (expected > 0) catalogPriceValue = expected;
      if (expected > 0 && l.unitPrice > 0) {
        const ratio = l.unitPrice / expected;
        if (ratio < 0.5 || ratio > 2) {
          priceMismatchNote = `سعر الوحدة (${l.unitPrice}) يختلف كثيراً عن سعر ${chosen.unitName || 'الوحدة'} المسجّل (${expected}) — تأكد أن السعر والكمية بنفس الوحدة`;
        }
      }
    }
    out.push({
      ...l,
      unitId: chosen?.id,
      unitFactor: factor,
      baseQuantity: l.quantity * factor,
      // Per-line discount/VAT live on the invoice head (0007) — resolveLineUnits
      // never fills line-level discounts; the wizard zeroes them per company settings.
      discountPercent: 0,
      vatPercent: 0,
      ...(chosen?.unitName ? { unitName: chosen.unitName } : {}),
      ...(priceMismatchNote ? { priceMismatchNote } : {}),
      ...(catalogPriceValue ? { catalogPrice: catalogPriceValue } : {}),
    });
  }
  return out;
}

/**
 * Fill UNSPECIFIED line prices (unitPrice <= 0 — the user/model never
 * stated one) from server truth, in order:
 *   1. this party's last transacted price for the product
 *      (getLastPartyPrice — posted documents only, unit/currency
 *      converted), noted on the line for the confirmation/result;
 *   2. the chosen unit's catalog price (salePrice/purchasePrice);
 *   3. the product card default (salePrice/costPrice).
 * Explicit prices are NEVER touched. A line that still has no price
 * fails honestly instead of booking a zero-price document.
 */
export async function applyPartyLastPrices(
  companyId: string,
  mode: 'sale' | 'purchase',
  lines: ResolvedLine[],
  partyId: string | null | undefined,
  opts?: { currencyCode?: string | null; exchangeRate?: number },
): Promise<ResolvedLine[] | { error: string }> {
  const { getLastPartyPrice } = await import('@/core/pricing/lastPartyPrice');
  let productDefaults: Map<string, number> | null = null;
  const loadProductDefaults = async (): Promise<Map<string, number>> => {
    if (productDefaults) return productDefaults;
    productDefaults = new Map();
    try {
      const { inventoryApi } = await import('@/modules/inventory/api');
      const res = await inventoryApi.getProducts(companyId);
      if (res.success && res.data) {
        for (const p of res.data) {
          const v = mode === 'sale' ? Number(p.salePrice) || 0 : Number(p.costPrice) || 0;
          if (v > 0) productDefaults.set(p.id, v);
        }
      }
    } catch {
      // stays empty — lines without any source fail honestly below
    }
    return productDefaults;
  };

  const out: ResolvedLine[] = [];
  for (const l of lines) {
    // Unspecified = no price, OR a price exactly equal to the chosen
    // unit's catalog default. Models habitually copy the catalog default
    // from search results even when the USER never stated a price —
    // treating that copy as "stated" made last-party pricing dead in AI
    // flows (reported 2026-12-14). A catalog-equal price is overridden
    // by the party's last price WITH a note on the confirmation card, so
    // the human approves the substitution explicitly. Genuinely stated
    // prices (≈ never exactly the catalog default) are never touched.
    const catalogEqual = l.catalogPrice !== undefined && l.unitPrice === l.catalogPrice;
    const unspecified = l.unitPrice <= 0 || catalogEqual;
    if (!unspecified) {
      out.push(l);
      continue;
    }
    let filled: number | undefined;
    let lastInfo: ResolvedLine['lastPartyPrice'];
    if (partyId) {
      const last = await getLastPartyPrice({
        companyId,
        kind: mode === 'sale' ? 'customer' : 'supplier',
        partyId,
        productId: l.productId,
        unitId: l.unitId ?? null,
        unitFactor: l.unitFactor,
        currencyCode: opts?.currencyCode ?? null,
        exchangeRate: opts?.exchangeRate,
      });
      if (last) {
        filled = last.unitPrice;
        lastInfo = { date: last.date, docNumber: last.docNumber };
      }
    }
    if (filled === undefined && l.unitPrice > 0) {
      // Catalog-equal but no party history: keep the stated price as-is.
      out.push(l);
      continue;
    }
    if (!filled && l.catalogPrice && l.catalogPrice > 0) filled = l.catalogPrice;
    if (!filled) {
      const defaults = await loadProductDefaults();
      filled = defaults.get(l.productId);
    }
    if (!filled || filled <= 0) {
      return {
        error:
          `لا يوجد سعر متاح للصنف ${l.unitName || l.productId} — لا سعر من المستخدم ولا آخر سعر لهذا الطرف ولا سعر افتراضي في كرت الصنف. ` +
          'مرّر unitPrice صراحة أو عيّن سعر البيع/الشراء في كرت الصنف',
      };
    }
    out.push({
      ...l,
      unitPrice: filled,
      ...(lastInfo ? { lastPartyPrice: lastInfo } : {}),
      ...(lastInfo
        ? {
            priceNote:
              mode === 'sale'
                ? `سعر آخر فاتورة بيع لهذا العميل: ${filled}${lastInfo.date ? ` (${lastInfo.date})` : ''}`
                : `سعر آخر فاتورة شراء من هذا المورد: ${filled}${lastInfo.date ? ` (${lastInfo.date})` : ''}`,
          }
        : {}),
    });
  }
  return out;
}

export interface BaseQtyResolution {
  /** Quantity converted to the product BASE unit (what stock tables store). */
  baseQuantity: number;
  /** Resolved unit display name (undefined when the quantity was already base). */
  unitName?: string;
  /** Factor applied (1 = base). */
  factor: number;
}

/**
 * M4 helper for tools whose tables carry NO unit columns (BOM lines,
 * work-order consumptions, transfer lines, stock adjustments): quantities
 * there are implicitly BASE units. Accepts an optional unitId/unitName,
 * resolves it against the product's product_units, and converts to base —
 * so "التركيبة تحتاج 2 كرتون" no longer requires the model to hand-convert
 * (2×12) with no tooling and no error. Unknown/ambiguous names fail loudly;
 * omitted units pass the quantity through as base (documented contract).
 */
export async function resolveBaseQty(
  companyId: string,
  productId: string,
  quantity: number,
  unit?: { unitId?: string; unitName?: string },
): Promise<BaseQtyResolution | { error: string }> {
  if (!unit?.unitId && !unit?.unitName) {
    return { baseQuantity: quantity, factor: 1 };
  }
  const { inventoryApi } = await import('@/modules/inventory/api');
  const { normalizeArabic } = await import('@/core/utils/normalizeArabic');
  const res = await inventoryApi.getProductUnits(productId, companyId);
  if (!res.success || !res.data) return { error: res.error || 'فشل جلب وحدات المنتج' };
  const units = res.data as unknown as Array<{
    id: string; factor: number; unitName?: string; unitCode?: string;
  }>;
  let chosen = unit.unitId ? units.find((u) => u.id === unit.unitId) : undefined;
  if (!chosen && unit.unitName) {
    const norm = (s: unknown): string => normalizeArabic(String(s || '')).replace(/^(ال|لل)/, '');
    const target = norm(unit.unitName);
    const hits = units.filter((u) =>
      [u.unitName || '', u.unitCode || ''].some((c) => {
        const cn = norm(c);
        return !!cn && cn === target;
      }),
    );
    if (hits.length === 0) {
      return { error: `الوحدة "${unit.unitName}" غير معرّفة لهذا المنتج — استخدم search.product_units لعرض وحداته` };
    }
    if (hits.length > 1) {
      return { error: `الوحدة "${unit.unitName}" ملتبسة (عدة تطابقات) — مرر unitId الدقيق من search.product_units` };
    }
    chosen = hits[0];
  }
  if (!chosen) {
    return { error: 'وحدة غير معروفة لهذا المنتج — استخدم search.product_units أولاً لاختيار وحدة صحيحة' };
  }
  const factor = chosen.factor > 0 ? chosen.factor : 1;
  return { baseQuantity: quantity * factor, unitName: chosen.unitName, factor };
}

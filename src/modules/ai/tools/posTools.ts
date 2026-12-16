import type { ToolDefinition } from '../types';
import { posApi } from '@/modules/pos/api';
import { inventoryApi } from '@/modules/inventory/api';
import { salesApi } from '@/modules/sales/api';
import { getInvoiceTaxConfig, num, str, round2 } from './writeTools/shared';
import { normalizeArabic, fuzzyMatchScore } from '@/core/utils/normalizeArabic';

/**
 * Name/code/barcode-tolerant resolvers (audit round): the model holds names,
 * not UUIDs. Exact/code/barcode first, then token-aware fuzzy (≥0.5) —
 * unknown names fail loudly with guidance instead of a PG "Invalid input".
 */
async function resolvePosProduct(
  companyId: string,
  raw: Record<string, unknown>,
): Promise<{ id?: string; salePrice?: number; error?: string }> {
  const byId = str(raw.productId);
  if (byId) return { id: byId };
  const name = str(raw.productName) ?? str(raw.name) ?? str(raw.code) ?? str(raw.barcode);
  if (!name) return { error: 'كل صنف يحتاج productId أو productName — استخدم ai.resolve_entities (kind=product) أولاً' };
  try {
    const res = await posApi.getProducts(companyId, undefined, 200);
    const list = res.success && res.data ? res.data : [];
    const norm = normalizeArabic(name);
    const exact = list.find(
      (p) =>
        normalizeArabic(p.code) === norm ||
        normalizeArabic(p.barcode ?? '') === norm ||
        normalizeArabic(p.nameAr) === norm ||
        (p.nameEn && normalizeArabic(p.nameEn) === norm),
    );
    const hit = exact ?? list
      .map((p) => ({
        p,
        s: Math.max(
          fuzzyMatchScore(norm, `${p.nameAr ?? ''} ${p.nameEn ?? ''} ${p.code ?? ''} ${p.barcode ?? ''}`),
        ),
      }))
      .filter((x) => x.s >= 0.5)
      .sort((a, b) => b.s - a.s)[0]?.p;
    if (!hit) return { error: `المنتج "${name}" غير موجود — ابحث بـ ai.resolve_entities (kind=product) أولاً` };
    return { id: hit.id, salePrice: hit.salePrice };
  } catch {
    return { error: 'تعذر قراءة المنتجات — أعد المحاولة' };
  }
}

async function resolvePosCustomer(
  companyId: string,
  raw: unknown,
): Promise<{ id?: string; error?: string }> {
  const v = str(raw);
  if (!v) return {};
  try {
    const res = await salesApi.getCustomersPaginated(companyId, 1, 200);
    const list = res.success && res.data ? res.data.items : [];
    const norm = normalizeArabic(v);
    const hit = list.find((c) => normalizeArabic(c.name) === norm) ??
      list
        .map((c) => ({ c, s: fuzzyMatchScore(norm, `${c.name ?? ''} ${c.phone ?? ''}`) }))
        .filter((x) => x.s >= 0.5)
        .sort((a, b) => b.s - a.s)[0]?.c;
    if (!hit) return { error: `العميل "${v}" غير موجود — ابحث بـ ai.resolve_entities (kind=customer) أولاً` };
    return { id: hit.id };
  } catch {
    return { error: 'تعذر قراءة العملاء — أعد المحاولة' };
  }
}

async function resolvePosUnit(
  companyId: string,
  productId: string,
  rawName: unknown,
): Promise<{ unitId?: string; factor?: number; error?: string }> {
  const name = str(rawName);
  if (!name) return {};
  try {
    const res = await inventoryApi.getProductUnits(productId, companyId);
    const list = res.success && res.data ? res.data : [];
    const norm = normalizeArabic(name).replace(/^(ال|لل)/, '');
    const hit = list.find((u) => {
      const cands = [u.unitName || '', u.unitCode || ''].map((s) => normalizeArabic(s).replace(/^(ال|لل)/, ''));
      return cands.some((c) => c && (c === norm || (c.length >= 3 && norm.length >= 3 && (c.includes(norm) || norm.includes(c)))));
    });
    if (!hit) return { error: `الوحدة "${name}" غير معرفة لهذا المنتج — ابحث بـ search.product_units أولاً` };
    return { unitId: hit.id, factor: hit.factor ?? 1 };
  } catch {
    return { error: 'تعذر قراءة وحدات المنتج — أعد المحاولة' };
  }
}

/**
 * POS tools — shifts, Z-report, atomic checkout (4 أدوات).
 *
 * Reads stay behind pos.view; the single write (checkout_sale) is gated by
 * pos.create with a confirmation-card summary. Totals are recomputed
 * tool-side from lines (never trusted from the model) so the API's
 * server-side subtotal/payment guards see consistent numbers.
 */

function summarizeCheckout(a: Record<string, unknown>): string {
  const lines = Array.isArray(a.lines) ? a.lines.length : 0;
  const total = num(a.totalAmount ?? a.cashAmount);
  const cash = num(a.cashAmount);
  const credit = num(a.creditAmount);
  const split = credit > 0 ? ` — نقدي ${cash} + آجل ${credit}` : ' — نقدي بالكامل';
  return `بيع نقطة بيع — ${lines} أصناف — الإجمالي ${total}${split}`;
}

export const posTools: ToolDefinition[] = [
  {
    name: 'pos.get_active_shift',
    labelAr: 'الوردية المفتوحة',
    descriptionAr: 'يعيد الوردية المفتوحة حالياً للمستخدم الحالي (الكاشير) — استخدمها قبل البيع لمعرفة shiftId والصندوق.',
    permission: 'pos.view',
    dangerLevel: 'read',
    parameters: {
      type: 'object',
      properties: {},
    },
    execute: async (_args, ctx) => {
      const res = await posApi.getActiveShift(ctx.companyId, ctx.userId);
      if (!res.success) return { error: res.error || 'فشل جلب الوردية المفتوحة' };
      if (!res.data) return { active: false, shift: null, note: 'لا توجد وردية مفتوحة — افتح وردية أولاً' };
      return { active: true, shift: res.data };
    },
  },

  {
    name: 'pos.get_shift_summary',
    labelAr: 'ملخص الوردية (Z)',
    descriptionAr: 'يعيد إجماليات الوردية (عدد الفواتير، الإجمالي، النقدي، الآجل، المتوقع) — أساس تقرير Z. مرر shiftId أو اتركه فارغاً لاستخدام الوردية المفتوحة.',
    permission: 'pos.view',
    dangerLevel: 'read',
    parameters: {
      type: 'object',
      properties: {
        shiftId: { type: 'string', description: 'معرف الوردية (اختياري — الافتراضي الوردية المفتوحة)' },
      },
    },
    execute: async (args, ctx) => {
      let shiftId = str(args.shiftId);
      if (!shiftId) {
        const active = await posApi.getActiveShift(ctx.companyId, ctx.userId);
        if (!active.success) return { error: active.error || 'فشل جلب الوردية المفتوحة' };
        if (!active.data) return { error: 'لا توجد وردية مفتوحة — مرر shiftId صريحاً' };
        shiftId = active.data.id;
      }
      const res = await posApi.getShiftSummary(ctx.companyId, shiftId);
      if (!res.success) return { error: res.error || 'فشل جلب ملخص الوردية' };
      return { shiftId, summary: res.data };
    },
  },

  {
    name: 'pos.list_shifts',
    labelAr: 'قائمة الورديات',
    descriptionAr: 'يسرد ورديات نقاط البيع (الأحدث أولاً) مع ترقيم صفحات.',
    permission: 'pos.view',
    dangerLevel: 'read',
    parameters: {
      type: 'object',
      properties: {
        page: { type: 'number', description: 'رقم الصفحة (افتراضي 1)' },
        pageSize: { type: 'number', description: 'حجم الصفحة 1-100 (افتراضي 25)' },
      },
    },
    execute: async (args, ctx) => {
      const rawPage = args.page === undefined ? 1 : num(args.page);
      const rawSize = args.pageSize === undefined ? 25 : num(args.pageSize);
      if (!Number.isFinite(rawPage) || rawPage < 1) return { error: 'رقم الصفحة يجب أن يكون 1 أو أكثر' };
      if (!Number.isFinite(rawSize) || rawSize < 1 || rawSize > 100) return { error: 'حجم الصفحة يجب أن يكون بين 1 و 100' };
      const res = await posApi.getShiftsPaginated(ctx.companyId, Math.floor(rawPage), Math.floor(rawSize));
      if (!res.success) return { error: res.error || 'فشل جلب الورديات' };
      return { shifts: res.data?.items ?? [], total: res.data?.total ?? 0, page: res.data?.page ?? 1 };
    },
  },

  {
    name: 'pos.checkout_sale',
    labelAr: 'بيع نقطة بيع',
    descriptionAr: 'ينفذ بيع نقطة بيع ذرياً على وردية مفتوحة: فاتورة + دفعات + قيد (نقدي/آجل + COGS دائم) + مخزون. الإجماليات تُحسب من الأصناف — مرر productId (أو productName) والكمية وسعر الوحدة لكل صنف. البيع الآجل يتطلب customerId (أو customerName). الصندوق إلزامي للنقدي فقط.',
    permission: 'pos.create',
    dangerLevel: 'write',
    // One atomic step books invoice + payments + JE + COGS + stock.
    postsLedger: true,
    parameters: {
      type: 'object',
      properties: {
        shiftId: { type: 'string', description: 'معرف الوردية المفتوحة (من pos.get_active_shift)' },
        cashBoxId: { type: 'string', description: 'معرف صندوق الكاشير (إلزامي عند وجود جزء نقدي، اختياري للآجل الخالص)' },
        lines: {
          type: 'array',
          description: 'أصناف السلة — productId أو productName + الكمية وسعر البيع',
          items: {
            type: 'object',
            properties: {
              productId: { type: 'string', description: 'معرف المنتج' },
              productName: { type: 'string', description: 'بديل بشري: اسم/كود/باركود المنتج (يُحل داخلياً)' },
              quantity: { type: 'number', description: 'الكمية' },
              unitPrice: { type: 'number', description: 'سعر الوحدة' },
              unitName: { type: 'string', description: 'اسم الوحدة نصاً (كرتون… — بديل لـ unitId، يُحل داخلياً)' },
              discountPercent: { type: 'number', description: 'نسبة الخصم 0-100 (اختياري)' },
            },
            required: ['quantity', 'unitPrice'],
          },
        },
        cashAmount: { type: 'number', description: 'الجزء النقدي المحصّل الآن' },
        creditAmount: { type: 'number', description: 'الجزء الآجل على حساب العميل (يتطلب customerId)' },
        customerId: { type: 'string', description: 'معرف العميل المسجل (إلزامي للبيع الآجل)' },
        customerName: { type: 'string', description: 'بديل بشري: اسم العميل (يُحل داخلياً)' },
        currencyCode: { type: 'string', description: 'كود العملة (3 أحرف — اختياري)' },
        notes: { type: 'string', description: 'ملاحظات الإيصال' },
      },
      required: ['shiftId', 'lines', 'cashAmount', 'creditAmount'],
    },
    summarizeArgs: (a) => summarizeCheckout(a as Record<string, unknown>),
    execute: async (args, ctx) => {
      const shiftId = str(args.shiftId);
      if (!shiftId) return { error: 'shiftId مطلوب — استخدم pos.get_active_shift أولاً' };

      // VAT is a COMPANY setting, never a model input. The old tool accepted a
      // per-line `vatPercent` and booked it verbatim — the agent could charge
      // 0% or 15% regardless of the configured tax jurisdiction. Read the same
      // source the invoice tools and the POS terminal use. An unreadable rate
      // fails loudly instead of silently booking zero on a financial document.
      const tax = await getInvoiceTaxConfig(ctx.companyId);
      if (tax.vatUnset) {
        return {
          error: 'تعذّر قراءة إعدادات ضريبة القيمة المضافة (المعدل/الدولة) — راجع إعدادات الضريبة قبل البيع. لم يُسجَّل شيء.',
        };
      }
      const vatRate = tax.showVat ? tax.vatRate : 0;

      const rawLines = args.lines;
      if (!Array.isArray(rawLines) || rawLines.length === 0) {
        return { error: 'يجب تمرير صنف واحد على الأقل في lines' };
      }
      interface CheckoutLine {
        productId: string;
        quantity: number;
        unitPrice: number;
        discountPercent: number;
        /** Company rate for per-line tax reporting (never model-supplied). */
        vatPercent: number;
        unitId: string | null;
        unitFactor: number;
        baseQuantity: number;
        lineTotal: number;
      }
      const lines: CheckoutLine[] = [];
      for (const item of rawLines) {
        const row = item as Record<string, unknown>;
        const resolved = await resolvePosProduct(ctx.companyId, row);
        if (!resolved.id) return { error: resolved.error };
        const productId = resolved.id;
        const quantity = num(row.quantity);
        // Unit price defaults to the catalog sale price (data, not invention).
        const unitPrice = row.unitPrice !== undefined ? num(row.unitPrice) : (resolved.salePrice ?? 0);
        const discountPercent = num(row.discountPercent);
        if (!(quantity > 0)) return { error: 'الكمية يجب أن تكون أكبر من صفر' };
        if (!(unitPrice >= 0)) return { error: 'سعر الوحدة لا يمكن أن يكون سالباً' };
        if (discountPercent < 0 || discountPercent > 100) return { error: 'نسبة الخصم يجب أن تكون بين 0 و 100' };
        let unitId: string | null = null;
        let unitFactor = 1;
        if (str(row.unitName)) {
          const u = await resolvePosUnit(ctx.companyId, productId, row.unitName);
          if (u.error) return { error: u.error };
          unitId = u.unitId ?? null;
          unitFactor = u.factor ?? 1;
        }
        lines.push({
          productId,
          quantity,
          unitPrice,
          discountPercent,
          vatPercent: vatRate,
          unitId,
          unitFactor,
          baseQuantity: quantity * unitFactor,
          lineTotal: round2(quantity * unitPrice * (1 - discountPercent / 100)),
        });
      }

      const subtotal = round2(lines.reduce((s, l) => s + l.lineTotal, 0));
      // Single company rate applied to the net subtotal — identical to the
      // POS terminal's computeCartTotals and every invoice tool.
      const vatAmount = round2((subtotal * vatRate) / 100);
      const totalAmount = round2(subtotal + vatAmount);

      const cashAmount = num(args.cashAmount);
      const creditAmount = num(args.creditAmount);
      if (cashAmount < 0 || creditAmount < 0) return { error: 'مبلغ الدفع لا يمكن أن يكون سالباً' };
      if (cashAmount <= 0 && creditAmount <= 0) return { error: 'مبلغ الدفع مطلوب (نقدي أو آجل)' };
      if (Math.abs(cashAmount + creditAmount - totalAmount) > 0.02) {
        return { error: `النقدي (${cashAmount}) + الآجل (${creditAmount}) لا يساوي الإجمالي (${totalAmount})` };
      }
      // Cash box is required ONLY when cash changes hands — pure credit
      // posts with no box (the API skips GL lookup at cashAmount 0).
      const cashBoxId = str(args.cashBoxId);
      if (cashAmount > 0 && !cashBoxId) {
        return { error: 'cashBoxId مطلوب للجزء النقدي — استخدم search.cash_boxes أولاً (الآجل الخالص لا يحتاجه)' };
      }
      let customerId = str(args.customerId);
      if (!customerId && str(args.customerName)) {
        const resolved = await resolvePosCustomer(ctx.companyId, args.customerName);
        if (!resolved.id) return { error: resolved.error };
        customerId = resolved.id;
      }
      if (creditAmount > 0 && !customerId) {
        return { error: 'البيع الآجل يتطلب customerId أو customerName — استخدم ai.resolve_entities (kind=customer) أولاً' };
      }
      const currencyCode = str(args.currencyCode);
      if (currencyCode && currencyCode.length !== 3) return { error: 'كود العملة يجب أن يكون 3 أحرف' };

      const res = await posApi.checkout(
        {
          companyId: ctx.companyId,
          shiftId,
          customerId: customerId ?? '',
          cashBoxId: cashBoxId ?? '',
          lines,
          subtotal,
          discountAmount: 0,
          vatAmount,
          totalAmount,
          cashAmount,
          creditAmount,
          ...(currencyCode ? { currencyCode } : {}),
          ...(str(args.notes) ? { notes: str(args.notes) as string } : {}),
        },
        ctx.userId
      );
      if (!res.success) return { error: res.error || 'فشل البيع' };
      return {
        sold: true,
        invoiceId: res.invoiceId,
        receiptNumber: res.receiptNumber,
        subtotal,
        vatRate,
        vatAmount,
        ...(tax.showVat ? {} : { vatSkipped: true, vatNote: 'ضريبة القيمة المضافة معطلة في إعدادات الشركة (invoice.showVat) — سُجّل البيع بدون ضريبة' }),
        totalAmount,
        cashAmount,
        creditAmount,
      };
    },
  },

  // ─── WRITE: Open shift (was missing — agent could only sell on a live shift) ──
  {
    name: 'pos.open_shift',
    labelAr: 'فتح وردية نقطة بيع',
    descriptionAr: 'يفتح وردية نقطة بيع جديدة للكاشير الحالي مع صندوق ورصيد افتتاحي. وردية واحدة مفتوحة لكل كاشير.',
    permission: 'pos.create',
    dangerLevel: 'write',
    parameters: {
      type: 'object',
      properties: {
        cashBoxId: { type: 'string', description: 'معرف صندوق الكاشير (من search.cash_boxes)' },
        openingAmount: { type: 'number', description: 'رصيد الافتتاح النقدي' },
      },
      required: ['cashBoxId', 'openingAmount'],
    },
    summarizeArgs: (a) => `فتح وردية — صندوق: ${String((a as Record<string, unknown>).cashBoxId ?? '').slice(0, 8)}… — افتتاحي: ${num((a as Record<string, unknown>).openingAmount)}`,
    execute: async (args, ctx) => {
      const cashBoxId = str(args.cashBoxId);
      if (!cashBoxId) return { error: 'cashBoxId مطلوب — استخدم search.cash_boxes أولاً' };
      const openingAmount = num(args.openingAmount);
      if (!(openingAmount >= 0)) return { error: 'openingAmount لا يمكن أن يكون سالباً' };
      const res = await posApi.openShift(ctx.companyId, cashBoxId, openingAmount, ctx.userId);
      if (!res.success) return { error: res.error || 'فشل فتح الوردية (قد توجد وردية مفتوحة)' };
      return { opened: true, shiftId: res.id };
    },
  },

  // ─── WRITE: Close shift (difference posts automatically) ──────────────────
  {
    name: 'pos.close_shift',
    labelAr: 'إغلاق وردية نقطة بيع',
    descriptionAr: 'يغلق وردية نقطة بيع بعد الجرد الفعلي — يحسب المتوقع والفرق ويرحّل قيد الفرق تلقائياً.',
    // Phase-0: closing a shift POSTS the variance JE. The tool name says
    // "close_shift", not "post_*", so the gate never saw it — declare it.
    postsLedger: true,
    permission: 'pos.post',
    dangerLevel: 'write',
    parameters: {
      type: 'object',
      properties: {
        shiftId: { type: 'string', description: 'معرف الوردية (من pos.get_active_shift — اختياري للمفتوحة)' },
        countedAmount: { type: 'number', description: 'المبلغ الفعلي الموجود في الدرج' },
        notes: { type: 'string', description: 'ملاحظات الإغلاق (اختياري)' },
      },
      required: ['countedAmount'],
    },
    summarizeArgs: (a) => `إغلاق وردية — الفعلي: ${num((a as Record<string, unknown>).countedAmount)}`,
    execute: async (args, ctx) => {
      let shiftId = str(args.shiftId);
      if (!shiftId) {
        const active = await posApi.getActiveShift(ctx.companyId, ctx.userId);
        if (!active.success) return { error: active.error || 'فشل جلب الوردية المفتوحة' };
        if (!active.data) return { error: 'لا توجد وردية مفتوحة' };
        shiftId = active.data.id;
      }
      const countedAmount = num(args.countedAmount);
      if (!(countedAmount >= 0)) return { error: 'countedAmount لا يمكن أن يكون سالباً' };
      const res = await posApi.closeShift(ctx.companyId, shiftId, countedAmount, str(args.notes), ctx.userId);
      if (!res.success) return { error: res.error || 'فشل إغلاق الوردية' };
      return { closed: true, shiftId, expectedAmount: res.data?.expectedAmount, difference: res.data?.difference };
    },
  },
];

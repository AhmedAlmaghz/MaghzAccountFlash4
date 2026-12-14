import type { ToolDefinition } from '../../types';
import { getNextDocumentNumber } from '@/core/api';
import { purchasesApi } from '@/modules/purchases/api';
import {
  num,
  str,
  round2,
  summarizeDocLinesAsync,
  getInvoiceTaxConfig,
  computeHeaderDiscount,
  parseLines,
  resolveLineUnits,
  applyPartyLastPrices,
  resolveInvoiceId,
  LINES_SCHEMA,
} from './shared';
import { localToday } from '../../engine/dateUtils';

/**
 * WRITE tools — المشتريات (14 أداة).
 * Split from the former monolithic writeTools.ts (Phase 77): identical
 * behaviour, smaller merge-conflict surface. Shared helpers in ./shared;
 * every tool stays behind its confirmation-card gate (dangerLevel:
 * 'write') with central audit logging in the tool executor.
 */

function today(): string {
  // LOCAL calendar day — UTC "today" is yesterday for GMT+3 between 00:00-03:00
  return localToday();
}
export const purchasesWriteTools: ToolDefinition[] = [
  // ─── ─── Purchases ─────────────────────────────────────────────────────────── ───
  {
    name: 'purchases.create_supplier',
    labelAr: 'إنشاء مورد',
    descriptionAr: 'ينشئ مورداً جديداً بالاسم وبيانات اختيارية (هاتف، بريد، عنوان) مع رصيد افتتاحي اختياري يُرحّل تلقائياً محاسبياً.',
    permission: 'purchases.create',
    dangerLevel: 'write',
    parameters: {
      type: 'object',
      properties: {
        name: { type: 'string', description: 'اسم المورد (إلزامي)' },
        phone: { type: 'string' },
        email: { type: 'string' },
        address: { type: 'string' },
        openingBalance: { type: 'number', description: 'الرصيد الافتتاحي المستحق للمورد (يُرحّل تلقائياً عبر حساب الأرصدة الافتتاحية)' },
        openingDate: { type: 'string', description: 'تاريخ الرصيد الافتتاحي YYYY-MM-DD (اختياري — إن لم يُمرَّر يُستخدم تاريخ الإدخال/اليوم). يقبل الصيغ العربية والهجرية ويُطبَّع تلقائياً' },
      },
      required: ['name'],
    },
    summarizeArgs: (a) => `إنشاء مورد جديد: ${a.name}${a.openingBalance ? ` — رصيد افتتاحي: ${a.openingBalance}` : ''}`,
    execute: async (args, ctx) => {
      const name = str(args.name);
      if (!name) return { error: 'اسم المورد مطلوب' };
      const openingBalance = num(args.openingBalance);
      const res = await purchasesApi.createSupplier({
        companyId: ctx.companyId,
        name,
        phone: str(args.phone),
        email: str(args.email),
        address: str(args.address),
        balance: 0,
        openingBalance: openingBalance > 0 ? openingBalance : undefined,
        openingDate: openingBalance > 0 ? str(args.openingDate) : undefined,
        isActive: true,
      }, ctx.userId);
      if (!res.success) return { error: res.error || 'فشل إنشاء المورد' };
      return {
        created: true,
        supplierId: res.id,
        name,
        ...(openingBalance > 0
          ? {
              openingBalance,
              openingDate: str(args.openingDate) || undefined,
              openingPosted: !res.warning,
              ...(res.warning ? { warning: res.warning } : { note: 'الرصيد الافتتاحي رُحّل تلقائياً (مدين الأرصدة الافتتاحية / دائن الدائنين)' }),
            }
          : {}),
        ...(res.warning && openingBalance <= 0 ? { warning: res.warning } : {}),
      };
    },
  },

  {
    name: 'purchases.create_invoice',
    labelAr: 'إنشاء فاتورة مشتريات',
    descriptionAr: 'ينشئ فاتورة مشتريات مسودة لمورد مع أصناف. استخدم search.suppliers و search.products أولاً (سعر التكلفة costPrice). إذا قال المستخدم "نقدي/دفعت نقداً من الخزنة" مرّر paymentType="cash" + cashBoxId (من search.cash_boxes).',
    permission: 'purchases.create',
    dangerLevel: 'write',
    parameters: {
      type: 'object',
      properties: {
        supplierId: { type: 'string', description: 'معرف المورد (من search.suppliers)' },
        date: { type: 'string', description: 'تاريخ الفاتورة YYYY-MM-DD (افتراضي اليوم)' },
        dueDate: { type: 'string', description: 'YYYY-MM-DD (اختياري — للآجل)' },
        paymentType: { type: 'string', enum: ['cash', 'credit'], description: 'نوع الدفع: cash = نقدي (يُخصم من الخزنة عند الترحيل ولا يُسجَّل دين للمورد)، credit = آجل (افتراضي — يُقيَّد على الدائنين)' },
        cashBoxId: { type: 'string', description: 'معرف الخزنة (من search.cash_boxes) — مطلوب عملياً عند paymentType=cash' },
        notes: { type: 'string' },
        reference: { type: 'string', description: 'رقم المرجع الورقي (اختياري)' },
        lines: LINES_SCHEMA,
        discountPercent: { type: 'number', description: 'خصم الفاتورة كنسبة تحت المجموع الفرعي (0-100) — إما هو أو discountAmount، النسبة تتقدم عند تمرير كليهما' },
        discountAmount: { type: 'number', description: 'خصم الفاتورة كمبلغ ثابت تحت المجموع الفرعي — إما هو أو discountPercent' },
      },
      required: ['supplierId', 'lines'],
    },
    summarizeArgs: async (a, ctx) => {
      const base = await summarizeDocLinesAsync('إنشاء فاتورة مشتريات (مسودة)', a.lines, {
        companyId: ctx?.companyId,
        mode: 'purchase',
        args: a,
      });
      return a.paymentType === 'cash' ? `${base} — نقدي` : base;
    },
    execute: async (args, ctx) => {
      const supplierId = str(args.supplierId);
      if (!supplierId) return { error: 'supplierId مطلوب — استخدم search.suppliers أولاً' };
      const parsed = parseLines(args.lines);
      if ('error' in parsed) return { error: parsed.error };
      const paymentType = str(args.paymentType) === 'cash' ? 'cash' : 'credit';
      const cashBoxId = str(args.cashBoxId);
      if (paymentType === 'cash' && !cashBoxId) {
        return { error: 'cashBoxId مطلوب للفواتير النقدية — استخدم search.cash_boxes أولاً' };
      }

      // Company invoice settings win: VAT/discount the company switched off
      // are booked as zero (same flags the invoice forms obey).
      const tax = await getInvoiceTaxConfig(ctx.companyId);
      const docNumber = await getNextDocumentNumber(ctx.companyId, 'purchase_invoice');
      if (!docNumber.success || !docNumber.number) return { error: docNumber.error || 'فشل توليد رقم الفاتورة' };

      let resolved = await resolveLineUnits(ctx.companyId, 'purchase', parsed);
      if ('error' in resolved) return { error: resolved.error };
      // Unspecified prices auto-fill: this supplier's last charged price,
      // then the product/unit card default (server truth).
      const priced = await applyPartyLastPrices(ctx.companyId, 'purchase', resolved, supplierId);
      if ('error' in priced) return { error: priced.error };
      resolved = priced;
      // Phase A-1 (0007): per-line discount/VAT removed — the invoice head
      // carries discountAmount/vatAmount below.
      const lines = resolved.map((l) => ({ ...l, lineTotal: round2(l.quantity * l.unitPrice) }));
      const subtotal = round2(lines.reduce((s, l) => s + l.lineTotal, 0));
      const lineDiscountTotal = 0;
      if (num(args.discountPercent) < 0 || num(args.discountAmount) < 0) {
        return { error: 'خصم الفاتورة لا يمكن أن يكون سالباً' };
      }
      const { headerDisc, discountSkipped } = computeHeaderDiscount(subtotal, args as Record<string, unknown>, tax.showDiscount);
      const netSubtotal = round2(subtotal - headerDisc);
      const discountTotal = round2(lineDiscountTotal + headerDisc);
      const vatAmount = tax.showVat ? round2((netSubtotal * tax.vatRate) / 100) : 0;
      const totalAmount = round2(netSubtotal + vatAmount);

      const res = await purchasesApi.createInvoice({
        companyId: ctx.companyId,
        invoiceNumber: docNumber.number,
        supplierId,
        date: str(args.date) || today(),
        dueDate: str(args.dueDate),
        subtotal,
        discountAmount: discountTotal,
        vatAmount,
        totalAmount,
        paidAmount: 0,
        status: 'draft',
        // CASH purchase: paid at purchase time — Cr treasury at posting,
        // the supplier is never owed.
        paymentType,
        cashBoxId: paymentType === 'cash' ? cashBoxId : undefined,
        reference: str(args.reference),
        notes: str(args.notes),
        lines,
        // Phase-1 idempotency (0013): forward ctx.idempotencyKey so retries
        // never duplicate the purchase invoice (sales parity).
        ...(ctx.idempotencyKey ? { idempotencyKey: ctx.idempotencyKey } : {}),
      }, ctx.userId);
      if (!res.success) return { error: res.error || 'فشل إنشاء الفاتورة' };
      const mismatchNotesPur = resolved.flatMap((l) => [l.priceMismatchNote, l.priceNote].filter((n): n is string => !!n));
      return {
        created: true,
        invoiceId: res.id,
        invoiceNumber: docNumber.number,
        paymentType,
        subtotal,
        discountAmount: discountTotal,
        ...(headerDisc > 0 ? { headerDiscount: headerDisc } : {}),
        totalAmount,
        ...(tax.showVat
          ? {}
          : { vatSkipped: true, vatNote: 'الضريبة معطلة في إعدادات الشركة (invoice.showVat) — سُجلت الفاتورة بدون ضريبة' }),
        ...(tax.vatUnset && tax.showVat ? { vatUnset: true, vatUnsetNote: 'تعذر قراءة نسبة الضريبة من الإعدادات — سُجلت بدون ضريبة؛ أكّد النسبة مع المستخدم إن لزم' } : {}),
        ...(discountSkipped
          ? { discountSkipped: true, discountNote: 'الخصم معطل في إعدادات الشركة (invoice.showDiscount) — سُجلت الفاتورة بدون خصم' }
          : {}),
        ...(mismatchNotesPur.length > 0 ? { priceMismatchNotes: mismatchNotesPur } : {}),
        note: paymentType === 'cash'
          ? 'فاتورة مشتريات نقدية (مسودة) — استخدم purchases.post_invoice لترحيلها؛ سيُخصم المبلغ من الخزنة لا من ذمة المورد'
          : undefined,
      };
    },
  },

  // ─── ─── Purchase Orders ──────────────────────────────────────────────────── ───
  {
    name: 'purchases.create_purchase_order',
    labelAr: 'إنشاء أمر شراء',
    descriptionAr: 'ينشئ أمر شراء مسودّة لمورد مع أصناف. استخدم search.suppliers و search.products أولاً.',
    permission: 'purchases.create',
    dangerLevel: 'write',
    parameters: {
      type: 'object',
      properties: {
        supplierId: { type: 'string', description: 'معرف المورد (من search.suppliers)' },
        expectedDate: { type: 'string', description: 'تاريخ التوقع YYYY-MM-DD (اختياري)' },
        notes: { type: 'string' },
        reference: { type: 'string', description: 'رقم المرجع الورقي (اختياري)' },
        lines: {
          type: 'array', description: 'أصناف الأمر',
          items: {
            type: 'object',
            properties: {
              productId: { type: 'string', description: 'معرف المنتج (من search.products)' },
              quantity: { type: 'number', description: 'الكمية بالوحدة المختارة' },
              unitPrice: { type: 'number', description: 'سعر الوحدة كما ذكره المستخدم فقط — اختياري؛ عند تركه يُستخدم آخر سعر شراء من هذا المورد ثم سعر كرت الصنف' },
              unitId: { type: 'string', description: 'معرف وحدة المنتج (من search.product_units) — اختياري' },
            },
            required: ['productId', 'quantity'],
          },
        },
      },
      required: ['supplierId', 'lines'],
    },
    summarizeArgs: (a) => `إنشاء أمر شراء بعدد أصناف: ${Array.isArray(a.lines) ? a.lines.length : 0}`,
    execute: async (args, ctx) => {
      const supplierId = str(args.supplierId);
      if (!supplierId) return { error: 'supplierId مطلوب — استخدم search.suppliers أولاً' };
      const rawLines = args.lines;
      if (!Array.isArray(rawLines) || rawLines.length === 0) return { error: 'يجب تمرير صنف واحد على الأقل في lines' };
      const parsedOrder = parseLines(rawLines);
      if ('error' in parsedOrder) return { error: parsedOrder.error };
      let resolvedOrder = await resolveLineUnits(ctx.companyId, 'purchase', parsedOrder);
      if ('error' in resolvedOrder) return { error: resolvedOrder.error };
      const pricedOrder = await applyPartyLastPrices(ctx.companyId, 'purchase', resolvedOrder, supplierId);
      if ('error' in pricedOrder) return { error: pricedOrder.error };
      resolvedOrder = pricedOrder;
      const lines = resolvedOrder.map((l) => ({
        productId: l.productId,
        quantity: l.quantity,
        unitId: l.unitId,
        unitFactor: l.unitFactor,
        baseQuantity: l.baseQuantity,
        unitPrice: l.unitPrice,
        lineTotal: round2(l.quantity * l.unitPrice),
      }));

      const docNumber = await getNextDocumentNumber(ctx.companyId, 'purchase_order');
      if (!docNumber.success || !docNumber.number) return { error: docNumber.error || 'فشل توليد رقم الأمر' };

      const totalAmount = round2(lines.reduce((s, l) => s + l.lineTotal, 0));

      const res = await purchasesApi.createOrder({
        companyId: ctx.companyId,
        orderNumber: docNumber.number,
        supplierId,
        date: today(),
        expectedDate: str(args.expectedDate),
        totalAmount,
        status: 'draft',
        reference: str(args.reference),
        notes: str(args.notes),
        lines,
      }, ctx.userId);
      if (!res.success) return { error: res.error || 'فشل إنشاء الأمر' };
      const mismatchNotesOrd = resolvedOrder.flatMap((l) => [l.priceMismatchNote, l.priceNote].filter((n): n is string => !!n));
      return { created: true, orderId: res.id, orderNumber: docNumber.number, totalAmount, ...(mismatchNotesOrd.length > 0 ? { priceMismatchNotes: mismatchNotesOrd } : {}) };
    },
  },

  // ─── ─── Purchase Returns ─────────────────────────────────────────────────── ───
  {
    name: 'purchases.create_purchase_return',
    labelAr: 'إنشاء مردود مشتريات',
    descriptionAr: 'ينشئ مردود مشتريات (مرتجع) لمورد. استخدم search.suppliers و search.products أولاً.',
    permission: 'purchases.create',
    dangerLevel: 'write',
    parameters: {
      type: 'object',
      properties: {
        supplierId: { type: 'string', description: 'معرف المورد (من search.suppliers)' },
        invoiceId: { type: 'string', description: 'معرف فاتورة الشراء الأصلية (اختياري)' },
        reason: { type: 'string', description: 'سبب المرتجع' },
        notes: { type: 'string' },
        reference: { type: 'string', description: 'رقم المرجع الورقي (اختياري)' },
        lines: {
          type: 'array', description: 'الأصناف المرتجعة',
          items: {
            type: 'object',
            properties: {
              productId: { type: 'string', description: 'معرف المنتج (من search.products)' },
              quantity: { type: 'number', description: 'الكمية المرتجعة بالوحدة المختارة' },
              unitPrice: { type: 'number', description: 'سعر الوحدة كما ذكره المستخدم فقط — اختياري؛ عند تركه يُستخدم آخر سعر شراء من هذا المورد ثم سعر كرت الصنف' },
              unitId: { type: 'string', description: 'معرف وحدة المنتج (من search.product_units) — اختياري' },
            },
            required: ['productId', 'quantity'],
          },
        },
      },
      required: ['supplierId', 'lines'],
    },
    summarizeArgs: (a) => `إنشاء مردود مشتريات بعدد أصناف: ${Array.isArray(a.lines) ? a.lines.length : 0}${a.reason ? ` — سبب: ${a.reason}` : ''}`,
    execute: async (args, ctx) => {
      const supplierId = str(args.supplierId);
      if (!supplierId) return { error: 'supplierId مطلوب' };
      const rawLines = args.lines;
      if (!Array.isArray(rawLines) || rawLines.length === 0) return { error: 'يجب تمرير صنف واحد على الأقل' };
      const parsedRet = parseLines(rawLines);
      if ('error' in parsedRet) return { error: parsedRet.error };
      let resolvedRet = await resolveLineUnits(ctx.companyId, 'purchase', parsedRet);
      if ('error' in resolvedRet) return { error: resolvedRet.error };
      const pricedRet = await applyPartyLastPrices(ctx.companyId, 'purchase', resolvedRet, supplierId);
      if ('error' in pricedRet) return { error: pricedRet.error };
      resolvedRet = pricedRet;
      const lines = resolvedRet.map((l) => ({
        productId: l.productId,
        quantity: l.quantity,
        unitId: l.unitId,
        unitFactor: l.unitFactor,
        baseQuantity: l.baseQuantity,
        unitPrice: l.unitPrice,
        lineTotal: round2(l.quantity * l.unitPrice),
      }));

      const docNumber = await getNextDocumentNumber(ctx.companyId, 'purchase_return');
      if (!docNumber.success || !docNumber.number) return { error: docNumber.error || 'فشل توليد رقم المردود' };

      const tax = await getInvoiceTaxConfig(ctx.companyId);
      const subtotal = round2(lines.reduce((s, l) => s + l.lineTotal, 0));
      const vatAmount = round2(subtotal * tax.vatRate / 100);
      const totalAmount = round2(subtotal + vatAmount);

      const res = await purchasesApi.createReturn({
        companyId: ctx.companyId,
        returnNumber: docNumber.number,
        supplierId,
        invoiceId: str(args.invoiceId),
        date: today(),
        subtotal,
        vatAmount,
        totalAmount,
        reason: str(args.reason),
        status: 'draft',
        reference: str(args.reference),
        notes: str(args.notes),
        lines,
      }, ctx.userId);
      if (!res.success) return { error: res.error || 'فشل إنشاء المردود' };
      const mismatchNotesRetP = resolvedRet.flatMap((l) => [l.priceMismatchNote, l.priceNote].filter((n): n is string => !!n));
      return {
        created: true,
        returnId: res.id,
        returnNumber: docNumber.number,
        totalAmount,
        ...(tax.showVat
          ? {}
          : { vatSkipped: true, vatNote: 'الضريبة معطلة في إعدادات الشركة (invoice.showVat) — سُجل المردود بدون ضريبة' }),
        ...(tax.vatUnset && tax.showVat ? { vatUnset: true, vatUnsetNote: 'تعذر قراءة نسبة الضريبة من الإعدادات — سُجل بدون ضريبة؛ أكّد النسبة مع المستخدم إن لزم' } : {}),
        ...(mismatchNotesRetP.length > 0 ? { priceMismatchNotes: mismatchNotesRetP } : {}),
      };
    },
  },

  // ─── ─── Purchases: Post Invoice ──────────────────────────────────────── ───
  {
    name: 'purchases.post_invoice',
    labelAr: 'ترحيل فاتورة مشتريات',
    descriptionAr: 'يُرحّل فاتورة مشتريات من حالة draft إلى posted. يُنشئ القيد المحاسبي تلقائياً.',
    permission: 'purchases.edit',
    dangerLevel: 'post',
    parameters: {
      type: 'object',
      properties: {
        invoiceId: { type: 'string', description: 'معرف فاتورة المشتريات (UUID) أو رقمها البشري (PINV-0001)' },
      },
      required: ['invoiceId'],
    },
    summarizeArgs: (a) => `ترحيل فاتورة مشتريات: ${a.invoiceId}`,
    execute: async (args, ctx) => {
      const raw = str(args.invoiceId);
      if (!raw) return { error: 'invoiceId مطلوب' };
      const resolved = await resolveInvoiceId(ctx.companyId, 'purchases', raw);
      if (!resolved.id) return { error: resolved.error };
      const invoiceId = resolved.id;
      const res = await purchasesApi.postInvoice(invoiceId, ctx.companyId);
      if (!res.success) return { error: res.error || 'فشل ترحيل الفاتورة' };
      return { posted: true, invoiceId };
    },
  },

  // ─── ─── Purchases: Post Return ───────────────────────────────────────── ───
  {
    name: 'purchases.post_return',
    labelAr: 'ترحيل مردود مشتريات',
    descriptionAr: 'يُرحّل مردود مشتريات من حالة draft إلى posted. يُحدّث رصيد المورد والمخزون تلقائياً.',
    permission: 'purchases.edit',
    dangerLevel: 'post',
    parameters: {
      type: 'object',
      properties: {
        returnId: { type: 'string', description: 'معرف مردود المشتريات (UUID)' },
      },
      required: ['returnId'],
    },
    summarizeArgs: (a) => `ترحيل مردود مشتريات: ${a.returnId}`,
    execute: async (args, ctx) => {
      const returnId = str(args.returnId);
      if (!returnId) return { error: 'returnId مطلوب' };
      const res = await purchasesApi.postReturn(returnId, ctx.companyId);
      if (!res.success) return { error: res.error || 'فشل ترحيل المردود' };
      return { posted: true, returnId };
    },
  },

  // ─── ─── Purchases: Update Supplier ───────────────────────────────────── ───
  {
    name: 'purchases.update_supplier',
    labelAr: 'تعديل مورد',
    descriptionAr: 'يُعدّل بيانات مورد موجود (الاسم، الهاتف، البريد، العنوان، الرقم الضريبي، الحالة). استخدم search.suppliers أولاً لإيجاد supplierId.',
    permission: 'purchases.edit',
    dangerLevel: 'write',
    parameters: {
      type: 'object',
      properties: {
        supplierId: { type: 'string', description: 'معرف المورد (UUID)' },
        name: { type: 'string' },
        phone: { type: 'string' },
        email: { type: 'string' },
        address: { type: 'string' },
        taxNumber: { type: 'string' },
        isActive: { type: 'boolean' },
      },
      required: ['supplierId'],
    },
    summarizeArgs: (a) => `تعديل المورد ${a.supplierId}`,
    execute: async (args, ctx) => {
      const supplierId = str(args.supplierId);
      if (!supplierId) return { error: 'supplierId مطلوب' };
      const data: Record<string, unknown> = {};
      if (args.name !== undefined) data.name = str(args.name);
      if (args.phone !== undefined) data.phone = str(args.phone);
      if (args.email !== undefined) data.email = str(args.email);
      if (args.address !== undefined) data.address = str(args.address);
      if (args.taxNumber !== undefined) data.taxNumber = str(args.taxNumber);
      if (args.isActive !== undefined) data.isActive = Boolean(args.isActive);
      if (Object.keys(data).length === 0) return { error: 'يجب تمرير حقل واحد على الأقل' };
      const res = await purchasesApi.updateSupplier(supplierId, ctx.companyId, data);
      if (!res.success) return { error: res.error || 'فشل تعديل المورد' };
      return { updated: true, supplierId, ...data };
    },
  },

  // ─── ─── Purchases: Update Invoice ─────────────────────────────────────── ───
  {
    name: 'purchases.update_invoice',
    labelAr: 'تعديل فاتورة مشتريات',
    descriptionAr: 'يُعدّل بيانات فاتورة مشتريات موجودة (الملاحظات أو الحالة فقط). لا يعدّل المبالغ المدفوعة أو الخصم (استخدم سند صرف مع invoiceId للدفع، وشاشة المشتريات للخصم). استخدم purchases.get_invoices أولاً لإيجاد invoiceId.',
    permission: 'purchases.edit',
    dangerLevel: 'write',
    parameters: {
      type: 'object',
      properties: {
        invoiceId: { type: 'string', description: 'معرف فاتورة المشتريات (UUID)' },
        notes: { type: 'string', description: 'ملاحظات (اختياري)' },
        reference: { type: 'string', description: 'رقم المرجع الورقي (اختياري)' },
        status: { type: 'string', enum: ['draft', 'cancelled'], description: 'الحالة (اختياري)' },
      },
      required: ['invoiceId'],
    },
    summarizeArgs: (a) => `تعديل فاتورة مشتريات ${a.invoiceId}`,
    execute: async (args, ctx) => {
      const invoiceId = str(args.invoiceId);
      if (!invoiceId) return { error: 'invoiceId مطلوب — استخدم purchases.get_invoices أولاً' };
      // Money fields are not agent-editable (mirror of sales.update_invoice):
      // paid_amount without a voucher desyncs AP aging from cash/GL, and the
      // discount cannot be recomputed safely from stored totals.
      if (args.paidAmount !== undefined || args.discountAmount !== undefined) {
        return {
          error:
            'لا يمكن تعديل المبلغ المدفوع أو الخصم من هذه الأداة (قد تختل أعمار الديون أو يتعارض الإجمالي مع الضريبة). ' +
            'لتسجيل دفعة استخدم accounting.create_payment_voucher مع invoiceId وamountApplied، ولتعديل الخصم عدّل الفاتورة من شاشة المشتريات (تعيد حساب الإجمالي تلقائياً).',
        };
      }
      const data: Record<string, unknown> = {};
      if (args.notes !== undefined) if (args.reference !== undefined) data.reference = str(args.reference);
      data.notes = str(args.notes);
      if (args.status !== undefined) {
        const s = str(args.status);
        if (s && !['draft', 'cancelled'].includes(s)) return { error: 'الحالة يجب أن تكون draft أو cancelled' };
        data.status = s;
      }
      if (Object.keys(data).length === 0) return { error: 'يجب تمرير حقل واحد على الأقل للتعديل' };
      const res = await purchasesApi.updateInvoice(invoiceId, ctx.companyId, data);
      if (!res.success) return { error: res.error || 'فشل تعديل الفاتورة' };
      return { updated: true, invoiceId, ...data };
    },
  },

  // ─── ─── Purchases: Delete Invoice ────────────────────────────────────── ───
  {
    name: 'purchases.delete_invoice',
    labelAr: 'حذف فاتورة مشتريات',
    descriptionAr: 'يحذف فاتورة مشتريات في حالة draft. لا يمكن حذف فاتورة مرحلة أو مدفوعة.',
    permission: 'purchases.delete',
    dangerLevel: 'write',
    parameters: {
      type: 'object',
      properties: {
        invoiceId: { type: 'string', description: 'معرف فاتورة المشتريات (UUID)' },
        reason: { type: 'string', description: 'سبب الحذف (إلزامي — يُحفظ مع المستند المحذوف صورياً)' },
      },
      required: ['invoiceId', 'reason'],
    },
    summarizeArgs: (a) => `حذف فاتورة مشتريات ${a.invoiceId}`,
    execute: async (args, ctx) => {
      const invoiceId = str(args.invoiceId);
      if (!invoiceId) return { error: 'invoiceId مطلوب' };
      const reason = str(args.reason);
      if (!reason) return { error: 'reason مطلوب — سبب الحذف إلزامي' };
      const res = await purchasesApi.deleteInvoice(invoiceId, ctx.companyId, reason, ctx.userId);
      if (!res.success) return { error: res.error || 'فشل حذف الفاتورة' };
      return { deleted: true, invoiceId };
    },
  },

  // ─── ─── Purchases: Update Order ───────────────────────────────────────── ───
  {
    name: 'purchases.update_order',
    labelAr: 'تعديل أمر شراء',
    descriptionAr: 'يُعدّل بيانات أمر شراء موجود (ملاحظات، الحالة). استخدم purchases.get_purchase_orders أولاً لإيجاد orderId.',
    permission: 'purchases.edit',
    dangerLevel: 'write',
    parameters: {
      type: 'object',
      properties: {
        orderId: { type: 'string', description: 'معرف أمر الشراء (UUID)' },
        notes: { type: 'string', description: 'ملاحظات (اختياري)' },
        reference: { type: 'string', description: 'رقم المرجع الورقي (اختياري)' },
        status: { type: 'string', enum: ['draft', 'confirmed', 'cancelled'], description: 'الحالة (اختياري)' },
      },
      required: ['orderId'],
    },
    summarizeArgs: (a) => `تعديل أمر شراء ${a.orderId}`,
    execute: async (args, ctx) => {
      const orderId = str(args.orderId);
      if (!orderId) return { error: 'orderId مطلوب — استخدم purchases.get_purchase_orders أولاً' };
      const data: Record<string, unknown> = {};
      if (args.notes !== undefined) if (args.reference !== undefined) data.reference = str(args.reference);
      data.notes = str(args.notes);
      if (args.status !== undefined) {
        const s = str(args.status);
        if (s && !['draft', 'confirmed', 'cancelled'].includes(s)) return { error: 'الحالة يجب أن تكون draft أو confirmed أو cancelled' };
        data.status = s;
      }
      if (Object.keys(data).length === 0) return { error: 'يجب تمرير حقل واحد على الأقل للتعديل' };
      const res = await purchasesApi.updateOrder(orderId, ctx.companyId, data);
      if (!res.success) return { error: res.error || 'فشل تعديل الأمر' };
      return { updated: true, orderId, ...data };
    },
  },

  // ─── ─── Purchases: Delete Order ───────────────────────────────────────── ───
  {
    name: 'purchases.delete_order',
    labelAr: 'حذف أمر شراء',
    descriptionAr: 'يحذف أمر شراء في حالة draft.',
    permission: 'purchases.delete',
    dangerLevel: 'write',
    parameters: {
      type: 'object',
      properties: {
        orderId: { type: 'string', description: 'معرف أمر الشراء (UUID)' },
      },
      required: ['orderId'],
    },
    summarizeArgs: (a) => `حذف أمر شراء ${a.orderId}`,
    execute: async (args, ctx) => {
      const orderId = str(args.orderId);
      if (!orderId) return { error: 'orderId مطلوب' };
      const res = await purchasesApi.deleteOrder(orderId, ctx.companyId);
      if (!res.success) return { error: res.error || 'فشل حذف الأمر' };
      return { deleted: true, orderId };
    },
  },

  // ─── ─── Purchases: Update Return ──────────────────────────────────────── ───
  {
    name: 'purchases.update_return',
    labelAr: 'تعديل مردود مشتريات',
    descriptionAr: 'يُعدّل بيانات مردود مشتريات موجود (ملاحظات، الحالة). استخدم purchases.get_returns أولاً لإيجاد returnId.',
    permission: 'purchases.edit',
    dangerLevel: 'write',
    parameters: {
      type: 'object',
      properties: {
        returnId: { type: 'string', description: 'معرف مردود المشتريات (UUID)' },
        notes: { type: 'string', description: 'ملاحظات (اختياري)' },
        reference: { type: 'string', description: 'رقم المرجع الورقي (اختياري)' },
        status: { type: 'string', enum: ['draft', 'cancelled'], description: 'الحالة (اختياري)' },
      },
      required: ['returnId'],
    },
    summarizeArgs: (a) => `تعديل مردود مشتريات ${a.returnId}`,
    execute: async (args, ctx) => {
      const returnId = str(args.returnId);
      if (!returnId) return { error: 'returnId مطلوب — استخدم purchases.get_returns أولاً' };
      const data: Record<string, unknown> = {};
      if (args.notes !== undefined) if (args.reference !== undefined) data.reference = str(args.reference);
      data.notes = str(args.notes);
      if (args.status !== undefined) {
        const s = str(args.status);
        if (s && !['draft', 'cancelled'].includes(s)) return { error: 'الحالة يجب أن تكون draft أو cancelled' };
        data.status = s;
      }
      if (Object.keys(data).length === 0) return { error: 'يجب تمرير حقل واحد على الأقل للتعديل' };
      const res = await purchasesApi.updateReturn(returnId, ctx.companyId, data);
      if (!res.success) return { error: res.error || 'فشل تعديل المردود' };
      return { updated: true, returnId, ...data };
    },
  },

  // ─── ─── Purchases: Delete Return ──────────────────────────────────────── ───
  {
    name: 'purchases.delete_return',
    labelAr: 'حذف مردود مشتريات',
    descriptionAr: 'يحذف مردود مشتريات في حالة draft.',
    permission: 'purchases.delete',
    dangerLevel: 'write',
    parameters: {
      type: 'object',
      properties: {
        returnId: { type: 'string', description: 'معرف مردود المشتريات (UUID)' },
        reason: { type: 'string', description: 'سبب الحذف (إلزامي — يُحفظ مع المستند المحذوف صورياً)' },
      },
      required: ['returnId', 'reason'],
    },
    summarizeArgs: (a) => `حذف مردود مشتريات ${a.returnId}`,
    execute: async (args, ctx) => {
      const returnId = str(args.returnId);
      if (!returnId) return { error: 'returnId مطلوب' };
      const reason = str(args.reason);
      if (!reason) return { error: 'reason مطلوب — سبب الحذف إلزامي' };
      const res = await purchasesApi.deleteReturn(returnId, ctx.companyId, reason, ctx.userId);
      if (!res.success) return { error: res.error || 'فشل حذف المردود' };
      return { deleted: true, returnId };
    },
  },

  // ─── ─── Purchases: Delete Supplier ────────────────────────────────────── ───
  {
    name: 'purchases.delete_supplier',
    labelAr: 'حذف مورد',
    descriptionAr: 'يحذف مورداً من النظام. إذا كان للمورد فواتير مرتبطة، الـ API يُرجع خطأ FK.',
    permission: 'purchases.delete',
    dangerLevel: 'write',
    parameters: {
      type: 'object',
      properties: {
        supplierId: { type: 'string', description: 'معرف المورد (UUID)' },
      },
      required: ['supplierId'],
    },
    summarizeArgs: (a) => `حذف مورد ${a.supplierId}`,
    execute: async (args, ctx) => {
      const supplierId = str(args.supplierId);
      if (!supplierId) return { error: 'supplierId مطلوب' };
      const res = await purchasesApi.deleteSupplier(supplierId, ctx.companyId);
      if (!res.success) return { error: res.error || 'فشل حذف المورد' };
      return { deleted: true, supplierId };
    },
  },
  // ─── Purchases: Convert order to invoice (missing write tool) ─────────────
  {
    name: 'purchases.convert_order_to_invoice',
    labelAr: 'تحويل أمر شراء إلى فاتورة',
    descriptionAr: 'يحوّل أمر شراء مفتوح (draft/sent/partially_received/received) إلى فاتورة مشتريات مسودة. الأمر يتحول إلى invoiced بعد النجاح.',
    permission: 'purchases.edit',
    dangerLevel: 'write',
    route: '/purchases/orders',
    parameters: {
      type: 'object',
      properties: { orderId: { type: 'string', description: 'معرف أمر الشراء (من search.purchase_orders)' } },
      required: ['orderId'],
    },
    summarizeArgs: (a) => `تحويل أمر شراء إلى فاتورة: ${String((a as Record<string, unknown>).orderId ?? '').slice(0, 8)}…`,
    execute: async (args, ctx) => {
      const orderId = str(args.orderId);
      if (!orderId) return { error: 'orderId مطلوب — استخدم search.purchase_orders أولاً' };
      const res = await purchasesApi.convertOrderToInvoice(orderId, ctx.companyId, ctx.userId);
      if (!res.success) return { error: res.error || 'فشل التحويل (قد يكون محوّلاً مسبقاً)' };
      return { converted: true, orderId, invoiceId: res.id };
    },
  },
];

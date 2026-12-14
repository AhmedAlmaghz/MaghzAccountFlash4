import type { ToolDefinition } from '../../types';
import { getNextDocumentNumber } from '@/core/api';
import { salesApi } from '@/modules/sales/api';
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
 * WRITE tools — المبيعات (13 أداة).
 * Split from the former monolithic writeTools.ts (Phase 77): identical
 * behaviour, smaller merge-conflict surface. Shared helpers in ./shared;
 * every tool stays behind its confirmation-card gate (dangerLevel:
 * 'write') with central audit logging in the tool executor.
 */

function today(): string {
  // LOCAL calendar day — UTC "today" is yesterday for GMT+3 between 00:00-03:00
  return localToday();
}
export const salesWriteTools: ToolDefinition[] = [
  // ─── ─── Sales ─────────────────────────────────────────────────────────────── ───
  {
    name: 'sales.create_customer',
    labelAr: 'إنشاء عميل',
    descriptionAr: 'ينشئ عميلاً جديداً بالاسم وبيانات اختيارية (هاتف، بريد، عنوان، رقم ضريبي) مع رصيد افتتاحي وحد ائتماني اختياريين. الرصيد الافتتاحي يُرحّل تلقائياً محاسبياً.',
    permission: 'sales.create',
    dangerLevel: 'write',
    route: '/sales/customers',
    parameters: {
      type: 'object',
      properties: {
        name: { type: 'string', description: 'اسم العميل (إلزامي)' },
        phone: { type: 'string' },
        email: { type: 'string' },
        address: { type: 'string' },
        taxNumber: { type: 'string', description: 'الرقم الضريبي' },
        openingBalance: { type: 'number', description: 'الرصيد الافتتاحي المستحق على العميل (يُرحّل تلقائياً عبر حساب الأرصدة الافتتاحية)' },
        openingDate: { type: 'string', description: 'تاريخ الرصيد الافتتاحي YYYY-MM-DD (اختياري — إن لم يُمرَّر يُستخدم تاريخ الإدخال/اليوم). يقبل أيضاً "15 أغسطس 2026" أو التاريخ الهجري ويُطبَّع تلقائياً' },
        creditLimit: { type: 'number', description: 'الحد الائتماني' },
      },
      required: ['name'],
    },
    summarizeArgs: (a) => `إنشاء عميل جديد: ${a.name}${a.openingBalance ? ` — رصيد افتتاحي: ${a.openingBalance}` : ''}${a.creditLimit ? ` — حد ائتماني: ${a.creditLimit}` : ''}`,
    execute: async (args, ctx) => {
      const name = str(args.name);
      if (!name) return { error: 'اسم العميل مطلوب' };
      const openingBalance = num(args.openingBalance);
      const res = await salesApi.createCustomer({
        companyId: ctx.companyId,
        name,
        phone: str(args.phone),
        email: str(args.email),
        address: str(args.address),
        taxNumber: str(args.taxNumber),
        creditLimit: args.creditLimit !== undefined ? num(args.creditLimit) : undefined,
        balance: 0,
        openingBalance: openingBalance > 0 ? openingBalance : undefined,
        openingDate: openingBalance > 0 ? str(args.openingDate) : undefined,
        isActive: true,
      }, ctx.userId);
      if (!res.success) return { error: res.error || 'فشل إنشاء العميل' };
      // The opening JE may fail AFTER the customer row is created: the API
      // reports that as `warning` (success + warning). Never claim the
      // opening balance was posted when it wasn't — the model would tell the
      // user their books are updated when they are not.
      return {
        created: true,
        customerId: res.id,
        name,
        ...(openingBalance > 0
          ? {
              openingBalance,
              openingDate: str(args.openingDate) || undefined,
              openingPosted: !res.warning,
              ...(res.warning ? { warning: res.warning } : { note: 'الرصيد الافتتاحي رُحّل تلقائياً (مدين المدينين / دائن الأرصدة الافتتاحية)' }),
            }
          : {}),
        ...(res.warning && openingBalance <= 0 ? { warning: res.warning } : {}),
      };
    },
  },

  {
    name: 'sales.create_invoice',
    labelAr: 'إنشاء فاتورة مبيعات',
    descriptionAr: 'ينشئ فاتورة مبيعات مسودة لعميل مع أصناف. الإجمالي والضريبة تُحسب تلقائياً حسب إعدادات الشركة. استخدم search.customers و search.products أولاً للحصول على المعرفات والأسعار. إذا قال المستخدم "نقدي/فوري/دفعت نقداً" مرّر paymentType="cash" + cashBoxId (من search.cash_boxes).',
    permission: 'sales.create',
    dangerLevel: 'write',
    parameters: {
      type: 'object',
      properties: {
        customerId: { type: 'string', description: 'معرف العميل (من search.customers)' },
        date: { type: 'string', description: 'تاريخ الفاتورة YYYY-MM-DD (افتراضي اليوم)' },
        dueDate: { type: 'string', description: 'تاريخ الاستحقاق YYYY-MM-DD (اختياري — للآجل)' },
        paymentType: { type: 'string', enum: ['cash', 'credit'], description: 'نوع الدفع: cash = نقدي (يُقيَّد على الخزنة عند الترحيل ولا يُسجَّل دين على العميل)، credit = آجل (افتراضي — يُقيَّد على المدينين)' },
        cashBoxId: { type: 'string', description: 'معرف الخزنة (من search.cash_boxes) — مطلوب عملياً عند paymentType=cash لتحديد الخزنة المقبوض فيها' },
        notes: { type: 'string' },
        reference: { type: 'string', description: 'رقم المرجع الورقي (اختياري)' },
        lines: LINES_SCHEMA,
        discountPercent: { type: 'number', description: 'خصم الفاتورة كنسبة تحت المجموع الفرعي (0-100) — إما هو أو discountAmount، النسبة تتقدم عند تمرير كليهما' },
        discountAmount: { type: 'number', description: 'خصم الفاتورة كمبلغ ثابت تحت المجموع الفرعي — إما هو أو discountPercent' },
      },
      required: ['customerId', 'lines'],
    },
    summarizeArgs: async (a, ctx) => {
      const base = await summarizeDocLinesAsync('إنشاء فاتورة مبيعات (مسودة)', a.lines, {
        companyId: ctx?.companyId,
        mode: 'sale',
        args: a,
      });
      return a.paymentType === 'cash' ? `${base} — نقدي` : base;
    },
    execute: async (args, ctx) => {
      const customerId = str(args.customerId);
      if (!customerId) return { error: 'customerId مطلوب — استخدم search.customers أولاً' };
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
      const docNumber = await getNextDocumentNumber(ctx.companyId, 'sales_invoice');
      if (!docNumber.success || !docNumber.number) return { error: docNumber.error || 'فشل توليد رقم الفاتورة' };

      let resolved = await resolveLineUnits(ctx.companyId, 'sale', parsed);
      if ('error' in resolved) return { error: resolved.error };
      // Unspecified prices auto-fill: this customer's last transacted
      // price, then the product/unit card default (server truth).
      const priced = await applyPartyLastPrices(ctx.companyId, 'sale', resolved, customerId);
      if ('error' in priced) return { error: priced.error };
      resolved = priced;
      // Phase A-1 (0007): per-line discount/VAT columns were DROPPED from
      // sales_invoice_lines — both values live on the invoice head now.
      // resolveLineUnits still returns them as 0 for the shared ResolvedLine
      // shape, so spreading `{...l}` shipped two dead keys on every line.
      // Map explicitly: the wire payload must match the real schema.
      const lines = resolved.map((l) => ({
        productId: l.productId,
        quantity: l.quantity,
        unitId: l.unitId,
        unitFactor: l.unitFactor,
        baseQuantity: l.baseQuantity,
        unitPrice: l.unitPrice,
        lineTotal: round2(l.quantity * l.unitPrice),
      }));
      const subtotal = round2(lines.reduce((s, l) => s + l.lineTotal, 0));
      const lineDiscountTotal = 0;
      // Header discount under the subtotal — same arithmetic as the forms.
      if (num(args.discountPercent) < 0 || num(args.discountAmount) < 0) {
        return { error: 'خصم الفاتورة لا يمكن أن يكون سالباً' };
      }
      const { headerDisc, discountSkipped } = computeHeaderDiscount(subtotal, args as Record<string, unknown>, tax.showDiscount);
      const netSubtotal = round2(subtotal - headerDisc);
      const discountTotal = round2(lineDiscountTotal + headerDisc);
      const vatAmount = tax.showVat ? round2((netSubtotal * tax.vatRate) / 100) : 0;
      const totalAmount = round2(netSubtotal + vatAmount);

      const res = await salesApi.createInvoice({
        companyId: ctx.companyId,
        invoiceNumber: docNumber.number,
        customerId,
        date: str(args.date) || today(),
        dueDate: str(args.dueDate),
        subtotal,
        discountAmount: discountTotal,
        vatAmount,
        totalAmount,
        paidAmount: 0,
        status: 'draft',
        // CASH invoice: the invoice itself is the payment — paidAmount is set
        // at posting time (Dr treasury / Cr sales), the customer owes nothing.
        paymentType,
        cashBoxId: paymentType === 'cash' ? cashBoxId : undefined,
        reference: str(args.reference),
        notes: str(args.notes),
        lines,
        // P0-9 idempotency: forward ctx.idempotencyKey (computed in toolExecutor
        // from tool + stable args) so retries never duplicate the invoice.
        ...(ctx.idempotencyKey ? { idempotencyKey: ctx.idempotencyKey } : {}),
      }, ctx.userId);
      if (!res.success) return { error: res.error || 'فشل إنشاء الفاتورة' };
      const mismatchNotes = resolved.flatMap((l) => [l.priceMismatchNote, l.priceNote].filter((n): n is string => !!n));
      return {
        created: true,
        invoiceId: res.id,
        invoiceNumber: docNumber.number,
        status: 'draft',
        paymentType,
        subtotal,
        discountAmount: discountTotal,
        ...(headerDisc > 0 ? { headerDiscount: headerDisc } : {}),
        vatAmount,
        totalAmount,
        ...(tax.showVat
          ? {}
          : { vatSkipped: true, vatNote: 'الضريبة معطلة في إعدادات الشركة (invoice.showVat) — سُجلت الفاتورة بدون ضريبة' }),
        ...(tax.vatUnset && tax.showVat ? { vatUnset: true, vatUnsetNote: 'تعذر قراءة نسبة الضريبة من الإعدادات — سُجلت بدون ضريبة؛ أكّد النسبة مع المستخدم إن لزم' } : {}),
        ...(discountSkipped
          ? { discountSkipped: true, discountNote: 'الخصم معطل في إعدادات الشركة (invoice.showDiscount) — سُجلت الفاتورة بدون خصم' }
          : {}),
        ...(mismatchNotes.length > 0 ? { priceMismatchNotes: mismatchNotes } : {}),
        note: paymentType === 'cash'
          ? 'فاتورة نقدية (مسودة) — استخدم sales.post_invoice لترحيلها؛ سيُقيَّد المبلغ على الخزنة لا على العميل'
          : 'الفاتورة مسودة — استخدم sales.post_invoice لترحيلها عند طلب المستخدم',
      };
    },
  },

  {
    name: 'sales.post_invoice',
    labelAr: 'ترحيل فاتورة مبيعات',
    descriptionAr: 'يرحّل فاتورة مبيعات مسودة (تصبح نافذة محاسبياً). الآجل: يُقيَّد على المدينين ويُحدَّث رصيد العميل. النقدية: يُقيَّد على خزنة الفاتورة ولا يُسجَّل أي دين على العميل. يتطلب معرف الفاتورة — من sales.get_invoices.',
    permission: 'sales.post',
    dangerLevel: 'post',
    parameters: {
      type: 'object',
      properties: {
        invoiceId: { type: 'string', description: 'معرف الفاتورة (UUID) أو رقمها البشري (INV-0001) — من sales.get_invoices' },
      },
      required: ['invoiceId'],
    },
    summarizeArgs: (a) => `ترحيل فاتورة مبيعات (المعرف: ${String(a.invoiceId).slice(0, 8)}…)`,
    execute: async (args, ctx) => {
      const raw = str(args.invoiceId);
      if (!raw) return { error: 'invoiceId مطلوب' };
      const resolved = await resolveInvoiceId(ctx.companyId, 'sales', raw);
      if (!resolved.id) return { error: resolved.error };
      const invoiceId = resolved.id;
      const res = await salesApi.postInvoice(invoiceId, ctx.companyId);
      if (!res.success) return { error: res.error || 'فشل الترحيل' };
      return { posted: true, invoiceId };
    },
  },

  {
    name: 'sales.create_quotation',
    labelAr: 'إنشاء عرض سعر',
    descriptionAr: 'ينشئ عرض سعر جديد لعميل مع أصناف. استخدم search.customers و search.products أولاً.',
    permission: 'sales.create',
    dangerLevel: 'write',
    parameters: {
      type: 'object',
      properties: {
        customerId: { type: 'string', description: 'معرف العميل (من search.customers)' },
        expiryDate: { type: 'string', description: 'تاريخ انتهاء العرض YYYY-MM-DD (اختياري)' },
        notes: { type: 'string' },
        reference: { type: 'string', description: 'رقم المرجع الورقي (اختياري)' },
        lines: LINES_SCHEMA,
      },
      required: ['customerId', 'lines'],
    },
    summarizeArgs: (a) => `إنشاء عرض سعر بعدد أصناف: ${Array.isArray(a.lines) ? a.lines.length : 0}`,
    execute: async (args, ctx) => {
      const customerId = str(args.customerId);
      if (!customerId) return { error: 'customerId مطلوب' };
      const parsed = parseLines(args.lines);
      if ('error' in parsed) return { error: parsed.error };

      const docNumber = await getNextDocumentNumber(ctx.companyId, 'quotation');
      if (!docNumber.success || !docNumber.number) return { error: docNumber.error || 'فشل توليد رقم العرض' };

      let resolved = await resolveLineUnits(ctx.companyId, 'sale', parsed);
      if ('error' in resolved) return { error: resolved.error };
      // Unspecified prices auto-fill: this customer's last transacted
      // price, then the product/unit card default (server truth).
      const priced = await applyPartyLastPrices(ctx.companyId, 'sale', resolved, customerId);
      if ('error' in priced) return { error: priced.error };
      resolved = priced;
      const lines = resolved.map((l) => ({
        productId: l.productId,
        quantity: l.quantity,
        unitId: l.unitId,
        unitFactor: l.unitFactor,
        baseQuantity: l.baseQuantity,
        unitPrice: l.unitPrice,
        discountPercent: l.discountPercent,
        lineTotal: round2(l.quantity * l.unitPrice * (1 - l.discountPercent / 100)),
      }));
      const totalAmount = round2(lines.reduce((s, l) => s + l.lineTotal, 0));

      const res = await salesApi.createQuotation({
        companyId: ctx.companyId,
        quotationNumber: docNumber.number,
        customerId,
        date: today(),
        expiryDate: str(args.expiryDate),
        totalAmount,
        status: 'draft',
        reference: str(args.reference),
        notes: str(args.notes),
        lines,
      }, ctx.userId);
      if (!res.success) return { error: res.error || 'فشل إنشاء العرض' };
      return { created: true, quotationId: res.id, quotationNumber: docNumber.number, totalAmount };
    },
  },

  // ─── ─── Sales Returns ─────────────────────────────────────────────────────── ───
  {
    name: 'sales.create_sales_return',
    labelAr: 'إنشاء مردود مبيعات',
    descriptionAr: 'ينشئ مردود مبيعات (مرتجع) لفاتورة مبيعات. استخدم sales.get_invoices و search.products أولاً.',
    permission: 'sales.create',
    dangerLevel: 'write',
    parameters: {
      type: 'object',
      properties: {
        customerId: { type: 'string', description: 'معرف العميل (من search.customers)' },
        invoiceId: { type: 'string', description: 'معرف الفاتورة الأصلية (اختياري)' },
        reason: { type: 'string', description: 'سبب المرتجع' },
        notes: { type: 'string' },
        reference: { type: 'string', description: 'رقم المرجع الورقي (اختياري)' },
        lines: {
          type: 'array',
          description: 'الأصناف المرتجعة. استخدم search.products للحصول على المعرفات.',
          items: {
            type: 'object',
            properties: {
              productId: { type: 'string', description: 'معرف المنتج (من search.products)' },
              quantity: { type: 'number', description: 'الكمية المرتجعة بالوحدة المختارة' },
              unitPrice: { type: 'number', description: 'سعر الوحدة كما ذكره المستخدم فقط — اختياري؛ عند تركه يُستخدم آخر سعر بيع لهذا العميل ثم سعر كرت الصنف' },
              unitId: { type: 'string', description: 'معرف وحدة المنتج (من search.product_units) — اختياري' },
            },
            required: ['productId', 'quantity'],
          },
        },
      },
      required: ['customerId', 'lines'],
    },
    summarizeArgs: (a) => `إنشاء مردود مبيعات بعدد أصناف: ${Array.isArray(a.lines) ? a.lines.length : 0}${a.reason ? ` — سبب: ${a.reason}` : ''}`,
    execute: async (args, ctx) => {
      const customerId = str(args.customerId);
      if (!customerId) return { error: 'customerId مطلوب' };
      const rawLines = args.lines;
      if (!Array.isArray(rawLines) || rawLines.length === 0) return { error: 'يجب تمرير صنف واحد على الأقل في lines' };
      const parsedReturn = parseLines(rawLines);
      if ('error' in parsedReturn) return { error: parsedReturn.error };
      let resolvedReturn = await resolveLineUnits(ctx.companyId, 'sale', parsedReturn);
      if ('error' in resolvedReturn) return { error: resolvedReturn.error };
      const pricedReturn = await applyPartyLastPrices(ctx.companyId, 'sale', resolvedReturn, customerId);
      if ('error' in pricedReturn) return { error: pricedReturn.error };
      resolvedReturn = pricedReturn;
      const lines = resolvedReturn.map((l) => ({
        productId: l.productId,
        quantity: l.quantity,
        unitId: l.unitId,
        unitFactor: l.unitFactor,
        baseQuantity: l.baseQuantity,
        unitPrice: l.unitPrice,
        lineTotal: round2(l.quantity * l.unitPrice),
      }));

      const docNumber = await getNextDocumentNumber(ctx.companyId, 'sales_return');
      if (!docNumber.success || !docNumber.number) return { error: docNumber.error || 'فشل توليد رقم المردود' };

      const tax = await getInvoiceTaxConfig(ctx.companyId);
      const subtotal = round2(lines.reduce((s, l) => s + l.lineTotal, 0));
      const vatAmount = round2(subtotal * tax.vatRate / 100);
      const totalAmount = round2(subtotal + vatAmount);

      const res = await salesApi.createReturn({
        companyId: ctx.companyId,
        returnNumber: docNumber.number,
        customerId,
        // P1 fix (mirrors purchases.create_purchase_return): the schema is
        // `z.string().uuid().optional()` — a '' fallback fails validation
        // for EVERY return without a source invoice. Pass undefined instead.
        invoiceId: str(args.invoiceId) || undefined,
        date: today(),
        subtotal,
        vatAmount,
        totalAmount,
        reason: str(args.reason) || '',
        status: 'draft',
        reference: str(args.reference),
        notes: str(args.notes),
        lines,
      }, ctx.userId);
      if (!res.success) return { error: res.error || 'فشل إنشاء المردود' };
      const mismatchNotesRet = resolvedReturn.flatMap((l) => [l.priceMismatchNote, l.priceNote].filter((n): n is string => !!n));
      return {
        created: true,
        returnId: res.id,
        returnNumber: docNumber.number,
        totalAmount,
        ...(tax.showVat
          ? {}
          : { vatSkipped: true, vatNote: 'الضريبة معطلة في إعدادات الشركة (invoice.showVat) — سُجل المردود بدون ضريبة' }),
        ...(tax.vatUnset && tax.showVat ? { vatUnset: true, vatUnsetNote: 'تعذر قراءة نسبة الضريبة من الإعدادات — سُجل بدون ضريبة؛ أكّد النسبة مع المستخدم إن لزم' } : {}),
        ...(mismatchNotesRet.length > 0 ? { priceMismatchNotes: mismatchNotesRet } : {}),
      };
    },
  },

  // ─── ─── Sales: Update Customer ───────────────────────────────────────── ───
  {
    name: 'sales.update_customer',
    labelAr: 'تعديل عميل',
    descriptionAr: 'يُعدّل بيانات عميل موجود (الاسم، الهاتف، البريد، العنوان، الرقم الضريبي، الحد الائتماني، الحالة). الرصيد محسوب من الدفتر ولا يُكتب مباشرة. استخدم search.customers أولاً لإيجاد customerId.',
    permission: 'sales.edit',
    dangerLevel: 'write',
    parameters: {
      type: 'object',
      properties: {
        customerId: { type: 'string', description: 'معرف العميل (UUID)' },
        name: { type: 'string', description: 'الاسم الجديد (اختياري)' },
        phone: { type: 'string', description: 'الهاتف (اختياري)' },
        email: { type: 'string', description: 'البريد الإلكتروني (اختياري)' },
        address: { type: 'string', description: 'العنوان (اختياري)' },
        taxNumber: { type: 'string', description: 'الرقم الضريبي (اختياري)' },
        creditLimit: { type: 'number', description: 'الحد الائتماني (اختياري)' },
        isActive: { type: 'boolean', description: 'نشط/غير نشط (اختياري)' },
      },
      required: ['customerId'],
    },
    summarizeArgs: (a) => `تعديل بيانات العميل ${a.customerId}${a.name ? ` — ${a.name}` : ''}`,
    execute: async (args, ctx) => {
      const customerId = str(args.customerId);
      if (!customerId) return { error: 'customerId مطلوب — استخدم search.customers أولاً' };
      // `balance` is a ledger-derived snapshot (statements/aging compute it).
      // Writing the legacy mirror here changed nothing the user sees and
      // desynced the column from the books.
      if (args.balance !== undefined) {
        return {
          error:
            'رصيد العميل محسوب من الفواتير والسندات ولا يُعدّل يدوياً من هذه الأداة. ' +
            'لتغيير الرصيد سجّل فاتورة/سنداً، أو عدّل الرصيد الافتتاحي عند الإنشاء قبل الترحيل.',
        };
      }
      const data: Record<string, unknown> = {};
      if (args.name !== undefined) data.name = str(args.name);
      if (args.phone !== undefined) data.phone = str(args.phone);
      if (args.email !== undefined) data.email = str(args.email);
      if (args.address !== undefined) data.address = str(args.address);
      if (args.taxNumber !== undefined) data.taxNumber = str(args.taxNumber);
      if (args.creditLimit !== undefined) data.creditLimit = num(args.creditLimit);
      if (args.isActive !== undefined) data.isActive = Boolean(args.isActive);
      if (Object.keys(data).length === 0) return { error: 'يجب تمرير حقل واحد على الأقل للتعديل' };
      const res = await salesApi.updateCustomer(customerId, ctx.companyId, data);
      if (!res.success) return { error: res.error || 'فشل تعديل العميل' };
      return { updated: true, customerId, ...data };
    },
  },

  // ─── ─── Sales: Post Return ───────────────────────────────────────────── ───
  {
    name: 'sales.post_return',
    labelAr: 'ترحيل مردود مبيعات',
    descriptionAr: 'يُرحّل مردود مبيعات من حالة draft إلى posted. يُحدّث رصيد العميل والمخزون تلقائياً. استخدم search.sales_invoices أولاً.',
    permission: 'sales.post',
    dangerLevel: 'post',
    parameters: {
      type: 'object',
      properties: {
        returnId: { type: 'string', description: 'معرف مردود المبيعات (UUID)' },
      },
      required: ['returnId'],
    },
    summarizeArgs: (a) => `ترحيل مردود مبيعات: ${a.returnId}`,
    execute: async (args, ctx) => {
      const returnId = str(args.returnId);
      if (!returnId) return { error: 'returnId مطلوب' };
      const res = await salesApi.postReturn(returnId, ctx.companyId);
      if (!res.success) return { error: res.error || 'فشل ترحيل المردود' };
      return { posted: true, returnId };
    },
  },

  // ─── ─── Sales: Update Invoice ──────────────────────────────────────── ───
  {
    name: 'sales.update_invoice',
    labelAr: 'تعديل فاتورة مبيعات',
    descriptionAr: 'يُعدّل حقول فاتورة مبيعات موجودة (الملاحظات، الحالة، الخصم، المبلغ المدفوع). لا يُمكن تعديل الأصناف أو العميل. استخدم sales.get_invoices أولاً.',
    permission: 'sales.edit',
    dangerLevel: 'write',
    parameters: {
      type: 'object',
      properties: {
        invoiceId: { type: 'string', description: 'معرف الفاتورة (UUID)' },
        notes: { type: 'string', description: 'ملاحظات جديدة (اختياري)' },
        reference: { type: 'string', description: 'رقم المرجع الورقي (اختياري)' },
        status: { type: 'string', enum: ['draft', 'cancelled'], description: 'الحالة الجديدة (draft أو cancelled فقط)' },
      },
      required: ['invoiceId'],
    },
    summarizeArgs: (a) => `تعديل الفاتورة ${a.invoiceId}`,
    execute: async (args, ctx) => {
      const invoiceId = str(args.invoiceId);
      if (!invoiceId) return { error: 'invoiceId مطلوب — استخدم sales.get_invoices أولاً' };
      // Money fields are intentionally NOT editable through the agent:
      //  - paidAmount without a receipt moves AR aging without cash/GL;
      //  - discountAmount cannot be recomputed safely from stored fields
      //    (discount_amount stores line + header discounts while subtotal is
      //    already net of line discounts), so the total would desync.
      // Direct the model to the correct workflows instead of corrupting books.
      if (args.paidAmount !== undefined || args.discountAmount !== undefined) {
        return {
          error:
            'لا يمكن تعديل المبلغ المدفوع أو الخصم من هذه الأداة (قد تختل أعمار الديون أو يتعارض الإجمالي مع الضريبة). ' +
            'لتسجيل دفعة استخدم accounting.create_receipt_voucher مع invoiceId وamountApplied، ولتعديل الخصم عدّل الفاتورة من شاشة المبيعات (تعيد حساب الإجمالي تلقائياً).',
        };
      }
      const data: Record<string, unknown> = {};
      if (args.reference !== undefined) data.reference = str(args.reference);
      if (args.notes !== undefined) data.notes = str(args.notes);
      if (args.status !== undefined) {
        const s = str(args.status);
        if (s && !['draft', 'cancelled'].includes(s)) return { error: 'الحالة يجب أن تكون draft أو cancelled' };
        data.status = s;
      }
      if (Object.keys(data).length === 0) return { error: 'يجب تمرير حقل واحد على الأقل للتعديل' };
      const res = await salesApi.updateInvoice(invoiceId, ctx.companyId, data);
      if (!res.success) return { error: res.error || 'فشل تعديل الفاتورة' };
      return { updated: true, invoiceId, ...data };
    },
  },

  // ─── ─── Sales: Delete Invoice ──────────────────────────────────────── ───
  {
    name: 'sales.delete_invoice',
    labelAr: 'حذف فاتورة مبيعات',
    descriptionAr: 'يحذف فاتورة مبيعات مسودة (draft). الـ API يرفض حذف الفواتير المرحلة. استخدم sales.get_invoices أولاً.',
    permission: 'sales.delete',
    dangerLevel: 'write',
    parameters: {
      type: 'object',
      properties: {
        invoiceId: { type: 'string', description: 'معرف الفاتورة (UUID)' },
        reason: { type: 'string', description: 'سبب الحذف (إلزامي — يُحفظ مع المستند المحذوف صورياً)' },
      },
      required: ['invoiceId', 'reason'],
    },
    summarizeArgs: (a) => `حذف فاتورة مبيعات: ${a.invoiceId}`,
    execute: async (args, ctx) => {
      const invoiceId = str(args.invoiceId);
      if (!invoiceId) return { error: 'invoiceId مطلوب — استخدم sales.get_invoices أولاً' };
      const reason = str(args.reason);
      if (!reason) return { error: 'reason مطلوب — سبب الحذف إلزامي' };
      const res = await salesApi.deleteInvoice(invoiceId, ctx.companyId, reason, ctx.userId);
      if (!res.success) return { error: res.error || 'فشل حذف الفاتورة' };
      return { deleted: true, invoiceId };
    },
  },

  // ─── ─── Sales: Update Quotation ────────────────────────────────────── ───
  {
    name: 'sales.update_quotation',
    labelAr: 'تعديل عرض سعر',
    descriptionAr: 'يُعدّل حقول عرض سعر موجود (الملاحظات، الحالة، تاريخ الانتهاء). استخدم sales.get_quotations أولاً.',
    permission: 'sales.edit',
    dangerLevel: 'write',
    parameters: {
      type: 'object',
      properties: {
        quotationId: { type: 'string', description: 'معرف عرض السعر (UUID)' },
        notes: { type: 'string', description: 'ملاحظات جديدة (اختياري)' },
        status: { type: 'string', enum: ['draft', 'accepted', 'rejected'], description: 'الحالة الجديدة (اختياري)' },
        validUntil: { type: 'string', description: 'تاريخ الانتهاء YYYY-MM-DD (اختياري)' },
      },
      required: ['quotationId'],
    },
    summarizeArgs: (a) => `تعديل عرض سعر ${a.quotationId}`,
    execute: async (args, ctx) => {
      const quotationId = str(args.quotationId);
      if (!quotationId) return { error: 'quotationId مطلوب — استخدم sales.get_quotations أولاً' };
      const data: Record<string, unknown> = {};
      if (args.notes !== undefined) data.notes = str(args.notes);
      if (args.status !== undefined) {
        const s = str(args.status);
        if (s && !['draft', 'accepted', 'rejected'].includes(s)) return { error: 'الحالة يجب أن تكون draft أو accepted أو rejected' };
        data.status = s;
      }
      if (args.validUntil !== undefined) data.expiryDate = String(args.validUntil);
      if (Object.keys(data).length === 0) return { error: 'يجب تمرير حقل واحد على الأقل للتعديل' };
      const res = await salesApi.updateQuotation(quotationId, ctx.companyId, data);
      if (!res.success) return { error: res.error || 'فشل تعديل عرض السعر' };
      return { updated: true, quotationId, ...data };
    },
  },

  // ─── ─── Sales: Delete Quotation ────────────────────────────────────── ───
  {
    name: 'sales.delete_quotation',
    labelAr: 'حذف عرض سعر',
    descriptionAr: 'يحذف عرض سعر. استخدم sales.get_quotations أولاً.',
    permission: 'sales.delete',
    dangerLevel: 'write',
    parameters: {
      type: 'object',
      properties: {
        quotationId: { type: 'string', description: 'معرف عرض السعر (UUID)' },
      },
      required: ['quotationId'],
    },
    summarizeArgs: (a) => `حذف عرض سعر: ${a.quotationId}`,
    execute: async (args, ctx) => {
      const quotationId = str(args.quotationId);
      if (!quotationId) return { error: 'quotationId مطلوب — استخدم sales.get_quotations أولاً' };
      const res = await salesApi.deleteQuotation(quotationId, ctx.companyId);
      if (!res.success) return { error: res.error || 'فشل حذف عرض السعر' };
      return { deleted: true, quotationId };
    },
  },

  // ─── ─── Sales: Update Return ───────────────────────────────────────── ───
  {
    name: 'sales.update_return',
    labelAr: 'تعديل مردود مبيعات',
    descriptionAr: 'يُعدّل حقول مردود مبيعات موجود (الملاحظات، الحالة). استخدم sales.get_returns أولاً.',
    permission: 'sales.edit',
    dangerLevel: 'write',
    parameters: {
      type: 'object',
      properties: {
        returnId: { type: 'string', description: 'معرف المردود (UUID)' },
        notes: { type: 'string', description: 'ملاحظات جديدة (اختياري)' },
        status: { type: 'string', enum: ['draft', 'cancelled'], description: 'الحالة الجديدة (draft أو cancelled)' },
      },
      required: ['returnId'],
    },
    summarizeArgs: (a) => `تعديل مردود مبيعات ${a.returnId}`,
    execute: async (args, ctx) => {
      const returnId = str(args.returnId);
      if (!returnId) return { error: 'returnId مطلوب — استخدم sales.get_returns أولاً' };
      const data: Record<string, unknown> = {};
      if (args.notes !== undefined) data.notes = str(args.notes);
      if (args.status !== undefined) {
        const s = str(args.status);
        if (s && !['draft', 'cancelled'].includes(s)) return { error: 'الحالة يجب أن تكون draft أو cancelled' };
        data.status = s;
      }
      if (Object.keys(data).length === 0) return { error: 'يجب تمرير حقل واحد على الأقل للتعديل' };
      const res = await salesApi.updateReturn(returnId, ctx.companyId, data);
      if (!res.success) return { error: res.error || 'فشل تعديل المردود' };
      return { updated: true, returnId, ...data };
    },
  },

  // ─── ─── Sales: Delete Return ───────────────────────────────────────── ───
  {
    name: 'sales.delete_return',
    labelAr: 'حذف مردود مبيعات',
    descriptionAr: 'يحذف مردود مبيعات مسودة (draft). الـ API يرفض حذف المردودات المرحلة. استخدم sales.get_returns أولاً.',
    permission: 'sales.delete',
    dangerLevel: 'write',
    parameters: {
      type: 'object',
      properties: {
        returnId: { type: 'string', description: 'معرف المردود (UUID)' },
        reason: { type: 'string', description: 'سبب الحذف (إلزامي — يُحفظ مع المستند المحذوف صورياً)' },
      },
      required: ['returnId', 'reason'],
    },
    summarizeArgs: (a) => `حذف مردود مبيعات: ${a.returnId}`,
    execute: async (args, ctx) => {
      const returnId = str(args.returnId);
      if (!returnId) return { error: 'returnId مطلوب — استخدم sales.get_returns أولاً' };
      const reason = str(args.reason);
      if (!reason) return { error: 'reason مطلوب — سبب الحذف إلزامي' };
      const res = await salesApi.deleteReturn(returnId, ctx.companyId, reason, ctx.userId);
      if (!res.success) return { error: res.error || 'فشل حذف المردود' };
      return { deleted: true, returnId };
    },
  },
  // ─── Sales: Convert quotation to invoice (missing write tool) ─────────────
  {
    name: 'sales.convert_quotation_to_invoice',
    labelAr: 'تحويل عرض سعر إلى فاتورة',
    descriptionAr: 'يحوّل عرض أسعار قبول (draft/sent/accepted) إلى فاتورة مبيعات مسودة. العرض يتحول إلى converted بعد النجاح.',
    permission: 'sales.post',
    dangerLevel: 'write',
    route: '/sales/quotations',
    parameters: {
      type: 'object',
      properties: { quotationId: { type: 'string', description: 'معرف عرض السعر (من search.quotations)' } },
      required: ['quotationId'],
    },
    summarizeArgs: (a) => `تحويل عرض سعر إلى فاتورة: ${String((a as Record<string, unknown>).quotationId ?? '').slice(0, 8)}…`,
    execute: async (args, ctx) => {
      const quotationId = str(args.quotationId);
      if (!quotationId) return { error: 'quotationId مطلوب — استخدم search.quotations أولاً' };
      const q = await salesApi.getQuotationById(quotationId, ctx.companyId);
      if (!q.success || !q.data) return { error: q.error || 'عرض السعر غير موجود' };
      const { date, ...rest } = q.data as unknown as Record<string, unknown>;
      const invoiceData = {
        ...rest,
        companyId: ctx.companyId,
        date: typeof date === 'string' ? date : today(),
        lines: [],
      } as never;
      const res = await salesApi.convertQuotationToInvoice(quotationId, ctx.companyId, invoiceData, ctx.userId);
      if (!res.success) return { error: res.error || 'فشل التحويل (قد يكون محوّلاً مسبقاً)' };
      return { converted: true, quotationId, invoiceId: res.id };
    },
  },
];

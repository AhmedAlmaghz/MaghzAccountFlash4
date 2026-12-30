import type { ToolDefinition } from '../types';
import { parseFlexibleNumber } from '../engine/argNormalizers';
import { localToday } from '../engine/dateUtils';
import { toDateString } from '@/core/utils/mapPgRow';
import { salesApi } from '@/modules/sales/api';
import { purchasesApi } from '@/modules/purchases/api';
import { crmApi } from '@/modules/crm/api';
import { inventoryApi } from '@/modules/inventory/api';
import { getNextDocumentNumber } from '@/core/api';
import { getInvoiceTaxConfig, computeHeaderDiscount, parseLines, resolveLineUnits, applyPartyLastPrices, summarizeDocLinesAsync, LINES_SCHEMA } from './writeTools/shared';
import { guardedQuery } from './reportCommon';

// ─── Helpers (mirror writeTools.ts) ───────────────────────────────────────

function num(v: unknown): number {
  // Flexible parsing: Arabic-Indic digits, thousands separators, currency words
  return parseFlexibleNumber(v) ?? 0;
}

function str(v: unknown): string | undefined {
  return typeof v === 'string' && v.trim() ? v.trim() : undefined;
}

function today(): string {
  // LOCAL calendar day — UTC "today" is yesterday for GMT+3 between 00:00-03:00
  return localToday();
}

import { roundMoney } from '@/core/utils/locale';

// Company-precision rounding (0 allowed) — same contract as writeTools/shared.
const round2 = (v: number) => roundMoney(v);

// Confirmation summaries reuse the single shared implementation (company
// currency + unit note) — the local copy printed a hardcoded "ر.ي".

/**
 * Multi-step wizard tools. Line parsing + unit resolution come from
 * writeTools/shared (single source of truth) so wizards inherit unitId
 * support and snapshot logic automatically.
 */

/**
 * Multi-step wizard tools.
 *
 * Each wizard chains multiple atomic API calls into a single confirmation step.
 * On failure mid-chain, earlier steps are rolled back if possible.
 */

export const wizardTools: ToolDefinition[] = [
  // ─── Sales: Create + Post Invoice ─────────────────────────────────────
  {
    name: 'sales.create_and_post_invoice',
    labelAr: 'إنشاء وترحيل فاتورة مبيعات',
    descriptionAr: 'ينشئ فاتورة مبيعات ويرحّلها فوراً (مسودة ← مرحّلة) في خطوة واحدة. الإجمالي والضريبة يُحتسبان تلقائياً. استخدم ai.resolve_entities (kind=customer) و ai.resolve_entities (kind=product) أولاً. إذا قال المستخدم "نقدي/فوري/دفع حالاً" مرّر paymentType="cash" + cashBoxId (من search.cash_boxes) — النقدية تُقيَّد على الخزنة ولا يُسجَّل دين على العميل.',
    permission: 'sales.post',
    alsoRequires: ['sales.create'], // Phase-1 composite gate: primary alone must not widen authority
    dangerLevel: 'write',
    parameters: {
      type: 'object',
      properties: {
        customerId: { type: 'string', description: 'معرف العميل (من ai.resolve_entities (kind=customer))' },
        dueDate: { type: 'string', description: 'تاريخ الاستحقاق YYYY-MM-DD (اختياري — للآجل)' },
        paymentType: { type: 'string', enum: ['cash', 'credit'], description: 'نوع الدفع: cash = نقدي (يُقيَّد على الخزنة عند الترحيل ولا يُسجَّل دين على العميل)، credit = آجل (افتراضي)' },
        cashBoxId: { type: 'string', description: 'معرف الخزنة (من search.cash_boxes) — مطلوب عملياً عند paymentType=cash' },
        notes: { type: 'string' },
        reference: { type: 'string', description: 'رقم المرجع الورقي (اختياري)' },
        lines: LINES_SCHEMA,
        discountPercent: { type: 'number', description: 'خصم الفاتورة كنسبة تحت المجموع الفرعي (0-100) — إما هو أو discountAmount، النسبة تتقدم عند تمرير كليهما' },
        discountAmount: { type: 'number', description: 'خصم الفاتورة كمبلغ ثابت تحت المجموع الفرعي — إما هو أو discountPercent' },
      },
      required: ['customerId', 'lines'],
    },
    summarizeArgs: async (a, ctx) => {
      const base = await summarizeDocLinesAsync('إنشاء وترحيل فاتورة مبيعات', a.lines, {
        companyId: ctx?.companyId,
        mode: 'sale',
        args: a,
      });
      return a.paymentType === 'cash' ? `${base} — نقدي` : base;
    },
    execute: async (args, ctx) => {
      const customerId = str(args.customerId);
      if (!customerId) return { error: 'customerId مطلوب — استخدم ai.resolve_entities (kind=customer) أولاً' };
      const parsed = parseLines(args.lines);
      if ('error' in parsed) return { error: parsed.error };
      const paymentType = str(args.paymentType) === 'cash' ? 'cash' : 'credit';
      const cashBoxId = str(args.cashBoxId);
      if (paymentType === 'cash' && !cashBoxId) {
        return { error: 'cashBoxId مطلوب للفواتير النقدية — استخدم search.cash_boxes أولاً' };
      }

      // Company invoice settings win (same flags the invoice forms obey).
      const tax = await getInvoiceTaxConfig(ctx.companyId);
      const docNumber = await getNextDocumentNumber(ctx.companyId, 'sales_invoice');
      if (!docNumber.success || !docNumber.number) return { error: docNumber.error || 'فشل توليد رقم الفاتورة' };

      let resolved = await resolveLineUnits(ctx.companyId, 'sale', parsed);
      if ('error' in resolved) return { error: resolved.error };
      const priced = await applyPartyLastPrices(ctx.companyId, 'sale', resolved, customerId);
      if ('error' in priced) return { error: priced.error };
      resolved = priced;
      // P2 fix: the old code priced lines with the RAW parsed discount and
      // full vatRate even when the company DISABLED invoice discount/VAT
      // display (invoice.showDiscount/showVat) — the wizard silently recorded
      // tax the forms would never charge (and hid it via vatSkipped AFTER the
      // fact). Zero the disabled components BEFORE totals, like writeTools.
      const lines = resolved.map((l) => {
        const discountPercent = tax.showDiscount ? l.discountPercent : 0;
        const vatPercent = tax.showVat ? tax.vatRate : 0;
        const lineTotal = round2(l.quantity * l.unitPrice * (1 - discountPercent / 100));
        return { ...l, discountPercent, vatPercent, lineTotal };
      });
      const subtotal = round2(lines.reduce((s, l) => s + l.lineTotal, 0));
      const lineDiscountTotal = tax.showDiscount
        ? round2(resolved.reduce((s, l) => s + l.quantity * l.unitPrice * (l.discountPercent / 100), 0))
        : 0;
      if (num(args.discountPercent) < 0 || num(args.discountAmount) < 0) {
        return { error: 'خصم الفاتورة لا يمكن أن يكون سالباً' };
      }
      const { headerDisc, discountSkipped } = computeHeaderDiscount(subtotal, args as Record<string, unknown>, tax.showDiscount);
      const netSubtotal = round2(subtotal - headerDisc);
      const discountTotal = round2(lineDiscountTotal + headerDisc);
      const vatAmount = tax.showVat ? round2((netSubtotal * tax.vatRate) / 100) : 0;
      const totalAmount = round2(netSubtotal + vatAmount);

      // Step 1: Create draft invoice
      const createRes = await salesApi.createInvoice({
        companyId: ctx.companyId,
        invoiceNumber: docNumber.number,
        customerId,
        date: today(),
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
        // Phase-1 idempotency: retrying the wizard returns the existing
        // draft instead of duplicating it (forwarded ctx key).
        ...(ctx.idempotencyKey ? { idempotencyKey: ctx.idempotencyKey } : {}),
      });
      if (!createRes.success) return { error: createRes.error || 'فشل إنشاء الفاتورة' };
      const invoiceId = createRes.id;
      if (!invoiceId) return { error: 'تم إنشاء الفاتورة لكن لم يُرجع معرف' };

      // Step 2: Post the invoice
      const postRes = await salesApi.postInvoice(invoiceId, ctx.companyId);
      if (!postRes.success) {
        // Rollback: delete the draft invoice (P2: verified — an unchecked
        // delete that fails leaves an orphan draft the model thinks is gone).
        const rb = await salesApi.deleteInvoice(invoiceId, ctx.companyId, 'تراجع تلقائي: فشل ترحيل الفاتورة بعد إنشائها', ctx.userId);
        return {
          error: `تم إنشاء الفاتورة لكن فشل الترحيل: ${postRes.error}.` +
            (rb.success ? ' تم التراجع عن الإنشاء.' : ` تعذّر حذف المسودة تلقائياً — راجع الفاتورة ${docNumber.number} يدوياً.`),
          rolledBack: rb.success === true,
        };
      }

      return {
        success: true,
        invoiceId,
        invoiceNumber: docNumber.number,
        status: 'posted',
        paymentType,
        subtotal,
        discountAmount: discountTotal,
        ...(headerDisc > 0 ? { headerDiscount: headerDisc } : {}),
        vatAmount,
        totalAmount,
        ...((postRes as { cogsAmount?: number }).cogsAmount
          ? { cogsAmount: (postRes as { cogsAmount?: number }).cogsAmount }
          : {}),
        ...(tax.showVat
          ? {}
          : { vatSkipped: true, vatNote: 'الضريبة معطلة في إعدادات الشركة (invoice.showVat) — سُجلت الفاتورة بدون ضريبة' }),
        ...(discountSkipped
          ? { discountSkipped: true, discountNote: 'الخصم معطل في إعدادات الشركة (invoice.showDiscount) — سُجلت الفاتورة بدون خصم' }
          : {}),
        ...(resolved.some((l) => l.priceMismatchNote)
          ? { priceMismatchNotes: resolved.flatMap((l) => [l.priceMismatchNote, l.priceNote].filter((n): n is string => !!n)) }
          : {}),
        note: paymentType === 'cash'
          ? 'فاتورة نقدية مرحّلة — المبلغ مُقيَّد على الخزنة ولا يوجد دين على العميل'
          : undefined,
      };
    },
  },

  // ─── Purchases: Create + Post Invoice ─────────────────────────────────
  {
    name: 'purchases.create_and_post_invoice',
    labelAr: 'إنشاء وترحيل فاتورة مشتريات',
    descriptionAr: 'ينشئ فاتورة مشتريات ويرحّلها فوراً (مسودة ← مرحّلة) في خطوة واحدة. الإجمالي والضريبة يُحتسبان تلقائياً. استخدم ai.resolve_entities (kind=supplier) و ai.resolve_entities (kind=product) أولاً (سعر التكلفة costPrice). إذا قال المستخدم "نقدي/دفعت حالاً من الخزنة" مرّر paymentType="cash" + cashBoxId (من search.cash_boxes) — النقدية تُخصم من الخزنة ولا يُسجَّل دين للمورد.',
    permission: 'purchases.edit',
    alsoRequires: ['purchases.create'], // Phase-1 composite gate: primary alone must not widen authority
    dangerLevel: 'write',
    parameters: {
      type: 'object',
      properties: {
        supplierId: { type: 'string', description: 'معرف المورد (من ai.resolve_entities (kind=supplier))' },
        dueDate: { type: 'string', description: 'تاريخ الاستحقاق YYYY-MM-DD (اختياري — للآجل)' },
        paymentType: { type: 'string', enum: ['cash', 'credit'], description: 'نوع الدفع: cash = نقدي (يُخصم من الخزنة عند الترحيل ولا يُسجَّل دين للمورد)، credit = آجل (افتراضي)' },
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
      const base = await summarizeDocLinesAsync('إنشاء وترحيل فاتورة مشتريات', a.lines, {
        companyId: ctx?.companyId,
        mode: 'purchase',
        args: a,
      });
      return a.paymentType === 'cash' ? `${base} — نقدي` : base;
    },
    execute: async (args, ctx) => {
      const supplierId = str(args.supplierId);
      if (!supplierId) return { error: 'supplierId مطلوب — استخدم ai.resolve_entities (kind=supplier) أولاً' };
      const parsed = parseLines(args.lines);
      if ('error' in parsed) return { error: parsed.error };
      const paymentType = str(args.paymentType) === 'cash' ? 'cash' : 'credit';
      const cashBoxId = str(args.cashBoxId);
      if (paymentType === 'cash' && !cashBoxId) {
        return { error: 'cashBoxId مطلوب للفواتير النقدية — استخدم search.cash_boxes أولاً' };
      }

      // Company invoice settings win (same flags the invoice forms obey).
      const tax = await getInvoiceTaxConfig(ctx.companyId);
      const docNumber = await getNextDocumentNumber(ctx.companyId, 'purchase_invoice');
      if (!docNumber.success || !docNumber.number) return { error: docNumber.error || 'فشل توليد رقم الفاتورة' };

      let resolved = await resolveLineUnits(ctx.companyId, 'purchase', parsed);
      if ('error' in resolved) return { error: resolved.error };
      const priced = await applyPartyLastPrices(ctx.companyId, 'purchase', resolved, supplierId);
      if ('error' in priced) return { error: priced.error };
      resolved = priced;
      // P2 fix (mirrors the sales twin above): zero disabled tax components
      // BEFORE totals when the company disabled invoice discount/VAT display.
      const lines = resolved.map((l) => {
        const discountPercent = tax.showDiscount ? l.discountPercent : 0;
        const vatPercent = tax.showVat ? tax.vatRate : 0;
        const lineTotal = round2(l.quantity * l.unitPrice * (1 - discountPercent / 100));
        return { ...l, discountPercent, vatPercent, lineTotal };
      });
      const subtotal = round2(lines.reduce((s, l) => s + l.lineTotal, 0));
      const lineDiscountTotal = tax.showDiscount
        ? round2(resolved.reduce((s, l) => s + l.quantity * l.unitPrice * (l.discountPercent / 100), 0))
        : 0;
      if (num(args.discountPercent) < 0 || num(args.discountAmount) < 0) {
        return { error: 'خصم الفاتورة لا يمكن أن يكون سالباً' };
      }
      const { headerDisc, discountSkipped } = computeHeaderDiscount(subtotal, args as Record<string, unknown>, tax.showDiscount);
      const netSubtotal = round2(subtotal - headerDisc);
      const discountTotal = round2(lineDiscountTotal + headerDisc);
      const vatAmount = tax.showVat ? round2((netSubtotal * tax.vatRate) / 100) : 0;
      const totalAmount = round2(netSubtotal + vatAmount);

      // Step 1: Create draft invoice
      const createRes = await purchasesApi.createInvoice({
        companyId: ctx.companyId,
        invoiceNumber: docNumber.number,
        supplierId,
        date: today(),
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
        // Phase-1 idempotency (0013): retrying the wizard returns the
        // existing draft instead of duplicating it (sales parity).
        ...(ctx.idempotencyKey ? { idempotencyKey: ctx.idempotencyKey } : {}),
      });
      if (!createRes.success) return { error: createRes.error || 'فشل إنشاء الفاتورة' };
      const invoiceId = createRes.id;
      if (!invoiceId) return { error: 'تم إنشاء الفاتورة لكن لم يُرجع معرف' };

      // Step 2: Post the invoice
      const postRes = await purchasesApi.postInvoice(invoiceId, ctx.companyId);
      if (!postRes.success) {
        const rb = await purchasesApi.deleteInvoice(invoiceId, ctx.companyId, 'تراجع تلقائي: فشل ترحيل الفاتورة بعد إنشائها', ctx.userId);
        return {
          error: `تم إنشاء الفاتورة لكن فشل الترحيل: ${postRes.error}.` +
            (rb.success ? ' تم التراجع عن الإنشاء.' : ` تعذّر حذف المسودة تلقائياً — راجع الفاتورة ${docNumber.number} يدوياً.`),
          rolledBack: rb.success === true,
        };
      }

      return {
        success: true,
        invoiceId,
        invoiceNumber: docNumber.number,
        status: 'posted',
        paymentType,
        subtotal,
        discountAmount: discountTotal,
        ...(headerDisc > 0 ? { headerDiscount: headerDisc } : {}),
        vatAmount,
        totalAmount,
        ...(tax.showVat
          ? {}
          : { vatSkipped: true, vatNote: 'الضريبة معطلة في إعدادات الشركة (invoice.showVat) — سُجلت الفاتورة بدون ضريبة' }),
        ...(discountSkipped
          ? { discountSkipped: true, discountNote: 'الخصم معطل في إعدادات الشركة (invoice.showDiscount) — سُجلت الفاتورة بدون خصم' }
          : {}),
        ...(resolved.some((l) => l.priceMismatchNote)
          ? { priceMismatchNotes: resolved.flatMap((l) => [l.priceMismatchNote, l.priceNote].filter((n): n is string => !!n)) }
          : {}),
        note: paymentType === 'cash'
          ? 'فاتورة مشتريات نقدية مرحّلة — المبلغ مُخصم من الخزنة ولا توجد ذمة للمورد'
          : undefined,
      };
    },
  },

  // ─── CRM: Convert Lead → Customer (unified API — Phase A4) ──────────────
  {
    name: 'crm.convert_lead_to_customer',
    labelAr: 'تحويل عميل محتمل إلى عميل',
    descriptionAr: 'يحوّل عميلاً محتملاً (lead) إلى عميل (customer) في عملية ذرّية واحدة: ينشئ العميل (كود من التسلسل الموحد)، يحدّث حالة الـ lead إلى converted، ويمكنه إنشاء فرصة أولى بنفس العملية. استخدم ai.resolve_entities (kind=lead) أولاً.',
    permission: 'crm.create',
    dangerLevel: 'write',
    parameters: {
      type: 'object',
      properties: {
        leadId: { type: 'string', description: 'معرف العميل المحتمل (من ai.resolve_entities (kind=lead))' },
        address: { type: 'string', description: 'العنوان (اختياري)' },
        taxNumber: { type: 'string', description: 'الرقم الضريبي (اختياري)' },
        creditLimit: { type: 'number', description: 'حد الائتمان (اختياري، افتراضي 0)' },
        phone: { type: 'string', description: 'هاتف العميل (اختياري — يُستخدم من بيانات الـ lead)' },
        email: { type: 'string', description: 'بريد العميل (اختياري — يُستخدم من بيانات الـ lead)' },
        createOpportunity: { type: 'boolean', description: 'إنشاء فرصة أولى "فرصة [الاسم]" بنفس القيمة التقديرية (افتراضي false)' },
      },
      required: ['leadId'],
    },
    summarizeArgs: (a) => `تحويل عميل محتمل إلى عميل${a.createOpportunity === true ? ' + فرصة أولى' : ''} (المعرف: ${String(a.leadId).slice(0, 8)}…)`,
    execute: async (args, ctx) => {
      const leadId = str(args.leadId);
      if (!leadId) return { error: 'leadId مطلوب — استخدم ai.resolve_entities (kind=lead) أولاً' };

      // The unified API generates the customer code from document_sequences
      // and performs everything in ONE atomic CTE (Phase A4) — no manual
      // sequence call here anymore.
      const res = await crmApi.convertLeadToCustomer(leadId, ctx.companyId, {
        address: str(args.address) || undefined,
        taxNumber: str(args.taxNumber) || undefined,
        creditLimit: args.creditLimit !== undefined ? num(args.creditLimit) : 0,
        phone: str(args.phone) || undefined,
        email: str(args.email) || undefined,
        createOpportunity: args.createOpportunity === true,
      });
      if (!res.success) return { error: res.error || 'فشل تحويل العميل المحتمل' };

      return {
        success: true,
        customerId: res.id,
        customerCode: res.code,
        opportunityId: res.opportunityId,
        message: res.opportunityId
          ? 'تم التحويل إلى عميل وإنشاء فرصة أولى في عملية ذرّية واحدة'
          : 'تم تحويل العميل المحتمل إلى عميل بنجاح',
      };
    },
  },

  // ─── CRM: Qualify Lead → Opportunity + Follow-up Task (Phase C3) ─────────
  {
    name: 'crm.qualify_lead',
    labelAr: 'تأهيل عميل محتمل',
    descriptionAr: 'يزامن تأهيل عميل محتمل في سلسلة واحدة: يحدّث حالته إلى qualified، ينشئ فرصة بيعية من قيمته التقديرية، وينشئ مهمة متابعة بعد 3 أيام. عند فشل أي خطوة يتراجع عن السابقة (compensating rollback). استخدم ai.resolve_entities (kind=lead) أولاً.',
    permission: 'crm.create',
    dangerLevel: 'write',
    parameters: {
      type: 'object',
      properties: {
        leadId: { type: 'string', description: 'معرف العميل المحتمل (من ai.resolve_entities (kind=lead))' },
        opportunityName: { type: 'string', description: 'اسم الفرصة (افتراضي: "فرصة [اسم الـ lead]")' },
        value: { type: 'number', description: 'قيمة الفرصة (افتراضي: القيمة التقديرية للـ lead أو 0)' },
        probability: { type: 'number', description: 'نسبة النجاح 0-100 (افتراضي 50)' },
        followUpDays: { type: 'number', description: 'مهمة المتابعة بعد كم يوم (افتراضي 3)' },
        notes: { type: 'string', description: 'ملاحظات تُرفق بالفرصة والمهمة' },
      },
      required: ['leadId'],
    },
    summarizeArgs: (a) => `تأهيل عميل محتمل + إنشاء فرصة ومهمة متابعة (المعرف: ${String(a.leadId).slice(0, 8)}…)`,
    execute: async (args, ctx) => {
      const leadId = str(args.leadId);
      if (!leadId) return { error: 'leadId مطلوب — استخدم ai.resolve_entities (kind=lead) أولاً' };

      // Load the lead first (source of truth for name/value).
      const leadRes = await crmApi.getLeadById(leadId, ctx.companyId);
      if (!leadRes.success || !leadRes.data) return { error: leadRes.error || 'العميل المحتمل غير موجود' };
      const lead = leadRes.data;
      if (lead.status === 'converted') return { error: 'هذا العميل المحتمل محوَّل بالفعل — لا يمكن تأهيله' };

      // Step 1: qualify the lead.
      const qualifyRes = await crmApi.updateLead(leadId, ctx.companyId, { status: 'qualified' });
      if (!qualifyRes.success) return { error: qualifyRes.error || 'فشل تحديث حالة العميل المحتمل', step: 'qualify' };

      // Step 2: create the opportunity (rolled back on failure).
      const oppName = str(args.opportunityName) || `فرصة ${lead.name}`;
      const value = args.value !== undefined ? num(args.value) : (lead.estimatedValue || 0);
      const oppRes = await crmApi.createOpportunity({
        companyId: ctx.companyId,
        name: oppName,
        value,
        stage: 'new',
        probability: args.probability !== undefined ? num(args.probability) : 50,
        leadId,
        notes: str(args.notes) || undefined,
      });
      if (!oppRes.success) {
        // Compensating rollback: restore the lead's previous status.
        // P2 fix: verify the compensation — an unchecked restore that fails
        // leaves the lead qualified with no opportunity while the model
        // believes everything was rolled back.
        const rb = await crmApi.updateLead(leadId, ctx.companyId, { status: lead.status });
        return {
          error: oppRes.error || 'فشل إنشاء الفرصة' + (rb.success ? ' — تم التراجع عن التأهيل' : ' — وتعذّر التراجع عن التأهيل (راجع حالة العميل يدوياً)'),
          step: 'opportunity',
          rolledBack: rb.success === true,
          ...(rb.success ? {} : { cleanupError: rb.error || 'unknown' }),
        };
      }

      // Step 3: follow-up task due in N days (rolled back on failure).
      const followUpDays = args.followUpDays !== undefined ? Math.max(1, Math.round(num(args.followUpDays))) : 3;
      const due = new Date();
      due.setDate(due.getDate() + followUpDays);
      const taskRes = await crmApi.createTask({
        companyId: ctx.companyId,
        title: `متابعة: ${oppName}`,
        description: str(args.notes) || `متابعة العميل المحتمل ${lead.name} بعد التأهيل`,
        dueDate: toDateString(due) ?? today(),
        priority: 'medium',
        status: 'pending',
        leadId,
        opportunityId: oppRes.id,
      });
      if (!taskRes.success) {
        const rbOpp = oppRes.id ? await crmApi.deleteOpportunity(oppRes.id, ctx.companyId) : { success: true };
        const rbLead = await crmApi.updateLead(leadId, ctx.companyId, { status: lead.status });
        const fullyRolledBack = rbOpp.success === true && rbLead.success === true;
        return {
          error: taskRes.error || 'فشل إنشاء مهمة المتابعة' +
            (fullyRolledBack
              ? ' — تم التراجع الكامل'
              : ` — تراجع جزئي (حذف الفرصة: ${rbOpp.success ? 'تم' : 'فشل'}، استعادة العميل: ${rbLead.success ? 'تمت' : 'فشلت'}) — راجع السجلات يدوياً`),
          step: 'task',
          rolledBack: fullyRolledBack,
          ...(!fullyRolledBack ? { cleanupError: [rbOpp.success ? null : rbOpp.error, rbLead.success ? null : rbLead.error].filter(Boolean).join('; ') || 'unknown' } : {}),
        };
      }

      return {
        success: true,
        leadId,
        opportunityId: oppRes.id,
        taskId: taskRes.id,
        value,
        message: `تم التأهيل: الفرصة "${oppName}" أُنشئت مع مهمة متابعة بعد ${followUpDays} أيام`,
      };
    },
  },

  // ─── Inventory: Transfer Stock between warehouses ───────────────────────
  {
    name: 'inventory.transfer_stock',
    labelAr: 'تحويل مخزون بين مستودعين',
    descriptionAr: 'ينقل كمية محددة من منتج من مستودع إلى آخر. ينقص من المصدر ويزيد في الوجهة. استخدم ai.resolve_entities (kind=product) و ai.resolve_entities (kind=warehouse) أولاً.',
    permission: 'inventory.create',
    alsoRequires: ['inventory.edit'], // Phase-1 composite gate: primary alone must not widen authority
    dangerLevel: 'write',
    // One call moves stock AND books the transfer JE (completeStockTransfer).
    postsLedger: true,
    parameters: {
      type: 'object',
      properties: {
        productId: { type: 'string', description: 'معرف المنتج (من ai.resolve_entities (kind=product))' },
        fromWarehouseId: { type: 'string', description: 'معرف المستودع المصدر (من ai.resolve_entities (kind=warehouse))' },
        toWarehouseId: { type: 'string', description: 'معرف المستودع الوجهة (من ai.resolve_entities (kind=warehouse))' },
        quantity: { type: 'number', description: 'الكمية المنقولة (بالوحدة المذكورة أو الأساسية)' },
        unitId: { type: 'string', description: 'معرف وحدة المنتج (من search.product_units) — اختياري' },
        unitName: { type: 'string', description: 'اسم الوحدة نصاً (كرتون…) — بديل لـ unitId' },
      },
      required: ['productId', 'fromWarehouseId', 'toWarehouseId', 'quantity'],
    },
    summarizeArgs: (a) => `تحويل ${a.quantity} وحدة من مستودع إلى آخر (المنتج: ${String(a.productId).slice(0, 8)}…)`,
    execute: async (args, ctx) => {
      const productId = str(args.productId);
      const fromWarehouseId = str(args.fromWarehouseId);
      const toWarehouseId = str(args.toWarehouseId);
      const quantity = num(args.quantity);

      if (!productId) return { error: 'productId مطلوب — استخدم ai.resolve_entities (kind=product) أولاً' };
      if (!fromWarehouseId) return { error: 'fromWarehouseId مطلوب — استخدم ai.resolve_entities (kind=warehouse) أولاً' };
      if (!toWarehouseId) return { error: 'toWarehouseId مطلوب — استخدم ai.resolve_entities (kind=warehouse) أولاً' };
      if (fromWarehouseId === toWarehouseId) return { error: 'لا يمكن التحويل لنفس المستودع' };
      if (quantity <= 0) return { error: 'الكمية يجب أن تكون أكبر من صفر' };

      // M4: transfer_lines carries NO unit columns — resolve any named unit
      // to base HERE (same contract as inventory.create_stock_transfer).
      const { resolveBaseQty } = await import('./writeTools/shared');
      const unitId = str(args.unitId);
      const unitName = str(args.unitName);
      let baseQty = quantity;
      let unitNote: string | undefined;
      if (unitId || unitName) {
        const resolved = await resolveBaseQty(ctx.companyId, productId, quantity, { unitId, unitName });
        if ('error' in resolved) return { error: resolved.error };
        baseQty = resolved.baseQuantity;
        if (resolved.factor !== 1) {
          unitNote = `${quantity} ${resolved.unitName || ''} ≈ ${baseQty} بالأساسية`;
        }
      }

      // Use guardedQuery (SELECT allow-list + tenant scope) for the stock checks.
      const srcCheck = await guardedQuery(
        'SELECT quantity FROM stock WHERE product_id = $1::uuid AND warehouse_id = $2::uuid AND company_id = $3::uuid',
        [productId, fromWarehouseId, ctx.companyId]
      );
      const currentQty = Number(srcCheck.rows?.[0]?.quantity ?? 0);
      if (currentQty < baseQty) {
        return { error: `الكمية غير متوفرة في المستودع المصدر. المتاح: ${currentQty}، المطلوب: ${baseQty}${unitNote ? ` (${unitNote})` : ''}` };
      }

      // Generate a sequential transfer number and create the numbered document
      const trfNum = await getNextDocumentNumber(ctx.companyId, 'inventory_transfer');
      if (!trfNum.success || !trfNum.number) return { error: trfNum.error || 'فشل توليد رقم التحويل' };
      const docRes = await inventoryApi.createStockTransfer({
        companyId: ctx.companyId,
        fromWarehouseId,
        toWarehouseId,
        date: today(),
        transferNumber: trfNum.number,
        notes: `تحويل تلقائي عبر المساعد: ${baseQty} وحدة${unitNote ? ` (${unitNote})` : ''}`,
        status: 'draft',
        lines: [{ productId, quantity: baseQty }],
      });
      if (!docRes.success || !docRes.id) return { error: docRes.error || 'فشل إنشاء مستند التحويل' };

      // P1 fix: the old code hand-rolled deduct/add UPDATEs here — no
      // stock_movements rows (the movements register stayed blind), a
      // check-then-act race with no floor, and a manual rollback whose own
      // failure was unchecked. completeStockTransfer() is ONE atomic
      // transaction: ensure-destination + 2 movement rows + both stock
      // updates + floor guard + status flip. On failure the draft survives
      // honestly (retryable via inventory.post_stock_transfer... delete +
      // recreate), never a half-moved limbo.
      const doneRes = await inventoryApi.completeStockTransfer(String(docRes.id), ctx.companyId);
      if (!doneRes.success) {
        await inventoryApi.deleteStockTransfer(String(docRes.id), ctx.companyId);
        // The atomic floor fires as PG "division by zero" — translate it to
        // the shortage message with FRESH numbers (stock moved since the
        // pre-check above); anything else passes through verbatim.
        const rawErr = doneRes.error || 'سبب غير معروف';
        if (/division by zero/i.test(rawErr)) {
          const fresh = await guardedQuery(
            'SELECT quantity FROM stock WHERE product_id = $1::uuid AND warehouse_id = $2::uuid AND company_id = $3::uuid',
            [productId, fromWarehouseId, ctx.companyId]
          );
          const freshQty = Number(fresh.rows?.[0]?.quantity ?? 0);
          return { error: `الكمية غير متوفرة في المستودع المصدر (تغيّرت أثناء التنفيذ). المتاح الآن: ${freshQty}، المطلوب: ${baseQty} — حُذفت المسودة (${trfNum.number}) تلقائياً` };
        }
        return { error: `أُنشئ مستند التحويل (${trfNum.number}) لكن فشل التنفيذ: ${rawErr} — حُذفت المسودة تلقائياً` };
      }

      return {
        success: true,
        transferNumber: trfNum.number,
        transferId: docRes.id,
        productId,
        fromWarehouseId,
        toWarehouseId,
        quantity: baseQty,
        ...(unitNote ? { unitConversion: unitNote } : {}),
        note: `تم تحويل ${baseQty} وحدة بنجاح — رقم التحويل: ${trfNum.number}`,
      };
    },
  },

  // ─── HR: Process Payroll Flow ─────────────────────────────────────────
  {
    name: 'hr.process_payroll_flow',
    labelAr: 'معالجة مسير رواتب كامل',
    descriptionAr: 'دورة كاملة بضغطة واحدة: يعاين مسير رواتب شهر/سنة (النظام يحسب الأساسي والبدلات والاستقطاعات والأوفر تايم من بطاقات الموظفين ومكونات الرواتب وحضور الشهر)، ينشئه مسودة، ثم يرحّله وينشئ القيد المحاسبي. عند فشل الترحيل يُحذف المسير تلقائياً (استرجاع كامل).',
    permission: 'hr.create',
    alsoRequires: ['accounting.post'], // Phase-1 composite gate: primary alone must not widen authority
    dangerLevel: 'write',
    parameters: {
      type: 'object',
      properties: {
        month: { type: 'number', description: 'الشهر (1-12)' },
        year: { type: 'number', description: 'السنة (مثال: 2026)' },
      },
      required: ['month', 'year'],
    },
    summarizeArgs: (a) => `معالجة مسير رواتب — الشهر ${a.month}/${a.year}`,
    execute: async (args, ctx) => {
      const month = Number(args.month);
      const year = Number(args.year);
      if (month < 1 || month > 12) return { error: 'الشهر يجب أن يكون بين 1 و 12' };
      if (year < 2000 || year > 2100) return { error: 'السنة خارج النطاق (2000-2100)' };

      // Use dynamic import to get hrApi (to avoid circular deps)
      const { hrApi } = await import('@/modules/hr/api');

      // Step 1: preview (server computes every line from employee cards +
      // payroll components + attendance overtime)
      const preview = await hrApi.previewPayrollRun(ctx.companyId, month, year);
      if (!preview.success || !preview.data) return { error: preview.error || 'فشلت معاينة مسير الرواتب' };
      const lines = preview.data.lines ?? [];
      if (lines.length === 0) return { error: 'لا يوجد موظفون نشطون لهذه الفترة' };

      // Step 2: create draft — server recomputes; only employeeId matters per line
      const createRes = await hrApi.createPayrollRun({
        companyId: ctx.companyId,
        month,
        year,
        status: 'draft',
        lines: lines.map((l) => ({ employeeId: l.employeeId })),
      });
      if (!createRes.success) {
        // Duplicate period → reuse the existing run instead of dying: draft
        // → post it in step 3 below; posted → report done (live 2026-10-02).
        if (/بالفعل|موجود|مكرر|duplicate|already/i.test(createRes.error || '')) {
          try {
            const existing = await hrApi.getPayrollRuns(ctx.companyId);
            const hit = existing.success && existing.data
              ? existing.data.find((r) => r.month === month && r.year === year)
              : undefined;
            if (hit && hit.status === 'posted') {
              return {
                success: true,
                status: 'posted',
                journalPosted: true,
                payrollId: hit.id,
                employeeCount: lines.length,
                totalGross: preview.data.totalGross,
                totalNet: preview.data.totalNet,
                message: `مسير شهر ${month}/${year} مرحّل مسبقاً — لا حاجة لإعادة إنشائه`,
              };
            }
            if (hit) {
              const postRes = await hrApi.postPayrollRun(hit.id, ctx.companyId, ctx.userId);
              if (!postRes.success) return { error: postRes.error || 'فشل ترحيل المسير الموجود' };
              return {
                success: true,
                status: 'posted',
                journalPosted: true,
                payrollId: hit.id,
                employeeCount: lines.length,
                totalGross: preview.data.totalGross,
                totalNet: preview.data.totalNet,
                message: `المسير كان موجوداً كمسودة — تم ترحيله الآن (${lines.length} موظف، الصافي: ${preview.data.totalNet})`,
              };
            }
          } catch { /* fall through to the plain error */ }
        }
        return { error: createRes.error || 'فشل إنشاء مسير الرواتب' };
      }
      const payrollId = createRes.id;
      if (!payrollId) return { error: 'تم إنشاء المسير لكن لم يُرجع معرف' };

      // Step 3: post → books the gross-up JE atomically
      const postRes = await hrApi.postPayrollRun(payrollId, ctx.companyId, ctx.userId);
      if (!postRes.success) {
        // REAL ROLLBACK: deletePayrollRun exists now (draft-only) — clean up
        // the orphan draft instead of leaving a half-finished state behind.
        // P2 fix: check the compensation result — asserting a rollback that
        // never happened violates the honesty contract (the draft would sit
        // there while the model believes it was cleaned up).
        const rb = await hrApi.deletePayrollRun(payrollId, ctx.companyId, ctx.userId);
        return {
          success: false,
          error: `فشل ترحيل مسير الرواتب: ${postRes.error || 'سبب غير معروف'} — ` +
            (rb.success
              ? 'حُذف المسير المسودة تلقائياً (استرجاع كامل).'
              : `تعذّر حذف المسودة تلقائياً (${rb.error || 'سبب غير معروف'}) — احذف المسودة ${payrollId} يدوياً من شاشة الرواتب.`),
          rolledBack: rb.success === true,
          ...(rb.success ? {} : { cleanupError: rb.error || 'unknown' }),
        };
      }

      return {
        success: true,
        status: 'posted',
        journalPosted: true,
        payrollId,
        runNumber: postRes.runNumber,
        employeeCount: lines.length,
        totalGross: preview.data.totalGross,
        totalDeductions: preview.data.totalDeductions,
        totalNet: preview.data.totalNet,
        message: `تم إنشاء وترحيل مسير رواتب شهر ${month}/${year} بنجاح (${lines.length} موظف، الصافي: ${preview.data.totalNet}) وحُجز القيد المحاسبي${postRes.runNumber ? ` — رقم المسير: ${postRes.runNumber}` : ''}`,
      };
    },
  },

  // ─── Accounting: Create + Post Journal Entry ───────────────────────────
  {
    name: 'accounting.create_journal_flow',
    labelAr: 'إنشاء وترحيل قيد يومي',
    descriptionAr: 'ينشئ قيداً يومياً (قيد محاسبي) ويرحّله فوراً من مسودة إلى مرحّل. يجب أن يتساوى مجموع الديون (debit) مع مجموع الأرصان (credit). استخدم search.accounts أولاً لإيجاد معرف كل حساب.',
    permission: 'accounting.post',
    alsoRequires: ['accounting.create'], // Phase-1 composite gate: primary alone must not widen authority
    dangerLevel: 'write',
    // Create + post in one atomic step (with a manual compensating rollback).
    postsLedger: true,
    parameters: {
      type: 'object',
      properties: {
        date: { type: 'string', description: 'تاريخ القيد YYYY-MM-DD (اختياري، افتراضي اليوم)' },
        description: { type: 'string', description: 'وصف القيد (مثال: "قيد إقفال نهاية الشهر")' },
        reference: { type: 'string', description: 'رقم المرجع (اختياري)' },
        lines: {
          type: 'array',
          description: 'أرصان القيد (debit/credit). احصل على accountId من search.accounts. يجب أن يكون مجموع الديون = مجموع الأرصان.',
          items: {
            type: 'object',
            properties: {
              accountId: { type: 'string', description: 'معرف الحساب (من search.accounts)' },
              debit: { type: 'number', description: 'مبلغ الدين/المدين (0 إن لم يكن)' },
              credit: { type: 'number', description: 'مبلغ الدائن/الرصان (0 إن لم يكن)' },
              partyType: { type: 'string', enum: ['customer', 'supplier', 'employee'], description: 'نوع الطرف لهذا السطر (0022) — مع partyId معاً أو لا شيء' },
              partyId: { type: 'string', description: 'معرف الطرف (UUID من search.customers/search.suppliers/search.employees) — مطلوب مع partyType' },
            },
            required: ['accountId'],
          },
        },
      },
      required: ['lines'],
    },
    summarizeArgs: (a) => {
      const count = Array.isArray(a.lines) ? a.lines.length : 0;
      const total = Array.isArray(a.lines) ? a.lines.reduce((s: number, l: Record<string, unknown>) => s + (Number(l.debit) || 0), 0) : 0;
      return `إنشاء قيد يومي — ${count} سطر — إجمالي الديون: ${total}`;
    },
    execute: async (args, ctx) => {
      const rawLines = args.lines;
      if (!Array.isArray(rawLines) || rawLines.length < 2) return { error: 'يجب تمرير سطرين على الأقل (دين واحد على الأقل ودائن واحد على الأقل)' };

      const lines: Array<{ accountId: string; debit: number; credit: number; partyType?: string; partyId?: string }> = [];
      let totalDebit = 0;
      let totalCredit = 0;

      for (const item of rawLines) {
        const it = (item as Record<string, unknown>);
        const accountId = typeof it.accountId === 'string' && it.accountId ? it.accountId.trim() : undefined;
        if (!accountId) return { error: 'كل سطر يحتاج accountId — استخدم search.accounts أولاً' };
        const debit = Number(it.debit) || 0;
        const credit = Number(it.credit) || 0;
        if (debit === 0 && credit === 0) return { error: 'كل سطر يجب أن يحتوي debit أو credit بقيمة أكبر من صفر' };
        if (debit > 0 && credit > 0) return { error: 'السطر لا يمكن أن يحتوي debit و credit معاً — اختر واحداً' };
        const partyType = typeof it.partyType === 'string' ? it.partyType : undefined;
        const partyId = typeof it.partyId === 'string' ? it.partyId.trim() : undefined;
        if (partyType && !['customer', 'supplier', 'employee'].includes(partyType)) return { error: 'partyType يجب أن يكون customer أو supplier أو employee' };
        if (partyType && !partyId) return { error: 'partyId مطلوب (UUID من search.customers/search.suppliers/search.employees) مع partyType' };
        if (!partyType && partyId) return { error: 'partyId بلا partyType — حدّد النوع أو أزلهما معاً' };
        lines.push({ accountId, debit, credit, ...(partyType ? { partyType, partyId } : {}) });
        totalDebit += debit;
        totalCredit += credit;
      }

      if (Math.abs(totalDebit - totalCredit) > 0.01) {
        return { error: `مجموع الديون (${totalDebit.toFixed(2)}) لا يساوي مجموع الأرصان (${totalCredit.toFixed(2)}) — يجب أن يتساويا` };
      }

      const { accountingApi } = await import('@/modules/accounting/api');

      let reference: string | undefined = typeof args.reference === 'string' && args.reference ? args.reference : undefined;
      if (!reference) {
        const seq = await getNextDocumentNumber(ctx.companyId, 'journal_voucher');
        if (!seq.success || !seq.number) return { error: seq.error || 'فشل توليد رقم القيد' };
        reference = seq.number;
      }

      // Step 1: Create draft transaction
      const entries = lines.map(l => ({ accountId: l.accountId, debit: l.debit, credit: l.credit, ...(l.partyType ? { partyType: l.partyType, partyId: l.partyId } : {}) }));
      const createRes = await accountingApi.createTransaction({
        companyId: ctx.companyId,
        date: typeof args.date === 'string' && args.date ? args.date : today(),
        description: typeof args.description === 'string' ? args.description : '',
        reference,
        totalAmount: totalDebit,
        status: 'draft',
        entries: entries as unknown as import('@/modules/accounting/types').JournalEntry[],
      }, '');
      if (!createRes.success) return { error: createRes.error || 'فشل إنشاء القيد' };
      // accountingApi.createTransaction (draft path) returns `{ success, id }`.
      // Historically the service variant returned `transactionId` instead, so
      // `createRes.id` read as undefined and the wizard reported failure AFTER
      // the entry was already saved — the model retried → duplicated entries
      // (P0). Both keys are accepted defensively; the explicit postTransaction
      // step below flips the draft to posted through the sanctioned gates.
      const transactionId = (createRes as { transactionId?: string; id?: string }).transactionId
        ?? createRes.id;
      if (!transactionId) return { error: 'تم إنشاء القيد لكن لم يُرجع معرف' };

      // Step 2: Post the transaction
      const postRes = await accountingApi.postTransaction(transactionId, ctx.companyId);
      if (!postRes.success) {
        // Rollback: delete the draft transaction. NOTE: createTransaction
        // posts immediately today, so a posted entry can NOT be deleted
        // (draft-only guard) — check the result and report honestly instead
        // of asserting a rollback that never happened.
        const rb = await accountingApi.deleteTransaction(transactionId, ctx.companyId, 'تراجع تلقائي: فشلت خطوات الإنشاء اللاحقة', ctx.userId);
        return {
          error: `تم إنشاء القيد لكن فشل الترحيل: ${postRes.error}.` +
            (rb.success
              ? ' تم التراجع عن الإنشاء.'
              : ' تعذّر التراجع التلقائي (القيد مرحّل ولا يُحذف) — عالجه بقيد عكسي من شاشة القيود.'),
        };
      }

      return {
        success: true,
        transactionId,
        date: typeof args.date === 'string' && args.date ? args.date : today(),
        description: typeof args.description === 'string' ? args.description : '',
        linesCount: lines.length,
        totalDebit,
        totalCredit,
        status: 'posted',
      };
    },
  },
];

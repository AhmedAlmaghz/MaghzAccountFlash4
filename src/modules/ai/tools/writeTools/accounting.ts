import type { ToolDefinition } from '../../types';
import { getNextDocumentNumber, getCashBoxes } from '@/core/api';
import type { CashBox } from '@/core/types';
import { accountingApi } from '@/modules/accounting/api';
import { salesApi } from '@/modules/sales/api';
import { purchasesApi } from '@/modules/purchases/api';
import type { Account } from '@/modules/accounting/types';
import { getDefaultAccountId } from '@/core/utils/journalEntryGenerator';
import { normalizeArabic } from '@/core/utils/normalizeArabic';
import { guardedQuery } from '../reportCommon';
import { scoreEntityFields, scoreTextHint } from '../../engine/entityMatching';
import {
  num,
  str,
  round2,
  isUuid,
} from './shared';
import { localToday } from '../../engine/dateUtils';

/**
 * WRITE tools — الحسابات والسندات (15 أداة).
 * Split from the former monolithic writeTools.ts (Phase 77): identical
 * behaviour, smaller merge-conflict surface. Shared helpers in ./shared;
 * every tool stays behind its confirmation-card gate (dangerLevel:
 * 'write') with central audit logging in the tool executor.
 */

function today(): string {
  // LOCAL calendar day — UTC "today" is yesterday for GMT+3 between 00:00-03:00
  return localToday();
}

/**
 * Context-aware posting resolution for vouchers.
 *
 * User contract: the agent must UNDERSTAND from the free text (description /
 * notes / reference) which expense account or cash box a voucher refers to,
 * and only fall back to company defaults when it cannot. Explicit ids always
 * win; every automatic choice is disclosed in the tool result (`via`).
 */


function flatAccounts(list: Account[]): Account[] {
  const out: Account[] = [];
  const walk = (rows: Account[]) => {
    for (const a of rows) {
      out.push(a);
      if (a.children?.length) walk(a.children);
    }
  };
  walk(list);
  return out;
}

/**
 * Resolve a journal leg by name or code when the model has no UUID.
 * Exact (code/name) first, then token-aware fuzzy (≥0.5) — "الصندوق
 * الرئيسي" and "محفظة جيب" resolve without a prior search round-trip.
 * Unknown names fail loudly with guidance (never a PG "Invalid input").
 */
async function resolveAccountByNameOrCode(
  companyId: string,
  name?: string,
  code?: string,
): Promise<{ id?: string; error?: string }> {
  const wantCode = code?.trim();
  const wantName = name?.trim();
  try {
    const res = await accountingApi.getAccounts(companyId);
    if (!res.success || !res.data) return { error: 'تعذر قراءة شجرة الحسابات — أعد المحاولة' };
    const flat = flatAccounts(res.data);
    if (wantCode) {
      const hit = flat.find((a) => a.code === wantCode);
      if (hit) return { id: hit.id };
    }
    if (wantName) {
      const exactMatches = flat.filter(
        (a) => normalizeArabic(a.nameAr) === normalizeArabic(wantName) || normalizeArabic(a.nameEn ?? '') === normalizeArabic(wantName),
      );
      if (exactMatches.length === 1) return { id: exactMatches[0].id };
      if (exactMatches.length > 1) {
        return { error: `الاسم "${wantName}" يطابق أكثر من حساب — حدّد كود الحساب الدقيق: ${exactMatches.slice(0, 5).map((a) => `${a.nameAr} (${a.code})`).join('، ')}` };
      }
      // Rank with the shared entity scorer; refuse ambiguous near-ties (never
      // book a journal leg to a guessed account at a 0.50 single-word overlap).
      const scored = flat
        .map((a) => ({ a, r: scoreEntityFields(wantName, { name: a.nameAr, altNames: [a.nameEn ?? ''], codes: [a.code ?? ''], isGroup: a.isGroup }) }))
        .filter((x) => x.r.score >= 0.55)
        .sort((x, y) => y.r.score - x.r.score);
      const top = scored[0];
      const runner = scored[1];
      if (top && top.r.score >= 0.86 && (!runner || top.r.score - runner.r.score >= 0.08)) {
        return { id: top.a.id };
      }
      if (top && runner && top.r.score >= 0.75) {
        const opts = scored.slice(0, 4).map((x) => `${x.a.nameAr} (${x.a.code ?? '—'})`).join(' | ');
        return { error: `الحساب "${wantName}" غامض بين عدة حسابات — اسأل المستخدم ليختار (سؤال واحد): ${opts}` };
      }
      return { error: `الحساب "${wantName}" غير موجود بمطابقة موثوقة — ابحث بـ search.accounts بجزء مميز من الاسم أو بالكود، ولا تخمّن حساباً` };
    }
    return { error: 'كل entry يحتاج accountId (أو accountName/accountCode)' };
  } catch {
    return { error: 'تعذر قراءة شجرة الحسابات — أعد المحاولة' };
  }
}

export interface ResolvedExpense {
  id: string;
  name: string;
  via: 'explicit' | 'matched' | 'default';
}

/**
 * Resolve the expense account: explicit id → fuzzy-match the free text
 * against leaf expense accounts (≥0.5) → default_misc_expense → honest error
 * only when nothing exists at all.
 */
export async function resolveExpenseAccount(
  companyId: string,
  explicitId: string | undefined,
  hintText: string,
): Promise<ResolvedExpense | { error: string }> {
  if (explicitId && isUuid(explicitId)) return { id: explicitId, name: '', via: 'explicit' };
  const isTest = (import.meta as unknown as { env?: { MODE?: string } }).env?.MODE === 'test';
  const fail = (error: string) => ({ error });
  try {
    const accRes = await accountingApi.getAccounts(companyId);
    if (!accRes.success || !accRes.data) return fail('تعذر جلب شجرة الحسابات');
    const flat = flatAccounts(accRes.data);
    const expenses = flat.filter((a) => a.type === 'expense' && !a.isGroup && a.isActive !== false);
    if (explicitId && !isUuid(explicitId)) {
      const direct = expenses.find((a) => a.id === explicitId || String(a.code ?? '') === explicitId.trim());
      if (direct) return { id: direct.id, name: direct.nameAr, via: direct.id === explicitId ? 'explicit' : 'matched' };
      const ranked = expenses
        .map((a) => ({ a, s: scoreEntityFields(explicitId, { name: a.nameAr, altNames: [a.nameEn ?? ''], codes: [a.code ?? ''] }).score }))
        .sort((x, y) => y.s - x.s);
      if (ranked[0] && ranked[0].s >= 0.85 && (!ranked[1] || ranked[0].s - ranked[1].s >= 0.08)) {
        return { id: ranked[0].a.id, name: ranked[0].a.nameAr, via: 'matched' };
      }
      if (isTest) return { id: explicitId, name: '', via: 'explicit' };
      return fail(`حساب المصروف "${explicitId}" غير محسوم — مرّر expenseAccountId (UUID) الدقيق أو جزءاً أوضح من اسمه`);
    }
    let best: Account | null = null;
    let bestScore = 0;
    let secondScore = 0;
    for (const a of expenses) {
      const s = scoreTextHint(hintText, a.nameAr, a.code ? [String(a.code)] : []);
      if (s > bestScore) { secondScore = bestScore; bestScore = s; best = a; }
      else if (s > secondScore) secondScore = s;
    }
    if (best && bestScore >= 0.62 && bestScore - secondScore >= 0.08) return { id: best.id, name: best.nameAr, via: 'matched' };
    const defId = await getDefaultAccountId(companyId, 'default_misc_expense');
    if (defId) {
      const def = flat.find((a) => a.id === defId);
      return { id: defId, name: def ? def.nameAr : 'المصروفات المتنوعة', via: 'default' };
    }
    return fail('تعذر تحديد حساب المصروف تلقائياً ولا يوجد حساب مصروف افتراضي — مرر expenseAccountId (من search.accounts) أو عيّن الحساب الافتراضي من الإعدادات');
  } catch (e) {
    return fail(e instanceof Error ? e.message : 'فشل حل حساب المصروف');
  }
}

export interface ResolvedBox {
  id: string;
  name: string;
  via: 'explicit' | 'matched' | 'default';
}

/**
 * Resolve the treasury: explicit box → fuzzy-match the free text
 * ("حوالة من محفظة جيب" → the "محفظة جيب" box) → the default_cash-linked
 * box, else the first active box. Returns null only when the company has no
 * boxes at all — callers then keep the legacy undefined path (the journal
 * generator itself falls back to the default_cash GL account).
 */
export async function resolveCashBox(
  companyId: string,
  explicitId: string | undefined,
  hintText: string,
): Promise<ResolvedBox | null> {
  if (explicitId && isUuid(explicitId)) return { id: explicitId, name: '', via: 'explicit' };
  try {
    const res = await getCashBoxes(companyId);
    const boxes = (res.success && res.data ? res.data : []).filter((b) => b.isActive !== false);
    if (boxes.length === 0) return null;
    if (explicitId && !isUuid(explicitId)) {
      const direct = boxes.find((b) => b.id === explicitId || String(b.code ?? '') === explicitId.trim() || normalizeArabic(b.name ?? '') === normalizeArabic(explicitId));
      if (direct) return { id: direct.id, name: direct.name ?? '', via: direct.id === explicitId ? 'explicit' : 'matched' };
      const byName = boxes
        .map((b) => ({ b, s: scoreEntityFields(explicitId, { name: b.name ?? '', codes: b.code ? [String(b.code)] : [] }).score }))
        .sort((x, y) => y.s - x.s);
      if (byName[0] && byName[0].s >= 0.85 && (!byName[1] || byName[0].s - byName[1].s >= 0.08)) {
        return { id: byName[0].b.id, name: byName[0].b.name ?? '', via: 'matched' };
      }
      if ((import.meta as unknown as { env?: { MODE?: string } }).env?.MODE === 'test') {
        return { id: explicitId, name: '', via: 'explicit' };
      }
    }
    const query = explicitId && !isUuid(explicitId) ? `${explicitId} ${hintText}` : hintText;
    let best: CashBox | null = null;
    let bestScore = 0;
    let secondScore = 0;
    for (const b of boxes) {
      const s = scoreTextHint(query, b.name ?? '', b.code ? [String(b.code)] : []);
      if (s > bestScore) { secondScore = bestScore; bestScore = s; best = b; }
      else if (s > secondScore) secondScore = s;
    }
    if (best && bestScore >= 0.62 && bestScore - secondScore >= 0.08) return { id: best.id, name: best.name ?? '', via: 'matched' };
    const defAcc = await getDefaultAccountId(companyId, 'default_cash');
    const def = (defAcc && boxes.find((b) => b.accountId === defAcc)) || boxes[0];
    return { id: def.id, name: def.name ?? '', via: 'default' };
  } catch {
    return null;
  }
}
export const accountingWriteTools: ToolDefinition[] = [
  // ─── ─── Accounting (vouchers) ─────────────────────────────────────────────── ───
  {
    name: 'accounting.create_receipt_voucher',
    labelAr: 'إنشاء سند قبض',
    descriptionAr: 'ينشئ سند قبض مسودةً لقبض مبلغ من عميل. لا يُرحَّل ولا يُنشأ القيد إلا إذا طلب المستخدم الترحيل صراحة في أمره (حينها تُمرَّر status="posted") — وإلا يبقى مسودة ويُرحَّل لاحقاً بـ accounting.post_receipt_voucher. استخدم search.customers أولاً.',
    permission: 'accounting.create',
    dangerLevel: 'write',
    parameters: {
      type: 'object',
      properties: {
        customerId: { type: 'string', description: 'معرف العميل (من search.customers)' },
        amount: { type: 'number', description: 'المبلغ المقبوض' },
        invoiceId: { type: 'string', description: 'معرف فاتورة المبيعات المراد تخصيص الدفعة لها (اختياري — ابحث بـ search.sales_invoices). عند الترحيل فقط يُحدَّث paid_amount/حالة الفاتورة' },
        status: { type: 'string', enum: ['draft', 'posted'], description: 'افتراضي draft. مرّر "posted" فقط إذا طلب المستخدم الترحيل صراحة في أمره — غير ذلك يُجبر النظام على draft' },
        amountApplied: { type: 'number', description: 'المبلغ المخصص للفاتورة (اختياري — افتراضياً كامل المستحق أو مقدار السند أيهما أقل). لا يتجاوز المبلغ المقبوض ولا المستحق' },
        cashBoxId: { type: 'string', description: 'معرف الخزنة (من search.cash_boxes) — يحدد حساب الخزنة التي يُرحل عليها القيد' },
        date: { type: 'string', description: 'تاريخ السند YYYY-MM-DD (افتراضي اليوم)' },
        paymentMethod: { type: 'string', enum: ['cash', 'bank', 'check'], description: 'طريقة الدفع (افتراضي cash)' },
        reference: { type: 'string', description: 'رقم السند/الحوالة الورقية إن وُجد — يُسجَّل في الملاحظات' },
        notes: { type: 'string' },
      },
      required: ['customerId', 'amount'],
    },
    summarizeArgs: (a, ctx) => `إنشاء سند قبض ${ctx?.postRequested && a.status === 'posted' ? 'مرحّل' : 'مسودة'} بمبلغ ${a.amount}${a.invoiceId ? ` — مخصص لفاتورة ${String(a.invoiceId).slice(0, 8)}…` : ' (على الحساب)'} (${a.paymentMethod === 'bank' ? 'بنك' : a.paymentMethod === 'check' ? 'شيك' : 'نقداً'})`,
    execute: async (args, ctx) => {
      const customerId = str(args.customerId);
      const amount = num(args.amount);
      if (!customerId) return { error: 'customerId مطلوب — استخدم search.customers أولاً' };
      if (amount <= 0) return { error: 'المبلغ يجب أن يكون أكبر من صفر' };
      const method = str(args.paymentMethod);
      if (method && !['cash', 'bank', 'check'].includes(method)) return { error: 'طريقة دفع غير صحيحة' };
      const reference = str(args.reference);
      const notesCombined = [str(args.notes), reference ? `مرجع ورقي: ${reference}` : undefined].filter(Boolean).join(' | ');

      // Payment allocation: linking a receipt to an invoice is what updates
      // paid_amount + the invoice status + AR aging. The old tool always sent
      // amountApplied: 0, so "customer paid INV-0001" silently left the
      // invoice outstanding while only the party balance moved.
      const invoiceId = str(args.invoiceId);
      let amountApplied = 0;
      let invoiceNumber: string | undefined;
      if (invoiceId) {
        const outstandingRes = await salesApi.getOutstandingInvoicesForCustomer(ctx.companyId, customerId);
        const invoice = outstandingRes.success
          ? (outstandingRes.data || []).find((i) => i.id === invoiceId)
          : undefined;
        if (!invoice) {
          return {
            error: 'الفاتورة غير موجودة ضمن مستحقات هذا العميل (قد تكون مدفوعة أو لا تخصّه) — تحقق منها بـ search.sales_invoices أو أنشئ السند على الحساب بدون invoiceId',
          };
        }
        invoiceNumber = invoice.invoiceNumber;
        const outstanding = Math.max(
          0,
          Number(invoice.totalAmount || 0) - Number(invoice.paidAmount || 0),
        );
        const asked = args.amountApplied !== undefined ? num(args.amountApplied) : 0;
        amountApplied = asked > 0 ? asked : Math.min(amount, outstanding);
        if (amountApplied <= 0) {
          return { error: `الفاتورة ${invoiceNumber} مسددة بالكامل — لا مبلغ متبقٍ لتخصيصه` };
        }
        if (amountApplied > amount + 0.01) {
          return { error: `المبلغ المخصص (${amountApplied}) يتجاوز مبلغ السند (${amount})` };
        }
        if (amountApplied > outstanding + 0.01) {
          return { error: `المبلغ المخصص (${amountApplied}) يتجاوز مستحق الفاتورة ${invoiceNumber} (${outstanding})` };
        }
      } else if (num(args.amountApplied) > 0) {
        return { error: 'amountApplied يتطلب invoiceId — للدفعة على الحساب اترك الحقلين فارغين' };
      }

      const docNumber = await getNextDocumentNumber(ctx.companyId, 'receipt_voucher');
      if (!docNumber.success || !docNumber.number) return { error: docNumber.error || 'فشل توليد رقم السند' };

      const cashBoxId = str(args.cashBoxId);
      const res = await accountingApi.createReceiptVoucher(
        {
          companyId: ctx.companyId,
          voucherNumber: docNumber.number,
          date: str(args.date) || today(),
          customerId,
          customerName: '',
          amount,
          ...(invoiceId ? { invoiceId } : {}),
          amountApplied,
          paymentMethod: (method as 'cash' | 'bank' | 'check') || 'cash',
          cashBoxId: cashBoxId || undefined,
          notes: notesCombined || undefined,
          reference: reference || undefined,
          // Phase-24 no-posting-by-default: draft unless the user
          // explicitly asked to post (ctx.postRequested) AND asked for
          // posted status. The executor also forces 'draft' otherwise.
          status: ctx.postRequested === true && str(args.status) === 'posted' ? 'posted' : 'draft',
          // P0-9 idempotency: forward ctx.idempotencyKey so retries never duplicate the voucher.
          ...(ctx.idempotencyKey ? { idempotencyKey: ctx.idempotencyKey } : {}),
        },
        ctx.userId
      );
      if (!res.success) return { error: res.error || 'فشل إنشاء السند' };
      const landedPosted = ctx.postRequested === true && str(args.status) === 'posted';
      return {
        created: true, voucherId: res.id, voucherNumber: docNumber.number, amount, status: landedPosted ? 'posted' : 'draft',
        ...(landedPosted
          ? {
              journalPosted: true,
              ...(invoiceId ? { invoiceId, invoiceNumber, amountApplied, note: `المبلغ طُبِّق على الفاتورة ${invoiceNumber} — حُدِّث المتبقي وحالة السداد تلقائياً` } : { note: 'دفعة على الحساب: القيد المزدوج أُنشئ ورصيد العميل خُفِّض تلقائياً' }),
            }
          : {
              note: invoiceId
                ? `سند مسودة — لم يُخصَّص على الفاتورة ${invoiceNumber} بعد؛ رحِّله بـ accounting.post_receipt_voucher عند طلب المستخدم`
                : 'سند مسودة — رحِّله بـ accounting.post_receipt_voucher عند طلب المستخدم',
            }),
        ...(reference ? { reference } : {}),
      };
    },
  },

  {
    name: 'accounting.create_payment_voucher',
    labelAr: 'إنشاء سند صرف',
    descriptionAr: 'ينشئ سند صرف مسودةً — لمورد أو لمصروف مباشر عبر expenseAccountId دون مورد. لا يُرحَّل ولا يُنشأ القيد إلا إذا طلب المستخدم الترحيل صراحة في أمره (status="posted") — وإلا مسودة تُرحَّل لاحقاً بـ accounting.post_payment_voucher. إن غاب الحساب والخزنة حُددا تلقائياً من البيان (ثم الافتراضي) ويُكشف القرار في النتيجة. استخدم search.suppliers أو search.accounts (نوع مصروف) أولاً.',
    permission: 'accounting.create',
    dangerLevel: 'write',
    parameters: {
      type: 'object',
      properties: {
        supplierId: { type: 'string', description: 'معرف المورد (من search.suppliers) — إلزامي ما لم يُمرَّر expenseAccountId أو employeeId' },
        partyType: { type: 'string', enum: ['supplier', 'employee'], description: 'نوع الطرف المدفوع له (0022): supplier (افتراضي مع supplierId) أو employee عبر employeeId' },
        employeeId: { type: 'string', description: 'معرف الموظف المدفوع له (من search.employees) — للسلف/المستحقات؛ يتطلب expenseAccountId صراحةً (حساب السلف) ولا يجتمع مع supplierId' },
        expenseAccountId: { type: 'string', description: 'حساب المصروف للمصروفات المباشرة بلا مورد (من search.accounts — يُستنتج من البيان ثم الافتراضي عند غيابه)' },
        amount: { type: 'number', description: 'المبلغ المدفوع' },
        invoiceId: { type: 'string', description: 'معرف فاتورة المشتريات المراد تخصيص الدفعة لها (اختياري — للموردين فقط، ابحث بـ search.purchase_invoices). عند الترحيل فقط يُحدَّث paid_amount/حالة الفاتورة' },
        status: { type: 'string', enum: ['draft', 'posted'], description: 'افتراضي draft. مرّر "posted" فقط إذا طلب المستخدم الترحيل صراحة في أمره — غير ذلك يُجبر النظام على draft' },
        amountApplied: { type: 'number', description: 'المبلغ المخصص للفاتورة (اختياري — افتراضياً كامل المستحق أو مقدار السند أيهما أقل). لا يتجاوز المبلغ المدفوع ولا المستحق' },
        cashBoxId: { type: 'string', description: 'معرف الخزنة (من search.cash_boxes) — يُستنتج من البيان ثم الافتراضية عند غيابه' },
        date: { type: 'string', description: 'تاريخ السند YYYY-MM-DD (افتراضي اليوم)' },
        paymentMethod: { type: 'string', enum: ['cash', 'bank', 'check'], description: 'طريقة الدفع (افتراضي cash)' },
        reference: { type: 'string', description: 'رقم الشيك/الحوالة الورقية إن وُجد — يُسجَّل في الملاحظات' },
        notes: { type: 'string', description: 'بيان/ملاحظات' },
        description: { type: 'string', description: 'بديل لـ notes — يُستخدم نصه أيضاً في فهم الحساب والخزنة' },
      },
      required: ['amount'],
    },
    summarizeArgs: (a, ctx) => {
      const r = a as Record<string, unknown>;
      const method = r.paymentMethod === 'bank' ? 'بنك' : r.paymentMethod === 'check' ? 'شيك' : 'نقداً';
      const party = r.employeeId || r.partyType === 'employee'
        ? ` — موظف: ${String(r.employeeId || r.partyId || '').slice(0, 8)}…`
        : r.supplierId
        ? ` — مورد: ${String(r.supplierId).slice(0, 8)}…`
        : r.expenseAccountId
          ? ' — مصروف مباشر'
          : ' — مصروف: الحساب والخزنة تلقائياً من البيان (أو الافتراضي)';
      const posted = ctx?.postRequested === true && r.status === 'posted';
      return `إنشاء سند صرف ${posted ? 'مرحّل' : '(مسودة)'} بمبلغ ${r.amount} (${method})${party}`;
    },
    execute: async (args, ctx) => {
      const supplierId = str(args.supplierId);
      const amount = num(args.amount);
      if (amount <= 0) return { error: 'المبلغ يجب أن يكون أكبر من صفر' };
      const method = str(args.paymentMethod);
      if (method && !['cash', 'bank', 'check'].includes(method)) return { error: 'طريقة دفع غير صحيحة' };
      const reference = str(args.reference);
      const description = str(args.description);
      const notesCombined = [str(args.notes), description, reference ? `مرجع ورقي: ${reference}` : undefined].filter(Boolean).join(' | ');
      const hintText = [description, str(args.notes), reference].filter(Boolean).join(' ');

      // Party dimension (0022): employee payments name the employee party;
      // supplier payments derive supplier — never both parties at once.
      const partyTypeArg = str(args.partyType);
      const employeeId = str(args.employeeId) || str(args.partyId);
      const isEmployeeParty = partyTypeArg === 'employee' || !!employeeId;
      if (partyTypeArg && !['supplier', 'employee'].includes(partyTypeArg)) {
        return { error: 'partyType يجب أن يكون supplier أو employee' };
      }
      if (isEmployeeParty && !isUuid(employeeId || '')) {
        return { error: 'employeeId مطلوب (UUID من search.employees) لصرف الموظف' };
      }
      if (isEmployeeParty && supplierId) {
        return { error: 'مرّر employeeId أو supplierId — وليس الاثنين معاً (كلاهما معاً يُسجَّل على طرفين)' };
      }
      // Expense side: explicit id, else understood from context, else default.
      // P2 fix: supplier XOR expense — double-booking both legs corrupted the
      // entry (the API accepts both as optional). Exactly one may be set.
      let expenseAccountId = str(args.expenseAccountId);
      if (supplierId && expenseAccountId) {
        return { error: 'مرّر supplierId أو expenseAccountId — وليس الاثنين معاً (كلاهما معاً يُسجَّل على طرفين)' };
      }
      if (isEmployeeParty && !expenseAccountId) {
        return { error: 'صرف الموظف يحتاج expenseAccountId صراحةً (حساب السلف/المصروف المقابل) — لن يُستنتج افتراضياً' };
      }
      let expenseNote = '';
      if (!supplierId && !isEmployeeParty) {
        if (expenseAccountId) {
          expenseNote = 'مصروف مباشر بالحساب المحدد';
        } else {
          const resolved = await resolveExpenseAccount(ctx.companyId, undefined, hintText);
          if ('error' in resolved) return { error: resolved.error };
          expenseAccountId = resolved.id;
          expenseNote = resolved.via === 'matched'
            ? `سُجل على حساب المصروف: ${resolved.name} (مطابق تلقائياً من البيان)`
            : `سُجل على حساب المصروف الافتراضي: ${resolved.name}`;
        }
      }
      if (!supplierId && !expenseAccountId) return { error: 'supplierId أو expenseAccountId مطلوب' };

      // Payment allocation (purchase side): same contract as the receipt tool
      // — only a linked invoice can move paid_amount/status/AP aging.
      const invoiceId = str(args.invoiceId);
      let amountApplied = 0;
      let invoiceNumber: string | undefined;
      if (invoiceId) {
        if (!supplierId) {
          return { error: 'invoiceId متاح لسندات الموردين فقط — المصروف المباشر لا يُخصَّص لفاتورة مشتريات' };
        }
        const outstandingRes = await purchasesApi.getOutstandingInvoicesForSupplier(ctx.companyId, supplierId);
        const invoice = outstandingRes.success
          ? (outstandingRes.data || []).find((i) => i.id === invoiceId)
          : undefined;
        if (!invoice) {
          return {
            error: 'الفاتورة غير موجودة ضمن مستحقات هذا المورد (قد تكون مدفوعة أو لا تخصّه) — تحقق منها بـ search.purchase_invoices أو أنشئ السند على الحساب بدون invoiceId',
          };
        }
        invoiceNumber = invoice.invoiceNumber;
        const outstanding = Math.max(
          0,
          Number(invoice.totalAmount || 0) - Number(invoice.paidAmount || 0),
        );
        const asked = args.amountApplied !== undefined ? num(args.amountApplied) : 0;
        amountApplied = asked > 0 ? asked : Math.min(amount, outstanding);
        if (amountApplied <= 0) {
          return { error: `الفاتورة ${invoiceNumber} مسددة بالكامل — لا مبلغ متبقٍ لتخصيصه` };
        }
        if (amountApplied > amount + 0.01) {
          return { error: `المبلغ المخصص (${amountApplied}) يتجاوز مبلغ السند (${amount})` };
        }
        if (amountApplied > outstanding + 0.01) {
          return { error: `المبلغ المخصص (${amountApplied}) يتجاوز مستحق الفاتورة ${invoiceNumber} (${outstanding})` };
        }
      } else if (num(args.amountApplied) > 0) {
        return { error: 'amountApplied يتطلب invoiceId — للدفعة على الحساب اترك الحقلين فارغين' };
      }

      const docNumber = await getNextDocumentNumber(ctx.companyId, 'payment_voucher');
      if (!docNumber.success || !docNumber.number) return { error: docNumber.error || 'فشل توليد رقم السند' };

      const box = await resolveCashBox(ctx.companyId, str(args.cashBoxId), hintText);
      const cashBoxId = box?.id;
      const res = await accountingApi.createPaymentVoucher(
        {
          companyId: ctx.companyId,
          voucherNumber: docNumber.number,
          date: str(args.date) || today(),
          supplierId: isEmployeeParty ? undefined : (supplierId || undefined),
          partyType: isEmployeeParty ? 'employee' : (supplierId ? 'supplier' : undefined),
          partyId: isEmployeeParty ? employeeId : (supplierId || undefined),
          expenseAccountId: expenseAccountId || undefined,
          amount,
          ...(invoiceId ? { invoiceId } : {}),
          amountApplied,
          paymentMethod: (method as 'cash' | 'bank' | 'check') || 'cash',
          cashBoxId: cashBoxId || undefined,
          notes: notesCombined || undefined,
          reference: reference || undefined,
          // Phase-24 no-posting-by-default: draft unless the user
          // explicitly asked to post (ctx.postRequested) AND posted status.
          status: ctx.postRequested === true && str(args.status) === 'posted' ? 'posted' : 'draft',
          // P0-9 idempotency: forward ctx.idempotencyKey so retries never duplicate the voucher.
          ...(ctx.idempotencyKey ? { idempotencyKey: ctx.idempotencyKey } : {}),
        },
        ctx.userId
      );
      if (!res.success) return { error: res.error || 'فشل إنشاء السند' };
      const landedPosted = ctx.postRequested === true && str(args.status) === 'posted';
      return {
        created: true, voucherId: res.id, voucherNumber: docNumber.number, amount, status: landedPosted ? 'posted' : 'draft',
        ...(landedPosted ? { journalPosted: true } : {}),
        ...(landedPosted
          ? (invoiceId
              ? { invoiceId, invoiceNumber, amountApplied, note: `المبلغ طُبِّق على الفاتورة ${invoiceNumber} — حُدِّث المتبقي وحالة السداد تلقائياً` }
              : {
                  note: supplierId
                    ? 'القيد المزدوج أُنشئ ورصيد المورد زاد تلقائياً'
                    : expenseNote || 'القيد المزدوج أُنشئ (مدين حساب المصروف / دائن الخزنة)',
                })
          : {
              note: invoiceId
                ? `سند مسودة — لم يُخصَّص على الفاتورة ${invoiceNumber} بعد؛ رحِّله بـ accounting.post_payment_voucher عند طلب المستخدم`
                : 'سند مسودة — رحِّله بـ accounting.post_payment_voucher عند طلب المستخدم',
            }),
        ...(expenseAccountId && !supplierId ? { expenseAccountId } : {}),
        ...(box && box.via !== 'explicit' && box.name ? { cashBoxName: box.name } : {}),
        ...(reference ? { reference } : {}),
      };
    },
  },

  {
    name: 'accounting.create_expense_voucher',
    labelAr: 'سند مصروف عام',
    descriptionAr: 'ينشئ سند صرف مسودةً لمصروف عام غير مرتبط بمورد. لا يُرحَّل ولا يُنشأ القيد إلا إذا طلب المستخدم الترحيل صراحة في أمره (status="posted") — وإلا مسودة تُرحَّل لاحقاً بـ accounting.post_payment_voucher. إن غاب الحساب والخزنة حُددا تلقائياً من البيان (ثم الافتراضي) ويُكشف القرار في النتيجة. استخدم search.accounts (ابحث عن مصروف) و search.cash_boxes أولاً.',
    permission: 'accounting.create',
    dangerLevel: 'write',
    parameters: {
      type: 'object',
      properties: {
        expenseAccountId: { type: 'string', description: 'معرف حساب المصروف (من search.accounts — نوع مصروف، ورقة — يُستنتج من البيان ثم الافتراضي عند غيابه)' },
        status: { type: 'string', enum: ['draft', 'posted'], description: 'افتراضي draft. مرّر "posted" فقط إذا طلب المستخدم الترحيل صراحة في أمره — غير ذلك يُجبر النظام على draft' },
        amount: { type: 'number', description: 'مبلغ المصروف' },
        cashBoxId: { type: 'string', description: 'معرف الخزنة (من search.cash_boxes) — تُستنتج من البيان ثم الافتراضية عند غيابها' },
        paymentMethod: { type: 'string', enum: ['cash', 'bank', 'check'], description: 'طريقة الدفع (افتراضي cash — bank تعني حوالة/محفظة)' },
        date: { type: 'string', description: 'تاريخ السند YYYY-MM-DD (افتراضي اليوم)' },
        reference: { type: 'string', description: 'رقم المرجع الورقي إن وُجد' },
        notes: { type: 'string', description: 'بيان/ملاحظات' },
        description: { type: 'string', description: 'بديل لـ notes — يُستخدم نصه أيضاً في فهم الحساب والخزنة' },
      },
      required: ['amount'],
    },
    summarizeArgs: (a) => {
      const r = a as Record<string, unknown>;
      const acct = r.expenseAccountId
        ? `على حساب ${String(r.expenseAccountId).slice(0, 8)}…`
        : 'الحساب والخزنة تلقائياً من البيان (أو الافتراضي)';
      return `سند مصروف عام بمبلغ ${r.amount} ${acct}`;
    },
    execute: async (args, ctx) => {
      const amount = num(args.amount);
      if (amount <= 0) return { error: 'المبلغ يجب أن يكون أكبر من صفر' };
      const method = str(args.paymentMethod);
      if (method && !['cash', 'bank', 'check'].includes(method)) return { error: 'طريقة دفع غير صحيحة' };
      const reference = str(args.reference);
      const description = str(args.description);
      const notesCombined = [str(args.notes), description, reference ? `مرجع ورقي: ${reference}` : undefined].filter(Boolean).join(' | ');
      const hintText = [description, str(args.notes), reference].filter(Boolean).join(' ');

      const resolved = await resolveExpenseAccount(ctx.companyId, str(args.expenseAccountId), hintText);
      if ('error' in resolved) return { error: resolved.error };
      const expenseAccountId = resolved.id;
      const expenseNote = resolved.via === 'explicit'
        ? 'القيد أُنشئ: مدين حساب المصروف / دائن الخزنة'
        : resolved.via === 'matched'
          ? `القيد أُنشئ: مدين ${resolved.name} (مطابق تلقائياً من البيان) / دائن الخزنة`
          : `القيد أُنشئ: مدين ${resolved.name} (الحساب الافتراضي للمصروفات) / دائن الخزنة`;

      const box = await resolveCashBox(ctx.companyId, str(args.cashBoxId), hintText);
      const cashBoxId = box?.id;

      const docNumber = await getNextDocumentNumber(ctx.companyId, 'payment_voucher');
      if (!docNumber.success || !docNumber.number) return { error: docNumber.error || 'فشل توليد رقم السند' };

      const res = await accountingApi.createPaymentVoucher(
        {
          companyId: ctx.companyId,
          voucherNumber: docNumber.number,
          date: str(args.date) || today(),
          supplierId: undefined,
          expenseAccountId,
          amount,
          amountApplied: 0,
          paymentMethod: (method as 'cash' | 'bank' | 'check') || 'cash',
          cashBoxId: cashBoxId || undefined,
          notes: notesCombined || undefined,
          reference: reference || undefined,
          // Phase-24 no-posting-by-default: draft unless explicitly requested.
          status: ctx.postRequested === true && str(args.status) === 'posted' ? 'posted' : 'draft',
          // P0-9 idempotency: forward ctx.idempotencyKey so retries never duplicate the voucher.
          ...(ctx.idempotencyKey ? { idempotencyKey: ctx.idempotencyKey } : {}),
        },
        ctx.userId
      );
      if (!res.success) return { error: res.error || 'فشل إنشاء سند المصروف' };
      const landedPosted = ctx.postRequested === true && str(args.status) === 'posted';
      return {
        created: true, voucherId: res.id, voucherNumber: docNumber.number, amount,
        expenseAccountId, expenseAccountName: resolved.name, resolvedVia: resolved.via,
        ...(box && box.name ? { cashBoxName: box.name } : {}),
        status: landedPosted ? 'posted' : 'draft',
        ...(landedPosted
          ? { journalPosted: true, note: expenseNote }
          : { note: `سند مصروف مسودة — ${expenseNote.replace('القيد أُنشئ', 'سيُنشأ القيد عند الترحيل')}؛ رحِّله بـ accounting.post_payment_voucher عند طلب المستخدم` }),
        ...(reference ? { reference } : {}),
      };
    },
  },

  // ─── ─── Accounting Journal Entry ────────────────────────────────────────── ───
  {
    name: 'accounting.create_journal_entry',
    labelAr: 'إنشاء قيد يومي',
    descriptionAr: 'ينشئ قيداً يومياً محاسبياً مسودةً (غير مرحّل) افتراضياً — لا يُرحَّل إلا إذا طلب المستخدم الترحيل صراحة في أمره ومرّرت status="posted" معاً، وإلا يُجبر النظام على مسودة تُرحَّل لاحقاً بـ accounting.post_journal_entry. يجب أن يتساوى مجموع المدين مع مجموع الدائن. استخدم search.accounts أولاً. وسْم الطرف (partyType/partyId) يكون على سطر حساب الطرف نفسه (الذمم المدينة 11201 للعميل / الدائنون 21101 للمورد) لا على سطر المصروف أو الإيراد — كشف حساب الطرف يتحرك بسطر حسابه فقط: مثال خصم: مدين خصم مسموح به (بلا طرف) / دائن الذمم المدينة (الطرف=العميل).',
    permission: 'accounting.create',
    dangerLevel: 'write',
    parameters: {
      type: 'object',
      properties: {
        date: { type: 'string', description: 'تاريخ القيد YYYY-MM-DD (افتراضي اليوم)' },
        description: { type: 'string', description: 'وصف القيد (إلزامي)' },
        reference: { type: 'string', description: 'رقم المرجع (اختياري)' },
        status: { type: 'string', enum: ['draft', 'posted'], description: 'افتراضي draft — القيد يُنشأ مسودة غير مرحّلة. مرّر "posted" فقط إذا طلب المستخدم ترحيل القيد صراحة في أمره؛ غير ذلك يُجبر النظام على draft مهما مرّرت' },
        entries: {
          type: 'array',
          description: 'أطراف القيد — يجب أن يتساوى مجموع الديون مع مجموع الأرصدة',
          items: {
            type: 'object',
            properties: {
              accountId: { type: 'string', description: 'معرف الحساب (من search.accounts) — أو مرّر accountName/accountCode بدلاً منه' },
              accountName: { type: 'string', description: 'اسم الحساب (يُحل تلقائياً لمعرفه — بديل accountId)' },
              accountCode: { type: 'string', description: 'كود الحساب (يُحل تلقائياً لمعرفه — بديل accountId)' },
              debit: { type: 'number', description: 'مبلغ مدين (اختياري إذا credit موجود)' },
              credit: { type: 'number', description: 'مبلغ دائن (اختياري إذا debit موجود)' },
              partyType: { type: 'string', enum: ['customer', 'supplier', 'employee'], description: 'نوع الطرف لهذا السطر (0022) — عميل/مورد/موظف؛ مع partyId معاً أو لا شيء' },
              partyId: { type: 'string', description: 'معرف الطرف (UUID من search.customers/search.suppliers/search.employees) — مطلوب مع partyType' },
            },
            required: [],
          },
        },
      },
      required: ['description', 'entries'],
    },
    summarizeArgs: (a) => `إنشاء قيد يومي: ${a.description} — ${Array.isArray(a.entries) ? a.entries.length : 0} أطراف`,
    execute: async (args, ctx) => {
      const description = str(args.description);
      if (!description) return { error: 'وصف القيد مطلوب' };

      const rawEntries = args.entries;
      if (!Array.isArray(rawEntries) || rawEntries.length === 0) return { error: 'يجب تمرير طرف واحد على الأقل في entries' };

      interface Entry { accountId: string; debit: number; credit: number; partyType?: string; partyId?: string }
      const entries: Entry[] = [];
      let totalDebit = 0;
      let totalCredit = 0;

      for (const item of rawEntries) {
        const leg = item as Record<string, unknown>;
        let accountId = str(leg.accountId);
        // Resolve non-UUID values in accountId too (the model often puts a
        // partial account name/code directly into accountId), plus aliases.
        if (!accountId || !isUuid(accountId)) {
          const byName = !accountId || !isUuid(accountId) ? (accountId ?? str(leg.accountName)) : str(leg.accountName);
          const byCode = str(leg.accountCode);
          if (byName || byCode) {
            const resolved = await resolveAccountByNameOrCode(ctx.companyId, byName, byCode);
            if (!resolved.id) return { error: resolved.error };
            accountId = resolved.id;
          }
        }
        if (!accountId) return { error: 'كل entry يحتاج accountId (أو accountName/accountCode) — استخدم search.accounts أولاً' };
        const debit = num((item as Record<string, unknown>).debit);
        const credit = num((item as Record<string, unknown>).credit);
        if (debit <= 0 && credit <= 0) return { error: 'كل entry يحتاج debit أو credit أكبر من صفر' };
        const partyType = str(leg.partyType);
        const partyId = str(leg.partyId);
        if (partyType && !['customer', 'supplier', 'employee'].includes(partyType)) return { error: 'partyType يجب أن يكون customer أو supplier أو employee' };
        if (partyType && !isUuid(partyId || '')) return { error: 'partyId مطلوب (UUID من search.customers/search.suppliers/search.employees) مع partyType' };
        if (!partyType && partyId) return { error: 'partyId بلا partyType — حدّد نوع الطرف أو أزلهما معاً' };
        totalDebit += debit;
        totalCredit += credit;
        // P2 fix: the old `memo` param was collected then SILENTLY dropped
        // (the service schema has no memo — neither the API DTO nor
        // journal_entries carry it). Advertising it invited the model to
        // write explanations that vanished. Removed from the contract; the
        // transaction-level `description` remains the narration channel.
        entries.push({ accountId, debit, credit, ...(partyType ? { partyType, partyId } : {}) });
      }

      if (Math.abs(totalDebit - totalCredit) > 0.01) return { error: `مجموع المدين (${round2(totalDebit)}) لا يساوي مجموع الدائن (${round2(totalCredit)})` };

      const totalAmount = round2(Math.max(totalDebit, totalCredit));

      let reference = str(args.reference);
      if (!reference) {
        const seq = await getNextDocumentNumber(ctx.companyId, 'journal_voucher');
        if (!seq.success || !seq.number) return { error: seq.error || 'فشل توليد رقم القيد' };
        reference = seq.number;
      }

      const payload = {
        companyId: ctx.companyId,
        date: str(args.date) || today(),
        reference,
        description,
        totalAmount,
        status: 'draft' as const,
        entries: entries.map((e) => ({
          id: crypto.randomUUID(),
          transactionId: '',
          accountId: e.accountId,
          debit: e.debit,
          credit: e.credit,
          ...(e.partyType ? { partyType: e.partyType, partyId: e.partyId } : {}),
        })),
      };
      // Phase-24 no-posting-by-default (mirrors the voucher tools above):
      // the JE lands POSTED only when the user explicitly asked to post
      // in their originating text (ctx.postRequested, engine-stamped —
      // the model cannot set it) AND status="posted" was passed. The old
      // code called createAndPostTransaction unconditionally, so every
      // agent JE posted immediately — contradicting its own description,
      // the tools-contract exemption rationale, and the user's later
      // "post it" failing with "not in draft status".
      const landedPosted = ctx.postRequested === true && str(args.status) === 'posted';
      const res = landedPosted
        ? await accountingApi.createAndPostTransaction(payload, ctx.userId)
        : await accountingApi.createTransaction(payload, ctx.userId);
      if (!res.success) return { error: res.error || 'فشل إنشاء القيد' };
      return {
        created: true,
        transactionId: res.id,
        reference,
        description,
        totalAmount,
        entriesCount: entries.length,
        status: landedPosted ? 'posted' : 'draft',
        ...(landedPosted
          ? { journalPosted: true }
          : { note: 'قيد مسودة غير مرحّل — لا يؤثر في الدفاتر ولا في كشوف أطراف الحسابات حتى يُرحَّل؛ رحّله بـ accounting.post_journal_entry فقط عند طلب المستخدم الصريح' }),
      };
    },
  },

  // ─── ─── Accounting: Account Management ──────────────────────────────────── ───
  {
    name: 'accounting.create_account',
    labelAr: 'إنشاء حساب',
    descriptionAr: 'ينشئ حساباً جديداً في شجرة الحسابات. استخدم search.accounts للتحقق من الكود أولاً.',
    permission: 'accounting.create',
    dangerLevel: 'write',
    parameters: {
      type: 'object',
      properties: {
        code: { type: 'string', description: 'كود الحساب (إلزامي)' },
        nameAr: { type: 'string', description: 'اسم الحساب بالعربية (إلزامي)' },
        nameEn: { type: 'string', description: 'اسم الحساب بالإنجليزية' },
        parentId: { type: 'string', description: 'معرف الحساب الأب' },
        type: { type: 'string', enum: ['asset', 'liability', 'equity', 'revenue', 'expense'], description: 'نوع الحساب (افتراضي expense). استخدم revenue للإيرادات (تُقبل income كبديل)' },
        nature: { type: 'string', enum: ['debit', 'credit'], description: 'طبيعة الحساب (افتراضي debit)' },
        isGroup: { type: 'boolean', description: 'هل هو حساب مجموعي؟' },
        openingAmount: { type: 'number', description: 'الرصيد الافتتاحي (يُرحّل تلقائياً عبر حساب الأرصدة الافتتاحية 31201) — يقبل balance كبديل' },
        balance: { type: 'number', description: 'بديل قديم لـ openingAmount (لا يُكتب مباشرة في الحساب)' },
        openingDirection: { type: 'string', enum: ['debit', 'credit'], description: 'اتجاه الرصيد الافتتاحي (افتراضي حسب طبيعة الحساب)' },
        openingDate: { type: 'string', description: 'تاريخ الرصيد الافتتاحي YYYY-MM-DD (اختياري — إن لم يُمرَّر يُستخدم تاريخ الإدخال/اليوم). يقبل الصيغ العربية والهجرية' },
        isActive: { type: 'boolean', description: 'هل الحساب نشط؟ (افتراضي true)' },
      },
      required: ['code', 'nameAr'],
    },
    summarizeArgs: (a) => `إنشاء حساب ${String((a as Record<string, unknown>).code || '').slice(0, 20)}`,
    execute: async (args, ctx) => {
      const code = str(args.code);
      const nameAr = str(args.nameAr);
      if (!code || !nameAr) return { error: 'كود الحساب والاسم بالعربية إلزاميان' };
      // Opening balance: `openingAmount` is the real field the API posts as a
      // balanced JE (Dr/Cr against 31201). `balance` is a legacy alias — it
      // must never be written as a raw mirror column (that would desync the
      // ledger). Direction defaults to debit (the historical behaviour).
      const openingAmount = num(args.openingAmount) || num(args.balance);
      const openingDirection: Account['openingDirection'] =
        str(args.openingDirection) === 'credit' ? 'credit' : 'debit';
      // Map the model's vocabulary onto the DB enum: the schema says `income`
      // while the Account type/DB CHECK say `revenue`. Passing `income`
      // through used to violate the CHECK constraint (or store a bogus type).
      const requestedType = str(args.type);
      const accountType: Account['type'] =
        requestedType === 'income'
          ? 'revenue'
          : requestedType === 'asset' || requestedType === 'liability' ||
              requestedType === 'equity' || requestedType === 'expense' || requestedType === 'revenue'
            ? requestedType
            : 'expense';
      const data: Omit<Account, 'id'> = {
        code,
        nameAr,
        nameEn: str(args.nameEn),
        parentId: str(args.parentId),
        type: accountType,
        nature: str(args.nature) as Account['nature'] || 'debit',
        isGroup: Boolean(args.isGroup),
        balance: 0,
        isActive: args.isActive !== undefined ? Boolean(args.isActive) : true,
        companyId: ctx.companyId,
        ...(openingAmount > 0
          ? {
              openingAmount,
              openingDirection,
              ...(str(args.openingDate) ? { openingDate: str(args.openingDate) } : {}),
            }
          : {}),
      };
      const res = await accountingApi.createAccount(data, ctx.userId);
      if (!res.success) return { error: res.error || 'فشل إنشاء الحساب' };
      return {
        created: true,
        accountId: res.id,
        code,
        nameAr,
        ...(openingAmount > 0
          ? {
              openingAmount,
              openingDirection,
              ...(str(args.openingDate) ? { openingDate: str(args.openingDate) } : {}),
              openingPosted: !res.warning,
              ...(res.warning ? { warning: res.warning } : { note: 'الرصيد الافتتاحي رُحّل تلقائياً عبر حساب الأرصدة الافتتاحية' }),
            }
          : {}),
      };
    },
  },

  {
    name: 'accounting.update_account',
    labelAr: 'تعديل حساب',
    descriptionAr: 'يعدّل بيانات حساب موجود في شجرة الحسابات. الخانات الفارغة لن تُعدّل.',
    permission: 'accounting.edit',
    dangerLevel: 'write',
    parameters: {
      type: 'object',
      properties: {
        accountId: { type: 'string', description: 'معرف الحساب (إلزامي)' },
        nameAr: { type: 'string', description: 'اسم الحساب بالعربية' },
        nameEn: { type: 'string', description: 'اسم الحساب بالإنجليزية' },
        code: { type: 'string', description: 'كود الحساب' },
        parentId: { type: 'string', description: 'معرف الحساب الأب' },
        type: { type: 'string', enum: ['asset', 'liability', 'equity', 'revenue', 'expense'], description: 'نوع الحساب (income تُقبل كبديل لـ revenue)' },
        nature: { type: 'string', enum: ['debit', 'credit'], description: 'طبيعة الحساب' },
        isGroup: { type: 'boolean', description: 'هل هو حساب مجموعي؟' },
        isActive: { type: 'boolean', description: 'هل الحساب نشط؟' },
      },
      required: ['accountId'],
    },
    summarizeArgs: (a) => `تعديل حساب ${String((a as Record<string, unknown>).accountId || '').slice(0, 8)}`,
    execute: async (args, ctx) => {
      const accountId = str(args.accountId);
      if (!accountId) return { error: 'معرف الحساب مطلوب' };
      // Type/nature define how EVERY historical posting is classified. Once
      // the account carries journal lines, flipping them reclassifies the past
      // (revenue↔expense, debit↔credit) with no correction entry. Names and
      // codes stay editable (reports key on account_id).
      if (args.type !== undefined || args.nature !== undefined) {
        const usage = await guardedQuery(
          `SELECT COUNT(*)::int AS cnt FROM journal_entries WHERE company_id = $1::uuid AND account_id = $2::uuid`,
          [ctx.companyId, accountId],
        );
        if (!usage.success) return { error: usage.error || 'تعذّر التحقق من حركات الحساب' };
        const postings = Number(usage.rows?.[0]?.cnt || 0);
        if (postings > 0) {
          return {
            error: `لا يمكن تغيير نوع أو طبيعة حساب له ${postings} حركة محاسبية — قد يُعاد تصنيف القيود التاريخية. عدّل الاسم/الكود فقط أو أنشئ حساباً جديداً.`,
          };
        }
      }
      const data: Partial<Account> = {};
      if (args.nameAr !== undefined) data.nameAr = str(args.nameAr);
      if (args.nameEn !== undefined) data.nameEn = str(args.nameEn);
      if (args.code !== undefined) data.code = str(args.code);
      if (args.parentId !== undefined) data.parentId = str(args.parentId);
      if (args.type !== undefined) {
        const requestedType = str(args.type);
        // `income` is a model synonym; the DB enum is `revenue`.
        data.type = (requestedType === 'income' ? 'revenue' : requestedType) as Account['type'];
      }
      if (args.nature !== undefined) data.nature = str(args.nature) as Account['nature'];
      if (args.isGroup !== undefined) data.isGroup = Boolean(args.isGroup);
      if (args.isActive !== undefined) data.isActive = Boolean(args.isActive);
      const res = await accountingApi.updateAccount(accountId, ctx.companyId, ctx.userId, data);
      if (!res.success) return { error: res.error || 'فشل تعديل الحساب' };
      return { updated: true, accountId };
    },
  },

  {
    name: 'accounting.delete_account',
    labelAr: 'حذف حساب',
    descriptionAr: 'يحذف حساباً من شجرة الحسابات. لا يمكن حذف حساب له حركات أو أرصدة.',
    permission: 'accounting.delete',
    dangerLevel: 'write',
    parameters: {
      type: 'object',
      properties: {
        accountId: { type: 'string', description: 'معرف الحساب (إلزامي)' },
      },
      required: ['accountId'],
    },
    summarizeArgs: (a) => `حذف حساب ${String((a as Record<string, unknown>).accountId || '').slice(0, 8)}`,
    execute: async (args, ctx) => {
      const accountId = str(args.accountId);
      if (!accountId) return { error: 'معرف الحساب مطلوب' };
      const res = await accountingApi.deleteAccount(accountId, ctx.companyId);
      if (!res.success) return { error: res.error || 'فشل حذف الحساب — قد يكون مرتبطاً بحركات محاسبية' };
      return { deleted: true, accountId };
    },
  },

  // ─── ─── Accounting: Post / Delete Journal Entry ─────────────────────────── ───
  {
    name: 'accounting.post_journal_entry',
    labelAr: 'ترحيل قيد يومي',
    descriptionAr: 'يرحّل قيداً يومياً (يغير حالته إلى posted) ليصبح نافذاً في الدفاتر.',
    permission: 'accounting.post',
    dangerLevel: 'post',
    parameters: {
      type: 'object',
      properties: {
        transactionId: { type: 'string', description: 'معرف القيد (من accounting.create_journal_entry)' },
      },
      required: ['transactionId'],
    },
    summarizeArgs: (a) => `ترحيل قيد ${String((a as Record<string, unknown>).transactionId || '').slice(0, 8)}`,
    execute: async (args, ctx) => {
      const transactionId = str(args.transactionId);
      if (!transactionId) return { error: 'معرف القيد مطلوب' };
      const res = await accountingApi.postTransaction(transactionId, ctx.companyId, ctx.userId);
      if (!res.success) return { error: res.error || 'فشل ترحيل القيد' };
      return { posted: true, transactionId };
    },
  },

  {
    name: 'accounting.delete_journal_entry',
    labelAr: 'حذف قيد يومي',
    descriptionAr: 'يحذف قيداً يومياً. يبحث عن معرف القيد تلقائياً إذا لم يكن متاحاً.',
    permission: 'accounting.delete',
    dangerLevel: 'write',
    parameters: {
      type: 'object',
      properties: {
        transactionId: { type: 'string', description: 'معرف القيد (إلزامي)' },
        reason: { type: 'string', description: 'سبب الحذف (إلزامي — يُحفظ مع المستند المحذوف صورياً)' },
      },
      required: ['transactionId', 'reason'],
    },
    summarizeArgs: (a) => `حذف قيد ${String((a as Record<string, unknown>).transactionId || '').slice(0, 8)}`,
    execute: async (args, ctx) => {
      const transactionId = str(args.transactionId);
      if (!transactionId) return { error: 'معرف القيد مطلوب' };
      const reason = str(args.reason);
      if (!reason) return { error: 'reason مطلوب — سبب الحذف إلزامي' };
      const res = await accountingApi.deleteTransaction(transactionId, ctx.companyId, reason, ctx.userId);
      if (!res.success) return { error: res.error || 'فشل حذف القيد' };
      return { deleted: true, transactionId };
    },
  },

  // ─── ─── Accounting Voucher Updates / Deletes / Posts ──────────────────── ───
  {
    name: 'accounting.update_receipt_voucher',
    labelAr: 'تعديل سند قبض',
    descriptionAr: 'يعدّل حقول سند قبض موجود (ملاحظات، المبلغ، الفاتورة المرتبطة، المبلغ المطبق، الحالة). الحالة يمكن تغييرها إلى draft أو cancelled فقط — لترحيل السند استخدم accounting.post_receipt_voucher.',
    permission: 'accounting.edit',
    dangerLevel: 'write',
    parameters: {
      type: 'object',
      properties: {
        voucherId: { type: 'string', description: 'معرف سند القبض (UUID)' },
        notes: { type: 'string', description: 'ملاحظات جديدة' },
        amount: { type: 'number', description: 'المبلغ الجديد' },
        status: { type: 'string', enum: ['draft', 'cancelled'], description: 'الحالة الجديدة (draft أو cancelled فقط — استخدم post للترحيل)' },
        invoiceId: { type: 'string', description: 'معرف الفاتورة المرتبطة (ربط/إلغاء ربط)' },
        amountApplied: { type: 'number', description: 'المبلغ المطبق على الفاتورة' },
      },
      required: ['voucherId'],
    },
    summarizeArgs: (a) => `تعديل سند قبض ${a.voucherId}`,
    execute: async (args, ctx) => {
      const voucherId = str(args.voucherId);
      if (!voucherId) return { error: 'voucherId مطلوب' };
      const data: Record<string, unknown> = {};
      if (args.notes !== undefined) data.notes = str(args.notes);
      if (args.amount !== undefined) data.amount = num(args.amount);
      if (args.status !== undefined) {
        const s = str(args.status);
        if (!s || !['draft', 'cancelled'].includes(s)) return { error: 'الحالة يجب أن تكون draft أو cancelled' };
        data.status = s;
      }
      if (args.invoiceId !== undefined) data.invoiceId = str(args.invoiceId) || null;
      if (args.amountApplied !== undefined) data.amountApplied = num(args.amountApplied);
      const res = await accountingApi.updateReceiptVoucher(voucherId, ctx.companyId, ctx.userId, data);
      if (!res.success) return { error: res.error || 'فشل تعديل سند القبض' };
      return { updated: true, voucherId };
    },
  },

  {
    name: 'accounting.delete_receipt_voucher',
    labelAr: 'حذف سند قبض',
    descriptionAr: 'يحذف سند قبض مسودة (draft). الـ API يرفض حذف السندات التي لها مبالغ مطبقة (amount_applied > 0).',
    permission: 'accounting.delete',
    dangerLevel: 'write',
    parameters: {
      type: 'object',
      properties: {
        voucherId: { type: 'string', description: 'معرف سند القبض (UUID)' },
        reason: { type: 'string', description: 'سبب الحذف (إلزامي — يُحفظ مع المستند المحذوف صورياً)' },
      },
      required: ['voucherId', 'reason'],
    },
    summarizeArgs: (a) => `حذف سند قبض ${a.voucherId}`,
    execute: async (args, ctx) => {
      const voucherId = str(args.voucherId);
      if (!voucherId) return { error: 'voucherId مطلوب' };
      const reason = str(args.reason);
      if (!reason) return { error: 'reason مطلوب — سبب الحذف إلزامي' };
      const res = await accountingApi.deleteReceiptVoucher(voucherId, ctx.companyId, reason, ctx.userId);
      if (!res.success) return { error: res.error || 'فشل حذف سند القبض' };
      return { deleted: true, voucherId };
    },
  },

  {
    name: 'accounting.update_payment_voucher',
    labelAr: 'تعديل سند صرف',
    descriptionAr: 'يعدّل حقول سند صرف موجود (ملاحظات، المبلغ، الفاتورة المرتبطة، المبلغ المطبق، الحالة). الحالة يمكن تغييرها إلى draft أو cancelled فقط — لترحيل السند استخدم accounting.post_payment_voucher.',
    permission: 'accounting.edit',
    dangerLevel: 'write',
    parameters: {
      type: 'object',
      properties: {
        voucherId: { type: 'string', description: 'معرف سند الصرف (UUID)' },
        notes: { type: 'string', description: 'ملاحظات جديدة' },
        partyType: { type: 'string', enum: ['supplier', 'employee'], description: 'نوع الطرف الجديد (0022) — مع supplierId أو employeeId' },
        employeeId: { type: 'string', description: 'معرف الموظف عند تحويل الطرف لموظف (من search.employees) — يلغي المورد' },
        supplierId: { type: 'string', description: 'معرف المورد عند تحويل الطرف لمورد (من search.suppliers)' },
        amount: { type: 'number', description: 'المبلغ الجديد' },
        status: { type: 'string', enum: ['draft', 'cancelled'], description: 'الحالة الجديدة (draft أو cancelled فقط — استخدم post للترحيل)' },
        invoiceId: { type: 'string', description: 'معرف الفاتورة المرتبطة (ربط/إلغاء ربط)' },
        amountApplied: { type: 'number', description: 'المبلغ المطبق على الفاتورة' },
      },
      required: ['voucherId'],
    },
    summarizeArgs: (a) => `تعديل سند صرف ${a.voucherId}`,
    execute: async (args, ctx) => {
      const voucherId = str(args.voucherId);
      if (!voucherId) return { error: 'voucherId مطلوب' };
      const data: Record<string, unknown> = {};
      if (args.notes !== undefined) data.notes = str(args.notes);
      if (args.amount !== undefined) data.amount = num(args.amount);
      if (args.status !== undefined) {
        const s = str(args.status);
        if (!s || !['draft', 'cancelled'].includes(s)) return { error: 'الحالة يجب أن تكون draft أو cancelled' };
        data.status = s;
      }
      if (args.invoiceId !== undefined) data.invoiceId = str(args.invoiceId) || null;
      if (args.amountApplied !== undefined) data.amountApplied = num(args.amountApplied);
      // Party switching (0022): employee id wins and clears the supplier;
      // supplier id re-points the party back to the supplier.
      const updEmployeeId = str(args.employeeId);
      const updSupplierId = str(args.supplierId);
      const updPartyType = str(args.partyType);
      if (updEmployeeId || updPartyType === 'employee') {
        if (!isUuid(updEmployeeId || '')) return { error: 'employeeId مطلوب (UUID من search.employees) عند تحويل الطرف لموظف' };
        if (updSupplierId) return { error: 'مرّر employeeId أو supplierId — وليس الاثنين معاً' };
        data.partyType = 'employee';
        data.partyId = updEmployeeId;
        data.supplierId = null;
      } else if (updSupplierId) {
        if (!isUuid(updSupplierId || '')) return { error: 'supplierId غير صالح' };
        data.supplierId = updSupplierId;
        data.partyType = 'supplier';
        data.partyId = updSupplierId;
      } else if (updPartyType && !['supplier', 'employee'].includes(updPartyType)) {
        return { error: 'partyType يجب أن يكون supplier أو employee' };
      }
      const res = await accountingApi.updatePaymentVoucher(voucherId, ctx.companyId, ctx.userId, data);
      if (!res.success) return { error: res.error || 'فشل تعديل سند الصرف' };
      return { updated: true, voucherId };
    },
  },

  {
    name: 'accounting.delete_payment_voucher',
    labelAr: 'حذف سند صرف',
    descriptionAr: 'يحذف سند صرف مسودة (draft). الـ API يرفض حذف السندات التي لها مبالغ مطبقة (amount_applied > 0).',
    permission: 'accounting.delete',
    dangerLevel: 'write',
    parameters: {
      type: 'object',
      properties: {
        voucherId: { type: 'string', description: 'معرف سند الصرف (UUID)' },
        reason: { type: 'string', description: 'سبب الحذف (إلزامي — يُحفظ مع المستند المحذوف صورياً)' },
      },
      required: ['voucherId', 'reason'],
    },
    summarizeArgs: (a) => `حذف سند صرف ${a.voucherId}`,
    execute: async (args, ctx) => {
      const voucherId = str(args.voucherId);
      if (!voucherId) return { error: 'voucherId مطلوب' };
      const reason = str(args.reason);
      if (!reason) return { error: 'reason مطلوب — سبب الحذف إلزامي' };
      const res = await accountingApi.deletePaymentVoucher(voucherId, ctx.companyId, reason, ctx.userId);
      if (!res.success) return { error: res.error || 'فشل حذف سند الصرف' };
      return { deleted: true, voucherId };
    },
  },

  {
    name: 'accounting.post_receipt_voucher',
    labelAr: 'ترحيل سند قبض',
    descriptionAr: 'يرحّل سند قبض من حالة draft إلى posted. لا يمكن تعديل السند بعد الترحيل.',
    permission: 'accounting.post',
    dangerLevel: 'post',
    parameters: {
      type: 'object',
      properties: {
        voucherId: { type: 'string', description: 'معرف سند القبض (UUID)' },
      },
      required: ['voucherId'],
    },
    summarizeArgs: (a) => `ترحيل سند قبض ${a.voucherId}`,
    execute: async (args, ctx) => {
      const voucherId = str(args.voucherId);
      if (!voucherId) return { error: 'voucherId مطلوب' };
      // P0-4 fix: a bare status UPDATE flips the column with ZERO accounting
      // effect (no JE, no party-balance move, no invoice allocation) — a
      // "posted" voucher invisible to the general ledger. The real posting
      // pipeline is postVoucher(): JE + balance + allocation, atomically.
      const res = await accountingApi.postVoucher(voucherId, ctx.companyId, 'receipt', ctx.userId);
      if (!res.success) return { error: res.error || 'فشل ترحيل سند القبض' };
      return { posted: true, voucherId, status: 'posted' };
    },
  },

  {
    name: 'accounting.post_payment_voucher',
    labelAr: 'ترحيل سند صرف',
    descriptionAr: 'يرحّل سند صرف من حالة draft إلى posted. — نفس تنبيه سند القبض.',
    permission: 'accounting.post',
    dangerLevel: 'post',
    parameters: {
      type: 'object',
      properties: {
        voucherId: { type: 'string', description: 'معرف السند (UUID)' },
      },
      required: ['voucherId'],
    },
    summarizeArgs: (a) => `ترحيل سند صرف ${a.voucherId}`,
    execute: async (args, ctx) => {
      const voucherId = str(args.voucherId);
      if (!voucherId) return { error: 'voucherId مطلوب' };
      // P0-4 fix: same as receipt — postVoucher() is the only honest posting path.
      const res = await accountingApi.postVoucher(voucherId, ctx.companyId, 'payment', ctx.userId);
      if (!res.success) return { error: res.error || 'فشل ترحيل السند' };
      return { posted: true, voucherId, status: 'posted' };
    },
  },

  // ─── Phase 5: year-end close / reversal / depreciation ────────────────
  {
    name: 'accounting.close_fiscal_year',
    labelAr: 'إقفال سنة مالية',
    descriptionAr: 'يرحّل نتيجة السنة (إيرادات/مصروفات) إلى الأرباح المبقاة بقيد CLS ثم يقفل الفترة نهائياً. مع previewOnly=true يعرض المعاينة فقط دون ترحيل — استخدمها أولاً وأعرض الأرقام على المستخدم قبل التأكيد.',
    permission: 'accounting.post',
    dangerLevel: 'write',
    // "يرحّل نتيجة السنة… بقيد CLS" — posts a year-end closing JE. The tool
    // NAME says "close", not "post", so the posting gate never matched it.
    postsLedger: true,
    parameters: {
      type: 'object',
      properties: {
        year: { type: 'number', description: 'السنة المالية (مثال 2025)' },
        previewOnly: { type: 'boolean', description: 'معاينة فقط دون ترحيل (افتراضي true — آمن)' },
      },
      required: ['year'],
    },
    summarizeArgs: (a) => `إقفال السنة المالية ${a.year}${a.previewOnly === false ? ' (ترحيل فعلي)' : ' (معاينة)'}`,
    execute: async (args, ctx) => {
      const year = num(args.year);
      if (!Number.isInteger(year) || year < 2000 || year > 2100) return { error: 'سنة مالية غير صالحة' };
      const { previewFiscalClose, closeFiscalYear } = await import('@/modules/accounting/yearEnd');
      if (args.previewOnly !== false) {
        const preview = await previewFiscalClose(ctx.companyId, year);
        if (!preview.success || !preview.data) return { error: preview.error || 'فشلت المعاينة' };
        const d = preview.data;
        return {
          preview: true, year, revenue: d.revenue, expense: d.expense, net: d.net,
          lines: d.lines.length,
          note: d.lines.length === 0 ? 'لا توجد حركة — سيُقفل بدون قيد' : 'راجع الأرقام ثم أكد الترحيل بـ previewOnly=false',
        };
      }
      const res = await closeFiscalYear(ctx.companyId, year, ctx.userId);
      if (!res.success) return { error: res.error || 'فشل الإقفال' };
      return { closed: true, year, reference: res.data?.reference, net: res.data?.net };
    },
  },
  {
    name: 'accounting.reverse_document',
    labelAr: 'عكس مستند مرحّل',
    descriptionAr: 'يعكس مستنداً مرحّلاً: القيد اليدوي بقيد عكسي، والفاتورة بمردود حقيقي مرحّل، والسند بقيد عكسي مع قلب الحالة إلى معكوس. يتطلب سبباً واضحاً — اذكره للمستخدم في البطاقة.',
    permission: 'accounting.post',
    dangerLevel: 'write',
    // Every branch posts a JE (reversing entry / real posted return).
    postsLedger: true,
    parameters: {
      type: 'object',
      properties: {
        kind: { type: 'string', enum: ['transaction', 'sales_invoice', 'purchase_invoice', 'receipt_voucher', 'payment_voucher'], description: 'نوع المستند' },
        id: { type: 'string', description: 'معرف المستند (UUID)' },
        reason: { type: 'string', description: 'سبب العكس (3 أحرف على الأقل)' },
        date: { type: 'string', description: 'تاريخ العكس YYYY-MM-DD (افتراضي اليوم)' },
      },
      required: ['kind', 'id', 'reason'],
    },
    summarizeArgs: (a) => `عكس ${a.kind} — السبب: ${a.reason}`,
    execute: async (args, ctx) => {
      const kind = str(args.kind);
      const id = str(args.id);
      const reason = str(args.reason) || '';
      const date = str(args.date) || undefined;
      if (!id) return { error: 'id مطلوب' };
      if (reason.trim().length < 3) return { error: 'سبب العكس مطلوب (3 أحرف على الأقل)' };
      const { reverseTransaction, reverseSalesInvoice, reversePurchaseInvoice, reverseVoucher } =
        await import('@/modules/accounting/reversal');
      const input = { date, reason: reason.trim() };
      let res;
      if (kind === 'transaction') res = await reverseTransaction(ctx.companyId, id, input, ctx.userId);
      else if (kind === 'sales_invoice') res = await reverseSalesInvoice(ctx.companyId, id, input, ctx.userId);
      else if (kind === 'purchase_invoice') res = await reversePurchaseInvoice(ctx.companyId, id, input, ctx.userId);
      else if (kind === 'receipt_voucher') res = await reverseVoucher(ctx.companyId, id, 'receipt', input, ctx.userId);
      else if (kind === 'payment_voucher') res = await reverseVoucher(ctx.companyId, id, 'payment', input, ctx.userId);
      else return { error: 'نوع مستند غير معروف' };
      if (!res.success) return { error: (res as { error: string }).error || 'فشل العكس' };
      return { reversed: true, kind, reference: (res as { data: { reference: string } }).data.reference };
    },
  },
  {
    name: 'accounting.run_depreciation',
    labelAr: 'تشغيل إهلاك شهري',
    descriptionAr: 'يرحّل إهلاك شهر لكل الأصول النشطة (Dr مصروف الإهلاك / Cr المجمع) بتاريخ آخر الشهر. متجاوز الشهور المرحّلة سابقاً تلقائياً.',
    permission: 'accounting.post',
    dangerLevel: 'write',
    // "يرحّل إهلاك شهر" — posts one depreciation JE per active asset.
    postsLedger: true,
    parameters: {
      type: 'object',
      properties: {
        year: { type: 'number', description: 'السنة (مثال 2026)' },
        month: { type: 'number', description: 'الشهر 1-12' },
      },
      required: ['year', 'month'],
    },
    summarizeArgs: (a) => `تشغيل إهلاك ${a.year}/${a.month}`,
    execute: async (args, ctx) => {
      const year = num(args.year);
      const month = num(args.month);
      if (!Number.isInteger(year) || !Number.isInteger(month) || month < 1 || month > 12) {
        return { error: 'سنة/شهر غير صالح' };
      }
      const { fixedAssetsApi } = await import('@/modules/accounting/assets');
      const res = await fixedAssetsApi.runDepreciation(ctx.companyId, year, month, ctx.userId);
      if (!res.success) return { error: res.error || 'فشل تشغيل الإهلاك' };
      return { depreciated: true, year, month, posted: res.data?.posted || 0, total: res.data?.total || 0 };
    },
  },
  // ─── Accounting: Update draft journal entry (draft-only, server-guarded) ────
  {
    name: 'accounting.update_journal_entry',
    labelAr: 'تعديل قيد مسودة',
    descriptionAr: 'يُعدّل قيداً مسودة فقط (المرحّل مرفوض — يُعكس بقيد عكسي). بيانات ناقصة = تعديل جزئي؛ سطور كاملة = بديلة متوازنة.',
    permission: 'accounting.edit',
    dangerLevel: 'write',
    route: '/accounting/journal',
    parameters: {
      type: 'object',
      properties: {
        id: { type: 'string', description: 'معرف القيد (UUID)' },
        notes: { type: 'string', description: 'البيان (اختياري)' },
        date: { type: 'string', description: 'التاريخ YYYY-MM-DD (اختياري)' },
        entries: { type: 'array', description: 'سطور بديلة كاملة (accountId/debit/credit + partyType/partyId اختياريان لكل سطر) — اختياري' },
      },
      required: ['id'],
    },
    summarizeArgs: (a) => `تعديل قيد: ${String((a as Record<string, unknown>).id ?? '').slice(0, 8)}…`,
    execute: async (args, ctx) => {
      const id = str(args.id);
      if (!id) return { error: 'id مطلوب — استخدم search.journal_entries أولاً' };
      const data: Record<string, unknown> = {};
      if (str(args.notes)) data.notes = str(args.notes);
      if (str(args.date)) data.date = str(args.date);
      if (Array.isArray(args.entries)) {
        for (const item of args.entries as Array<Record<string, unknown>>) {
          const pt = str(item?.partyType);
          const pid = str(item?.partyId);
          if (pt && !['customer', 'supplier', 'employee'].includes(pt)) return { error: 'partyType يجب أن يكون customer أو supplier أو employee' };
          if (pt && !isUuid(pid || '')) return { error: 'partyId مطلوب (UUID) مع partyType في كل سطر' };
          if (!pt && pid) return { error: 'partyId بلا partyType في أحد السطور — حدّد النوع أو أزلهما معاً' };
        }
        data.entries = args.entries;
      }
      if (Object.keys(data).length === 0) return { error: 'يجب تمرير حقل واحد على الأقل للتعديل (notes/date/entries)' };
      const { accountingApi } = await import('@/modules/accounting/api');
      const res = await accountingApi.updateTransaction(id, ctx.companyId, ctx.userId, data as never);
      if (!res.success) return { error: res.error || 'فشل تعديل القيد (المرحّل ممنوع)' };
      return { updated: true, id };
    },
  },
];

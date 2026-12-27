/**
 * requestPlanner — deterministic per-request planning (Phase 2 of unification).
 *
 * Problem it fixes: the model was planner AND executor at once. It decided
 * whether to search, what to search, and when to write on every iteration,
 * so one vague turn fanned out into 3-6 search calls + failed writes +
 * retries until MAX_ITERATIONS died.
 *
 * What this planner does (pure, no IO):
 * - Detects ONE intent per user turn (sales/purchase invoice, receipt,
 *   payment, journal, work order, lead, employee, product, or generic).
 * - Extracts scalar slots ONCE (line pairs quantity+price, paymentType, date)
 *   via the same normalizers the executor uses — one truth, not one guess
 *   per tool.
 * - Emits entityRequests carrying the FULL user text per needed kind.
 *   Segmentation of Arabic names is deliberately NOT attempted here:
 *   token-aware fuzzy scoring picks the relevant entity per family from the
 *   blob (same principle as jevSearchAll). One request per kind = one lookup.
 * - Names the exact write tool for the intent so the router can narrow the
 *   advertised set instead of offering 48 scattered tools.
 *
 * Name disambiguation (same/confirm/missing) happens in entityService AFTER
 * the plan, from real DB scores — never from heuristics here.
 */
import { normalizeArabic } from '@/core/utils/normalizeArabic';
import { parseFlexibleNumber, toLatinDigits, normalizeDateArg } from './argNormalizers';
import { foldSearchText } from './entityMatching';
import { extractPlannedEntityRequests } from './entityRequestExtractor';
import type { EntityRequest, EntityKind } from './entityService';

export type PlannedIntent =
  | 'sales.invoice'
  | 'purchases.invoice'
  | 'invoice.undirected'
  | 'accounting.receipt'
  | 'accounting.payment'
  | 'accounting.journal'
  | 'manufacturing.work_order'
  | 'manufacturing.work_order_status'
  | 'pos.sale'
  | 'accounting.asset'
  | 'tax.period'
  | 'settings.manage'
  | 'hr.operations'
  | 'crm.lead'
  | 'hr.employee'
  | 'inventory.product'
  | 'report.read'
  | 'generic';

export interface MissingField {
  field: string;
  questionAr: string;
  /** Canonical English question for the model context (model asks it in the user's reply language). */
  questionEn?: string;
}

export interface PlannedLine {
  quantity: number;
  /** Absent when the user gave a quantity with no price — asked, never invented. */
  unitPrice?: number;
}

/** One journal leg with a cleaned account text for resolution. */
export interface PlannedJournalLeg {
  /** Account name as said (amounts/markers stripped) — resolved per-leg. */
  accountText: string;
  debit?: number;
  credit?: number;
}

/**
 * Deterministic report-read plan (2026-12-26): reports used to fall through
 * to 'generic' (model-driven, unbounded questions). A report read now gets
 * ONE computed plan — period with a safe default (current month), optional
 * previous-period comparison, grouping hint, chart/export flags — and the
 * engine renders it as a binding "execute now, ask nothing" directive.
 */
export interface PlannedReportPeriod {
  fromDate: string;
  toDate: string;
  labelAr: string;
  labelEn?: string;
  /** True when the user named no period and the current-month default was applied. */
  assumed: boolean;
}

export interface PlannedReport {
  period: PlannedReportPeriod;
  compareWithPrevious: boolean;
  chartRequested: boolean;
  exportRequested: 'print' | 'pdf' | 'excel' | null;
  groupByHint: string | null;
}

export interface PlannedRequest {
  intent: PlannedIntent;
  /** Exact write tool for this intent (null when generic/ask-only). */
  writeTool: string | null;
  /** Scalar slots extracted once (positional, whole-request). */
  slots: {
    quantities: number[];
    prices: number[];
    /** Paired lines for multi-item documents (C3) — preferred over the flat arrays. */
    lines: PlannedLine[];
    /** Deterministic journal legs (accounting.journal only). */
    journalLegs: PlannedJournalLeg[];
    /** Target work-order state (manufacturing.work_order_status only). */
    workOrderStatus?: 'in_progress' | 'completed';
    /** Fiscal year for period/close flows (tax.period only). */
    fiscalYear?: number;
    paymentType?: 'cash' | 'credit';
    date?: string;
  };
  /** One resolution request per needed entity kind (full-text each). */
  entityRequests: EntityRequest[];
  /** Plan-time gaps (resolution gaps are added by the caller afterwards). */
  missing: MissingField[];
  /** 'single-write' → proceed to entityService; 'ask' → one clarifying question; 'generic' → model-driven; 'report-read' → execute a report now with computed defaults. */
  plan: 'single-write' | 'ask' | 'generic' | 'report-read';
  /** Present only for plan 'report-read'. */
  report?: PlannedReport;
}

const INTENT_WRITE_TOOL: Record<
  Exclude<PlannedIntent, 'generic' | 'invoice.undirected' | 'hr.operations' | 'accounting.asset' | 'tax.period' | 'settings.manage' | 'report.read'>,
  string
> = {
  'sales.invoice': 'sales.create_invoice',
  'purchases.invoice': 'purchases.create_invoice',
  'accounting.receipt': 'accounting.create_receipt_voucher',
  'accounting.payment': 'accounting.create_payment_voucher',
  'accounting.journal': 'accounting.create_journal_entry',
  'manufacturing.work_order': 'manufacturing.create_work_order',
  'manufacturing.work_order_status': 'manufacturing.update_work_order_status',
  'pos.sale': 'pos.checkout_sale',
  'crm.lead': 'crm.create_lead',
  'hr.employee': 'hr.create_employee',
  'inventory.product': 'inventory.create_product',
};

const CASH_RE = /نقد|كاش|فور|مدفوع|مقبوض|عاجل|حاضر/;
/** Question words — asking for information, not ordering an action. */
const QUESTION_RE = /؟|^(ما|ماذا|مادا|كم|هل|لماذا|ليش|وين|اين|متى|متا|كيف|اعرض|اوضح|اشرح|هات|اذكر|عدد|بكم)/;
/** Creation/posting/payment verbs and nouns — the user orders an action. */
const ACTION_RE = /انشئ|انشاء|سجل|تسجيل|ضيف|اضف|اضافه|افتح|احذف|حذف|عدل|تعديل|رحل|ترحيل|ادفع|دفع|حول|تحويل|سدد|تسديد|اصرف|صرف|اقبض|قبض|استلم|استلام|ولد|اطبع|صدر|اقفل/;
const MFG_RE = /امر\s*تشغيل|تصنيع|انتاج|شغل.*مصنع|bom/;
/** POS terminal sale — needs cashier/shift/terminal context, never a bare بيع. */
const POS_RE = /كاشير|ورديه|شيفت|نقطه بيع|تقرير\s*z|ايصال/;
/** Fixed assets: register/depreciate/dispose — never an invoice. */
const ASSET_RE = /اصول|اصل ثابت|اهلاك|استبعاد/;
/** Tax periods & year-end close (patterns in normalizeArabic() output form). */
const PERIOD_RE = /فتره|فترات|اقرار|اقفال|سنه\s+(ال)?ماليه|اعاده تقييم/;
/** Settings management (entities resolved via search tools, not the block). */
const SETTINGS_RE = /اعدادات|إعدادات|فرع|فروع|صندوق|صناديق|مركز تكلفه|مركز التكلفة|تسلسل|ترقيم|قوالب|قالب|ثيم|وحده|وحدات/;
/** HR batch operations: payroll/attendance/leaves/components/departments. */
const HR_OPS_RE = /راتب|رواتب|مسير|حضور|غياب|انصراف|اجازه|اجازات|مكونات|بنود.*راتب|كشف.*راتب|موظف|موظفين|قسم|اقسام/;
/** Execution-state change of an EXISTING work order — must beat JOURNAL_RE's bare قيد. */
const WO_STATUS_RE =
  /قيد\s*التنفيذ|قيد\s*التشغيل|مكتمل|اكتمل|انهاء|اغلاق|ابدا\s*التنفيذ/;
const LEAD_RE = /عميل\s*محتمل|عملاء\s*محتملين|فرص|فرصه|تاهيل|متابعه\s*عميل/;
const NEW_EMPLOYEE_RE = /موظف\s*جديد|اضافه\s*موظف|تعيين\s*موظف/;
const NEW_PRODUCT_RE = /منتج\s*جديد|صنف\s*جديد|اضافه\s*صنف|اضافه\s*منتج/;
const SALES_RE = /فاتور\w*\s*(بيع|مبيع)|فواتير\s*بيع|بيع|مبيعات|عميل|عملاء/;
const PURCHASES_RE = /فاتور\w*\s*(شراء|مشتر)|فواتير\s*شراء|مشتريات|مورد|موردين|شراء/;
const RECEIPT_RE = /سند\s*قبض|سندقبض|قبض|تحصيل|استلام.*عميل/;
const PAYMENT_RE = /سند\s*صرف|سندصرف|صرف|سداد.*مورد|دفع.*مورد|مصروف/;
const JOURNAL_RE = /قيد|قيود|يوميه|دفتر/;

function detectIntent(norm: string, rawText = norm): PlannedIntent {
  const f = foldSearchText(rawText);
  // Multilingual intent patterns (matched on accent-folded text so French/Spanish
  // diacritics never defeat matching). Order mirrors the Arabic precedence rules.
  const NEW_EMP_LATIN = /(?:new\s+employee|add\s+(?:an?\s+)?employee|create\s+(?:an?\s+)?employee|nouvel\s+employe|ajouter\s+.*\bemploye|nuevo\s+empleado|crear\s+.*empleado|anadir\s+.*empleado)/.test(f);
  const NEW_PROD_LATIN = /(?:new\s+product|add\s+(?:a\s+)?product|create\s+(?:a\s+)?product|new\s+item|nouveau\s+produit|ajouter\s+.*produit|nuevo\s+producto|crear\s+.*producto)/.test(f);
  const LEAD_LATIN = /(?:\blead\b|\bleads\b|prospect\s+client|client\s+potentiel|cliente\s+potencial|\bpiste\s+client)/.test(f);
  const WO_LATIN = /(?:work\s+order|ordre\s+de\s+fabrication|ordre\s+de\s+travail|production\s+order|orden\s+de\s+produccion|orden\s+de\s+trabajo)/.test(f);
  const WO_STATUS_LATIN = /(?:in\s+progress|in\s+production|en\s+cours|completed|complete\s+it|termine|terminer|completado|completar|finalizado|finish\s+work\s+order)/.test(f);
  const HR_LATIN = /(?:payroll|salaries|salary\s+run|attendance\s+for|leave\s+balance|masse\s+salariale|bulletin\s+de\s+paie|\bpaie\b|conges?\s+du\s+personnel|nomina\s+de|registrar\s+asistencia)/.test(f);
  const POS_LATIN = /(?:point\s+of\s+sale|\bpos\b|cashier\s+shift|\bcashier\b|point\s+de\s+vente|\bcaisse\b|punto\s+de\s+venta|\bcaja\b)/.test(f);
  const RECEIPT_LATIN = /(?:receipt\s+voucher|receive\s+(?:payment\s+)?from|payment\s+received|collect\s+(?:money\s+)?from|recu\s+de\s+paiement|encaisser\s+(?:de|un)|encaissement\s+client|recibo\s+de\s+cobro|cobro\s+(?:a|de)\s+(?:cliente|clientes)|cobrar\s+de\s+cliente|cobrar\s+(?:un\s+|el\s+)?recibo|recibo\s+(?:del|de)\s+cliente|registrar\s+un\s+cobro)/.test(f);
  const PAYMENT_LATIN = /(?:payment\s+voucher|pay\s+(?:the\s+)?supplier|supplier\s+payment|pay\s+(?:an\s+)?expense|bon\s+de\s+paiement|payer\s+(?:le\s+)?fournisseur|paiement\s+fournisseur|reglement\s+fournisseur|orden\s+de\s+pago|pago\s+(?:al|a)\s+proveedor|pagar\s+(?:al\s+)?proveedor|comprobante\s+de\s+pago)/.test(f);
  const JOURNAL_LATIN =
    /(?:journal\s+entry|journal\s+voucher|accounting\s+entry|ecriture\s+comptable|piece\s+comptable|passer\s+une\s+ecriture|asiento\s+contable|partida\s+doble)/.test(f) ||
    /(?:debit|dr)(?:\s|$).{1,80}(?:credit|cr)(?:\s|$)/.test(f) ||
    /debe(?:\s|$).{1,80}haber(?:\s|$)/.test(f);
  const PURCHASE_INV_LATIN = /(?:purchase\s+invoice|supplier\s+invoice|bill\s+from|facture\s+d\s*achat|facture\s+fournisseur|facture\s+achat|factura\s+de\s+compra|factura\s+de\s+proveedor)/.test(f);
  const SALES_INV_LATIN = /(?:sales\s+invoice|sell\s+to|sale\s+invoice|invoice\s+to|invoice\s+for|facture\s+de\s+vente|facture\s+client|factura\s+de\s+venta|factura\s+para)/.test(f);
  const INV_ANY_LATIN = /\b(?:invoice|bill)\b|\bfacture\b|\bfactura\b/.test(f);

  // Specific creation phrases first — they contain generic party words too.
  if (NEW_EMPLOYEE_RE.test(norm) || NEW_EMP_LATIN) return 'hr.employee';
  if (NEW_PRODUCT_RE.test(norm) || NEW_PROD_LATIN) return 'inventory.product';
  if (LEAD_RE.test(norm) || LEAD_LATIN) return 'crm.lead';
  if ((WO_STATUS_RE.test(norm) && /أمر|امر|تشغيل|طلب|حول|انقل|بدء|ابدا/.test(norm)) || (WO_LATIN && WO_STATUS_LATIN)) {
    return 'manufacturing.work_order_status';
  }
  if (HR_OPS_RE.test(norm) || HR_LATIN) return 'hr.operations';
  if (POS_RE.test(norm) || POS_LATIN) return 'pos.sale';
  if (MFG_RE.test(norm) || WO_LATIN) return 'manufacturing.work_order';
  if (RECEIPT_RE.test(norm) || RECEIPT_LATIN) return 'accounting.receipt';
  if (PAYMENT_RE.test(norm) || PAYMENT_LATIN) return 'accounting.payment';
  if (JOURNAL_RE.test(norm) || JOURNAL_LATIN) return 'accounting.journal';
  if (PURCHASES_RE.test(norm) || PURCHASE_INV_LATIN) return 'purchases.invoice';
  if (SALES_RE.test(norm) || SALES_INV_LATIN) return 'sales.invoice';
  if (/فاتور|فواتير/.test(norm) || INV_ANY_LATIN) {
    if (/مورد|موردين|توريد/.test(norm) || /\bfrom\s+(?:supplier|vendor)\b/.test(f)) return 'purchases.invoice';
    if (/عميل|عملاء|زبون|زبائن/.test(norm) || /\b(?:to|for)\s+(?:customer|client)\b/.test(f)) return 'sales.invoice';
    if (/\sمن\s/.test(norm) || (INV_ANY_LATIN && /\sfrom\s/.test(f))) return 'purchases.invoice';
    if (/فاتور\S*\s+ل/.test(norm) || (INV_ANY_LATIN && /\s(?:to|for)\s/.test(f)) || /\bfacture\s+(?:a|pour)\b/.test(f) || /\bfactura\s+(?:a|para)\b/.test(f)) return 'sales.invoice';
    return 'invoice.undirected';
  }
  if (ASSET_RE.test(norm) || /(?:fixed\s+asset|depreciat|asset\s+disposal|immobilisation|amortissement|activo\s+fijo|depreciacion)/.test(f)) return 'accounting.asset';
  if (PERIOD_RE.test(norm) || /(?:fiscal\s+year|close\s+(?:the\s+)?(?:period|year|month)|year[-\s]end\s+close|tax\s+period|periode\s+fiscale|cloturer|cloture\s+fiscale|ejercicio\s+fiscal|cierre\s+(?:del\s+)?(?:ano|ejercicio|periodo))/.test(f)) return 'tax.period';
  if (SETTINGS_RE.test(norm) || /(?:settings|cost\s+cent(?:er|re)|document\s+numbering|default\s+accounts|company\s+theme)/.test(f)) return 'settings.manage';
  return 'generic';
}

function extractNumbers(text: string): number[] {
  const latin = toLatinDigits(text);
  const out: number[] = [];
  for (const m of latin.matchAll(/(\d+(?:[.,]\d+)?)/g)) {
    const n = parseFlexibleNumber(m[1]);
    if (typeof n === 'number' && Number.isFinite(n)) out.push(n);
  }
  return out;
}

/**
 * Remove date spans before number extraction. Live 2026-10-02: "بتاريخ
 * 2026-10-02" fed 2026/10/02 into the invoice lines as phantom quantities
 * and prices (and would corrupt voucher amounts the same way). Dates are
 * extracted separately by extractDate — they must not also be money.
 */
const LATIN_MONTH_NAMES =
  'january|janvier|enero|february|fevrier|febrero|march|mars|marzo|april|avril|abril|may|mai|mayo|june|juin|junio|july|juillet|julio|august|aout|agosto|september|septembre|septiembre|october|octobre|octubre|november|novembre|noviembre|december|decembre|diciembre';

function stripDateSpans(text: string): string {
  const months =
    'يناير|فبراير|مارس|ابريل|أبريل|مايو|يونيو|يوليو|يوليه|اغسطس|أغسطس|سبتمبر|اكتوبر|أكتوبر|نوفمبر|ديسمبر|كانون|شباط|اذار|آذار|نيسان|ايار|أيار|حزيران|تموز|اب|آب|ايلول|أيلول|تشرين|محرم|صفر|ربيع|جمادى|رجب|شعبان|رمضان|شوال|ذو|الحجة';
  return foldSearchText(toLatinDigits(text))
    .replace(/\b\d{4}-\d{1,2}-\d{1,2}\b/g, ' ')
    .replace(/\b\d{1,2}[/-]\d{1,2}(?:[/-]\d{2,4})?\b/g, ' ')
    .replace(new RegExp(`\\d{1,2}\\s*(?:${months})\\s*\\d{3,4}?`, 'g'), ' ')
    .replace(new RegExp(`\\d{1,2}(?:st|nd|rd|th)?\\s+(?:de\\s+)?(?:${LATIN_MONTH_NAMES})\\s*(?:de\\s+)?\\d{0,4}`, 'gi'), ' ')
    .replace(new RegExp(`(?:${LATIN_MONTH_NAMES})\\s+\\d{1,2}(?:st|nd|rd|th)?,?\\s*\\d{0,4}`, 'gi'), ' ');
}

const MONTH_NUM_MAP: Record<string, number> = {
  january: 1, janvier: 1, enero: 1,
  february: 2, fevrier: 2, febrero: 2,
  march: 3, mars: 3, marzo: 3,
  april: 4, avril: 4, abril: 4,
  may: 5, mai: 5, mayo: 5,
  june: 6, juin: 6, junio: 6,
  july: 7, juillet: 7, julio: 7,
  august: 8, aout: 8, agosto: 8,
  september: 9, septembre: 9, septiembre: 9, // septiembre added below via map key
  october: 10, octobre: 10, octubre: 10,
  november: 11, novembre: 11, noviembre: 11,
  december: 12, decembre: 12, diciembre: 12,
};
MONTH_NUM_MAP.septiembre = 9;

function extractMultilingualMonthDate(text: string, now = new Date()): string | undefined {
  const f = foldSearchText(text);
  const y = now.getFullYear();
  const mk = (yy: number, mm: number, dd: number): string | undefined => {
    if (mm < 1 || mm > 12 || dd < 1 || dd > 31 || yy < 1900 || yy > 2200) return undefined;
    const dt = new Date(Date.UTC(yy, mm - 1, dd, 12));
    if (dt.getUTCFullYear() !== yy || dt.getUTCMonth() !== mm - 1 || dt.getUTCDate() !== dd) return undefined;
    return `${yy}-${String(mm).padStart(2, '0')}-${String(dd).padStart(2, '0')}`;
  };
  // "15 March 2026" / "15 mars" / "15 de marzo de 2026" / "March 15, 2026"
  const dmy = f.match(new RegExp(`\\b(\\d{1,2})(?:st|nd|rd|th)?\\s+(?:de\\s+)?(${LATIN_MONTH_NAMES})(?:\\s+(?:de\\s+)?)?(\\d{4})?\\b`));
  if (dmy) return mk(dmy[3] ? Number(dmy[3]) : y, MONTH_NUM_MAP[dmy[2]] ?? 0, Number(dmy[1]));
  const mdy = f.match(new RegExp(`\\b(${LATIN_MONTH_NAMES})\\s+(\\d{1,2})(?:st|nd|rd|th)?\\s*,?\\s*(\\d{4})?\\b`));
  if (mdy) return mk(mdy[3] ? Number(mdy[3]) : y, MONTH_NUM_MAP[mdy[1]] ?? 0, Number(mdy[2]));
  return undefined;
}

function extractDocumentNumbers(text: string): number[] {
  return extractNumbers(stripDateSpans(text));
}

function extractDate(text: string): string | undefined {
  // Explicit ISO first, then the flexible Arabic parser (12-8, 15 أغسطس…),
  // then English/French/Spanish month names.
  const iso = toLatinDigits(text).match(/\b(\d{4})-(\d{1,2})-(\d{1,2})\b/);
  if (iso) {
    const d = normalizeDateArg(`${iso[1]}-${iso[2].padStart(2, '0')}-${iso[3].padStart(2, '0')}`);
    if (d) return d;
  }
  const dmy = toLatinDigits(text).match(/\b(\d{1,2})[/-](\d{1,2})(?:[/-](\d{2,4}))?\b/);
  if (dmy) {
    const d = normalizeDateArg(`${dmy[1]}-${dmy[2]}${dmy[3] ? `-${dmy[3]}` : ''}`);
    if (d) return d;
  }
  const months =
    'يناير|فبراير|مارس|ابريل|أبريل|مايو|يونيو|يوليو|يوليه|اغسطس|أغسطس|سبتمبر|اكتوبر|أكتوبر|نوفمبر|ديسمبر|كانون|شباط|اذار|آذار|نيسان|ايار|أيار|حزيران|تموز|اب|آب|ايلول|أيلول|تشرين|محرم|صفر|ربيع|جمادى|رجب|شعبان|رمضان|شوال|ذو|الحجة';
  const m = text.match(new RegExp(`(\\d{1,2})\\s*(${months})\\s*(\\d{3,4})?`));
  if (m) {
    const d = normalizeDateArg(m[0]);
    if (d) return d;
  }
  const latinMonth = extractMultilingualMonthDate(text);
  if (latinMonth) return latinMonth;
  return undefined;
}

/**
 * Pair the number stream into document lines (C3). Convention: quantities
 * and unit prices alternate in reading order — "10 كرتون بـ 500 و5 علب بـ
 * 200" → [(10,500),(5,200)]. A trailing lone number is a quantity whose
 * price must be ASKED (never invented per rule 3). This replaces the old
 * first-all-but-last-are-quantities split, which misread every multi-line
 * invoice ("10 X 500 و 5 Y 200" gave quantities [10,500,5] + price [200]).
 */
function extractLinePairs(numbers: number[]): {
  lines: PlannedLine[];
  quantities: number[];
  prices: number[];
} {
  const lines: PlannedLine[] = [];
  for (let i = 0; i < numbers.length; i += 2) {
    const quantity = numbers[i];
    const unitPrice = numbers[i + 1];
    lines.push(unitPrice === undefined ? { quantity } : { quantity, unitPrice });
  }
  return {
    lines,
    quantities: lines.map((l) => l.quantity),
    prices: lines.map((l) => l.unitPrice).filter((p): p is number => p !== undefined),
  };
}

/**
 * Short entity query extractor (live 2026-10-02 follow-up).
 *
 * entityRequests used to carry the FULL user blob ("فاتورة ابو العز هي
 * فاتورة مشتريات"), diluting fuzzy scores with command/doc words until a
 * present entity scored "missing". Stripping the command vocabulary leaves
 * the name ("ابو العز") — dramatically higher scores from the first lookup.
 * Falls back to the full blob when nothing remains (never empty).
 */
const QUERY_STRIP = new Set([
  'سجل', 'انشي', 'انشئ', 'انشاء', 'ضيف', 'اضف', 'اضافه', 'افتح', 'احذف',
  'حذف', 'عدل', 'تعديل', 'رحل', 'ترحيل', 'ادفع', 'دفع', 'حول', 'تحويل',
  'سدد', 'سداد', 'اصرف', 'صرف', 'اقبض', 'قبض', 'استلم', 'استلام',
  'فاتوره', 'فواتير', 'سند', 'سندات', 'قيد', 'قيود', 'مبيعات', 'مشتريات',
  'بيع', 'شراء', 'نقدي', 'نقديه', 'اجل', 'اجله', 'كاش', 'امر', 'تشغيل',
  'هي', 'هو', 'من', 'في', 'علي', 'علي', 'الي', 'الي', 'ب', 'ل', 'الجديد',
  'الجديده', 'جديد', 'جديده',
  // Price words + bare numbers are slots, not names ("بسعر 300" must not
  // dilute "ابو العز"; codes like WH-001 survive — they are not pure digits).
  'سعر', 'بسعر', 'مبلغ', 'بمبلغ', 'مقدار', 'بمقدار', 'قيمه', 'بقيمه',
  // Report-read verbs (normalized forms): live 2026-12-15 — "كشف حركة التمر
  // باللوز في المبيعات" searched the WHOLE blob as a customer AND product
  // name, both "missing", and the poisoning block derailed the whole task.
  'كشف', 'حركه', 'حركات', 'كشوف', 'كشوفات', 'تقرير', 'تقارير', 'اعرض',
  'اظهر', 'بيان', 'تفاصيل', 'ملخص', 'تحليل', 'اجمالي', 'مجموع', 'هات',
  // Definite (الـ) forms of the same command/doc vocabulary.
  'المبيعات', 'المشتريات', 'الكشف', 'الحركه', 'الحركات', 'التقرير', 'التقارير',
]);

/** Pure-number tokens carry no name signal (amounts, years, counts). */
function isBareNumber(t: string): boolean {
  return /^\d+(?:\.\d+)?$/.test(t);
}

export function extractEntityQuery(rawText: string): string {
  const norm = normalizeArabic(rawText ?? '');
  const kept = norm
    .split(/\s+/)
    .filter((t) => t.length > 0 && !QUERY_STRIP.has(t) && !isBareNumber(t));
  const short = kept.join(' ').trim();
  // "اسمه X" definition zones: the name follows the marker — prefer it.
  const defZone = norm.match(/(?:اسمه|باسم|المسمي|تحت اسم)\s+(.+?)(?:[،,.\n]|$)/);
  if (defZone && defZone[1].trim().length >= 2) return defZone[1].trim();
  return short.length >= 2 ? short : norm.trim();
}

/**
 * Numbers that are explicitly PRICES in prose ("بسعر 500") are not
 * quantities. Without this, "فاتورة بسعر 500" (no quantity said) planned a
 * bogus quantity=500 line; with it, the quantity is correctly missing and
 * asked once.
 */
function extractPriceAnchored(text: string): Set<number> {
  const out = new Set<number>();
  const latin = toLatinDigits(text);
  const re = /(?:سعر|بمبلغ|مبلغ|بمقدار|بقيمة|بسعر|\bprice\b|\bat\b|\bprix\b|\bprecio\b)\s*[:=]?\s*(\d+(?:[.,]\d+)?)/gi;
  let m: RegExpExecArray | null;
  while ((m = re.exec(latin)) !== null) {
    const n = parseFlexibleNumber(m[1]);
    if (typeof n === 'number' && Number.isFinite(n)) out.add(n);
  }
  return out;
}

/** Noise tokens stripped from a leg's account text.
 * Entries MUST be in normalizeArabic() output form (the text is normalized
 * BEFORE tokenizing — e.g. دائن arrives as داين, ة as ه; an unnormalized
 * entry silently never matches). */
const LEG_NOISE = new Set([
  'حساب', 'من', 'الي', 'الى', 'مدين', 'المدين', 'داين', 'الداين',
  'منه', 'عليه', 'و', 'ب', 'dr', 'cr',
  // Dictation command words leak into the first leg's span ("سجل قيد 2000
  // إلى حساب المصروفات") — never account names.
  'سجل', 'قيد', 'تسجيل', 'انشاء',
  // Latin debit/credit/account markers (input is folded + lowercased first).
  'debit', 'credit', 'account', 'journal', 'entry', 'from', 'to', 'by', 'the',
  'compte', 'debit', 'credite', 'au', 'aux', 'par', 'cuenta', 'debe', 'haber', 'al', 'la', 'el',
].map((t) => foldSearchText(t)));

/** Remove amounts, side markers and conjunctions → clean account text.
 * Input MUST already be normalizeArabic() output (see LEG_NOISE). Arabic
 * punctuation (،؛:) is blanked first so it never glues to a name. */
function cleanLegAccount(span: string): string {
  const norm = normalizeArabic(span);
  const tokens = norm
    .replace(/\d+(?:\.\d+)?/g, ' ')
    .replace(/[،؛:]/g, ' ')
    .split(/\s+/)
    .map((t) => (t === 'لحساب' ? 'حساب' : t))
    .filter((t) => t.length > 0 && !LEG_NOISE.has(t) && !LEG_NOISE.has(foldSearchText(t)));
  return tokens.join(' ').trim();
}

function legSide(spanNorm: string): 'debit' | 'credit' | null {
  // spanNorm is normalizeArabic() output: دائن arrives as داين.
  if (/(^|\s)(مدين|المدين|دين|عليه|منه)(\s|$)/.test(spanNorm)) return 'debit';
  if (/(^|\s)(داين|الداين|داينه|له|لها)(\s|$)/.test(spanNorm)) return 'credit';
  const f = foldSearchText(spanNorm);
  if (/(^|\s)(debit|dr|debe)(\s|$)/.test(f)) return 'debit';
  if (/(^|\s)(credit|cr|haber)(\s|$)/.test(f)) return 'credit';
  return null;
}

/**
 * Deterministic journal-leg splitter (independent task).
 *
 * Dictation convention: amounts open legs ("500000 الصندوق …"), an explicit
 * مدين/دائن marker wins, "من حساب X" is the CREDIT source, "إلى/لحساب X"
 * is a debit destination, everything else defaults to debit. A single
 * amount-less leg takes the balancing figure (|D−C| on the smaller side);
 * anything else unbalanced is reported, never invented.
 */
export function extractJournalLegs(rawText: string): {
  legs: PlannedJournalLeg[];
  balanced: boolean;
  totalDebit: number;
  totalCredit: number;
} {
  const empty = { legs: [], balanced: false, totalDebit: 0, totalCredit: 0 };
  const text = toLatinDigits(rawText ?? '');
  if (!text.trim()) return empty;
  const clean = stripDateSpans(text);

  // Side tails: "… من حساب رأس المال" (credit source), "… إلى حساب X"
  // or "… لحساب X" (debit destination). Last occurrence wins.
  let main = clean;
  let tailText: string | null = null;
  let tailSide: 'debit' | 'credit' = 'credit';
  const arFrom = clean.match(/^(.*)\sمن\s+(حساب\s+)?(.+)$/);
  const enFrom = !arFrom ? clean.match(/^(.*)\s(?:from|source)\s+(?:account\s+)?(.+)$/i) : null;
  const arTo = !arFrom && !enFrom ? clean.match(/^(.*)\s(?:إلى|الى|الي|لحساب)\s+(حساب\s+)?(.+)$/) : null;
  const enTo = !arFrom && !enFrom && !arTo ? clean.match(/^(.*)\s(?:to|into)\s+(?:account\s+)?(.+)$/i) : null;
  if (arFrom || enFrom) {
    const head = arFrom ? arFrom[1] : enFrom![1];
    const tailAcc = arFrom ? `${arFrom[2] ?? ''}${arFrom[3]}` : enFrom![2];
    main = head;
    tailText = tailAcc;
    tailSide = 'credit';
  } else if (arTo || enTo) {
    const head = arTo ? arTo[1] : enTo![1];
    const tailAcc = arTo ? `${arTo[2] ?? ''}${arTo[3]}` : enTo![2];
    main = head;
    tailText = tailAcc;
    tailSide = 'debit';
  }

  const legs: PlannedJournalLeg[] = [];
  // Each amount opens a leg spanning to the next amount.
  const re = /(\d+(?:\.\d+)?)/g;
  const hits: Array<{ value: number; index: number; end: number }> = [];
  let m: RegExpExecArray | null;
  while ((m = re.exec(main)) !== null) {
    const n = parseFlexibleNumber(m[1]);
    if (typeof n === 'number' && Number.isFinite(n)) {
      hits.push({ value: n, index: m.index, end: m.index + m[1].length });
    }
  }
  for (let i = 0; i < hits.length; i++) {
    const span = main.slice(hits[i].index, i + 1 < hits.length ? hits[i + 1].index : undefined);
    // Side comes from the region BEFORE this leg's own amount (markers
    // precede their amount: "مدين 1000 …"). Reading the whole span leaks
    // the NEXT leg's marker ("…الصندوق، دائن 1000") into this leg's side.
    const prevEnd = i > 0 ? hits[i - 1].end : 0;
    const side =
      legSide(normalizeArabic(main.slice(prevEnd, hits[i].index))) ?? 'debit';
    const accountText = cleanLegAccount(span);
    if (!accountText) continue;
    legs.push(
      side === 'debit'
        ? { accountText, debit: hits[i].value }
        : { accountText, credit: hits[i].value },
    );
  }
  if (tailText) {
    const accountText = cleanLegAccount(tailText);
    if (accountText) {
      legs.push(
        tailSide === 'debit' ? { accountText, debit: undefined } : { accountText, credit: undefined },
      );
    }
  }

  const totalDebit = legs.reduce((s, l) => s + (l.debit ?? 0), 0);
  const totalCredit = legs.reduce((s, l) => s + (l.credit ?? 0), 0);
  const open = legs.filter((l) => l.debit === undefined && l.credit === undefined);
  if (open.length === 1 && totalDebit !== totalCredit) {
    const diff = Math.abs(totalDebit - totalCredit);
    if (totalDebit > totalCredit) open[0].credit = diff;
    else open[0].debit = diff;
  }
  const d = legs.reduce((s, l) => s + (l.debit ?? 0), 0);
  const c = legs.reduce((s, l) => s + (l.credit ?? 0), 0);
  const balanced = legs.length > 0 && d > 0 && Math.abs(d - c) < 0.01;
  return { legs, balanced, totalDebit: d, totalCredit: c };
}

function needsFor(intent: PlannedIntent): EntityKind[] {
  switch (intent) {
    case 'sales.invoice':
      return ['customer', 'product'];
    case 'purchases.invoice':
      return ['supplier', 'product'];
    case 'invoice.undirected':
      // Party unknown pre-resolution: ask BOTH families from the same blob.
      // The block then shows which side exists and the model picks the
      // matching create tool (rule 55) — never "مبيعات أم مشتريات؟" when
      // one side hits.
      return ['supplier', 'customer', 'product'];
    case 'accounting.receipt':
      return ['customer'];
    case 'accounting.payment':
      return ['supplier'];
    case 'accounting.journal':
      return ['account'];
    case 'manufacturing.work_order':
      // Product + warehouse (output store) from the same blob — the model
      // needs both UUIDs before create_work_order/complete (live 2026-10-02:
      // empty warehouse searches looped because nothing pre-resolved them).
      return ['product', 'warehouse'];
    case 'pos.sale':
      // Product + customer + till: the shift itself comes from
      // pos.get_active_shift at execution time (rule 47), never from search.
      return ['product', 'customer', 'cash_box'];
    case 'manufacturing.work_order_status':
      // Which order is resolved from the short query (number/product);
      // the target state is already decided below — never searched.
      return ['workOrder'];
    case 'crm.lead':
      return ['lead'];
    case 'hr.employee':
      return ['employee'];
    case 'hr.operations':
      // Employees resolve up-front; the wizards (preview→generate→post,
      // attendance, leaves) consume their UUIDs. No invoice lines ever.
      return ['employee'];
    case 'accounting.asset':
      return ['asset'];
    case 'tax.period':
    case 'settings.manage':
      // Periods/settings resolve via their own search/list tools mid-chain,
      // not the pre-resolution block — the intent match itself is the win
      // (stops invoice/journal fallback garbage on these texts).
      return [];
    case 'inventory.product':
      return ['product'];
    default:
      return [];
  }
}

/**
 * Report-read verbs/nouns (normalized text). Print/export verbs (اطبع/صدّر)
 * deliberately do NOT block a report read — "اطبع تقرير المبيعات" is a read.
 */
const REPORT_READ_RE = /تقرير|كشف|ملخص|اعرض|اظهر|حلل|تحليل|قارن|مقارنه|رسم|شارت|بياني|اتجاه|مؤشرات|اداء|صحه الاعمال|لوحه المؤشرات/i;
const REPORT_LATIN_RE = /\b(?:report|statement|summary|balance\s+sheet|income\s+statement|profit\s+and\s+loss|cash\s+flow|trial\s+balance|breakdown|trend|analytics)\b|\b(?:rapport|bilan|chiffre\s+d\s*affaires|solde\s+du\s+compte|etat\s+de\s+synthese|compte\s+de\s+resultat|solde\s+(?:du|de)\s+(?:client|fournisseur)|etat\s+de\s+compte)\b|\b(?:informe|reporte|estado\s+de\s+resultados|balance\s+general|saldo\s+de\s+cuenta)\b/;
const KPI_QUESTION_RE = /(كم|ما هو|ما هي|ما).{0,40}(مبيعات|مشتريات|ارباح|مصروفات|مخزون|ذمم|رصيد|اجمالي|مدين|دائن|مستحق)/i;
const KPI_LATIN_RE = /\b(?:how\s+much|how\s+many)\b.{0,50}\b(?:sales|revenue|profit|expenses?|stock|inventory|invoices?|balance|debt)\b|\bwhat\s+(?:is|are|was|were)\s+(?:our|my|the).{0,40}\b(?:balance|revenue|sales|profit|stock)\b|\bcombien\s+de\s+(?:ventes|vente|benefice|factures|clients)\b|\bquel\s+est\s+notre\s+(?:chiffre|solde|benefice)\b|\bcuanto\s+(?:vendimos|facturamos|tenemos|debemos)\b|\bcual\s+es\s+(?:nuestro\s+saldo|la\s+deuda)\b/;
const WHY_ANALYSIS_RE = /(لماذا|ليش|اسباب|تدهور|انخفاض|تراجع).{0,40}(ربح|مبيعات|ارباح|مصروفات|سيوله|مخزون)/i;
/**
 * Strong creation/posting verbs that make the turn a WRITE, never a report
 * read. Deliberately narrow: bare دفع/صرف/قبض/حول appear inside report nouns
 * (المدفوعات، المقبوضات، حول المبيعات) and must not block a read.
 */
const REPORT_BLOCK_RE = /انشئ|انشاء|اضف|اضافه|ضيف|افتح|احذف|عدل|تعديل|رحل|ترحيل|سدد|تسديد|ادفع|تحويل|اقفل|اعتمد|(^|\s)سجل(\s|$)/;
const REPORT_BLOCK_LATIN_RE = /\b(?:create|make|add|register|record|post|book|delete|remove|edit|update|issue)\b|\bcreer\b|\bcree\b|\bcrear\b|\bregistrar\b|\bcontabilizar\b|\bcomptabiliser\b|\benregistrer\b/;

const isoDate = (d: Date): string => d.toISOString().slice(0, 10);
const atNoon = (y: number, m: number, day: number) => new Date(Date.UTC(y, m - 1, day, 12));

/**
 * Resolve the report period from the user's words with safe defaults.
 * Pure except the calendar "today" (injectable via `now` for tests).
 * Default when unnamed: current month to date — stated as an assumption,
 * never a reason to ask.
 */
export function extractReportPeriod(norm: string, text: string, now: Date = new Date()): PlannedReportPeriod {
  const today = atNoon(now.getFullYear(), now.getMonth() + 1, now.getDate());
  const f = foldSearchText(text);
  const mk = (from: Date, to: Date, labelAr: string, assumed = false, labelEn?: string): PlannedReportPeriod => ({
    fromDate: isoDate(from),
    toDate: isoDate(to),
    labelAr,
    ...(labelEn ? { labelEn } : {}),
    assumed,
  });

  // Multilingual named periods (English/French/Spanish on accent-folded text).
  const lastNLatin = f.match(/\b(?:last|previous)\s+(\d{1,3})\s+days\b|\bderniers?\s+(\d{1,3})\s+jours\b|\bultimos\s+(\d{1,3})\s+dias\b/);
  if (lastNLatin) {
    const rawN = Number(lastNLatin[1] ?? lastNLatin[2] ?? lastNLatin[3]);
    const n = Math.min(366, Math.max(1, rawN || 30));
    const from = new Date(today);
    from.setUTCDate(from.getUTCDate() - (n - 1));
    return mk(from, today, `آخر ${n} يوماً`, false, `last ${n} days`);
  }
  if (/\b(?:yesterday)\b|\bhier\b|\bayer\b/.test(f)) {
    const y = new Date(today);
    y.setUTCDate(y.getUTCDate() - 1);
    return mk(y, y, 'أمس', false, 'yesterday');
  }
  if (/\b(?:today|tonight)\b|\baujourd\s*hui\b|\bhoy\b/.test(f)) return mk(today, today, 'اليوم', false, 'today');
  if (/\b(?:this\s+month|current\s+month)\b|\bce\s+mois\b|\bmois\s+en\s+cours\b|\beste\s+mes\b/.test(f)) {
    return mk(atNoon(today.getUTCFullYear(), today.getUTCMonth() + 1, 1), today, 'الشهر الحالي', false, 'current month to date');
  }
  if (/\b(?:last\s+month|previous\s+month)\b|\bmois\s+dernier\b|\bmois\s+precedent\b|\bmes\s+pasado\b|\bmes\s+anterior\b/.test(f)) {
    const from = atNoon(today.getUTCFullYear(), today.getUTCMonth(), 1);
    const to = new Date(Date.UTC(from.getUTCFullYear(), from.getUTCMonth() + 1, 0, 12));
    return mk(from, to, 'الشهر الماضي', false, 'last month');
  }
  if (/\b(?:last\s+year|previous\s+year)\b|\bannee\s+derniere\b|\bexercice\s+precedent\b|\bano\s+pasado\b|\bejercicio\s+anterior\b/.test(f)) {
    const y = today.getUTCFullYear() - 1;
    return mk(atNoon(y, 1, 1), atNoon(y, 12, 31), 'السنة الماضية', false, 'last fiscal/calendar year');
  }
  if (/\b(?:this\s+year|year\s+to\s+date|ytd)\b|\bcette\s+annee\b|\beste\s+ano\b|\bejercicio\s+actual\b/.test(f)) {
    return mk(atNoon(today.getUTCFullYear(), 1, 1), today, 'السنة الحالية', false, 'this year to date');
  }

  // Explicit range "من 2026-01-01 إلى 2026-03-31" (Latin or Arabic digits).
  const latin = toLatinDigits(text);
  const dateMatches = [...latin.matchAll(/\d{4}-\d{2}-\d{2}/g)].map((m) => m[0]);
  if (dateMatches.length >= 2 && /من|الي|إلى|الى/.test(norm)) {
    return mk(atNoon(...dateMatches[0].split('-').map(Number) as [number, number, number]),
      atNoon(...dateMatches[1].split('-').map(Number) as [number, number, number]),
      `من ${dateMatches[0]} إلى ${dateMatches[1]}`);
  }

  const lastNDays = norm.match(/اخر\s*(\d+)\s*يوم/) ?? latin.match(/اخر\s*(\d+)\s*يوم/);
  if (lastNDays) {
    const n = Math.min(366, Math.max(1, Number(lastNDays[1]) || 30));
    const from = new Date(today);
    from.setUTCDate(from.getUTCDate() - (n - 1));
    return mk(from, today, `آخر ${n} يوماً`);
  }
  if (/اليوم/.test(norm)) return mk(today, today, 'اليوم');
  if (/امس|أمس/.test(norm)) {
    const y = new Date(today);
    y.setUTCDate(y.getUTCDate() - 1);
    return mk(y, y, 'أمس');
  }
  if (/هذا الاسبوع|الاسبوع الحالي|اسبوع/.test(norm)) {
    const from = new Date(today);
    from.setUTCDate(from.getUTCDate() - 6);
    return mk(from, today, 'آخر 7 أيام');
  }
  // Explicit current month BEFORE previous-month: comparison sentences name
  // both ("هذا الشهر بالماضي") and the primary period is the current one.
  if (/هذا الشهر|الشهر الحالي|شهرنا الحالي/.test(norm)) {
    return mk(atNoon(today.getUTCFullYear(), today.getUTCMonth() + 1, 1), today, 'الشهر الحالي');
  }
  if (/الشهر الماضي|الشهر السابق/.test(norm)) {
    const from = atNoon(today.getUTCFullYear(), today.getUTCMonth() /*prev month, 1-based*/, 1);
    const to = new Date(Date.UTC(from.getUTCFullYear(), from.getUTCMonth() + 1, 0, 12));
    return mk(from, to, 'الشهر الماضي');
  }
  if (/هذا الربع|الربع الحالي/.test(norm)) {
    const qMonth = Math.floor(today.getUTCMonth() / 3) * 3 + 1;
    return mk(atNoon(today.getUTCFullYear(), qMonth, 1), today, 'الربع الحالي');
  }
  if (/السنه الماضيه|العام الماضي|سنه ماضيه/.test(norm)) {
    const y = today.getUTCFullYear() - 1;
    return mk(atNoon(y, 1, 1), atNoon(y, 12, 31), 'السنة الماضية');
  }
  if (/هذه السنه|السنه الحاليه|العام الحالي|سنه كامله/.test(norm)) {
    return mk(atNoon(today.getUTCFullYear(), 1, 1), today, 'السنة الحالية');
  }
  // Default: current month to date (assumed — announced, never asked).
  return mk(
    atNoon(today.getUTCFullYear(), today.getUTCMonth() + 1, 1),
    today,
    'الشهر الحالي',
    true,
  );
}

const GROUP_BY_RE = /حسب\s+(العميل|عميل|الصنف|صنف|المنتج|منتج|الشهر|اليوم|المستودع|مستودع|الحساب|حساب|الموظف|موظف|المورد|مورد|الفرع|فرع|التصنيف|الفئه|الفئة|طريقه الدفع)/;

/**
 * Detect a report READ and compute its deterministic plan, or null when the
 * turn is a write / general chat. `now` injectable for tests.
 */
export function detectReportRead(norm: string, text: string, now: Date = new Date()): PlannedReport | null {
  const f = foldSearchText(text);
  if (REPORT_BLOCK_RE.test(norm) || REPORT_BLOCK_LATIN_RE.test(f)) return null;
  const isReport =
    REPORT_READ_RE.test(norm) || KPI_QUESTION_RE.test(norm) || WHY_ANALYSIS_RE.test(norm) ||
    REPORT_LATIN_RE.test(f) || KPI_LATIN_RE.test(f);
  if (!isReport) return null;

  const compareWithPrevious =
    /قارن|مقارن|بالماضي|بالشهر الماضي|بالسنه الماضيه|الفتره السابقه|الفترة السابقة|من قبل/.test(norm) ||
    /\b(?:compare|comparison|versus|vs|previous\s+period)\b|\bcompar(?:er|er\s+avec|er)\b|\bcomparar\b/.test(f);
  const chartRequested = /رسم|شارت|بياني|منحنى|chart|graph|graphique|grafico/i.test(text);
  const exportRequested: PlannedReport['exportRequested'] =
    /اطبع|طباعه|طباعة|print|imprimer|imprimir/i.test(text)
      ? 'print'
      : /excel|اكسل|إكسل|xlsx/i.test(text)
        ? 'excel'
        : /pdf|تصدير|صدّر|صدر|تنزيل|حمل|export|exporter|exportar|download/i.test(text)
          ? 'pdf'
          : null;
  const groupMatch = norm.match(GROUP_BY_RE);
  const groupLatin = f.match(/\bby\s+(customer|product|item|month|warehouse|account|employee|supplier|branch|category|payment\s+method)\b|\bpar\s+(client|produit|mois|entrepot|compte|fournisseur)\b|\bpor\s+(cliente|producto|mes|almacen|cuenta|proveedor)\b/);
  return {
    period: extractReportPeriod(norm, text, now),
    compareWithPrevious,
    chartRequested,
    exportRequested,
    groupByHint: groupMatch ? groupMatch[1].replace(/^ال/, '') : groupLatin ? groupLatin[1] : null,
  };
}

export function planRequest(rawText: string): PlannedRequest {
  const text = rawText?.trim() ?? '';
  const norm = normalizeArabic(text);
  if (!norm) {
    return {
      intent: 'generic',
      writeTool: null,
      slots: { quantities: [], prices: [], lines: [], journalLegs: [] },
      entityRequests: [],
      missing: [],
      plan: 'generic',
    };
  }
  const f = foldSearchText(text);
  const intent = detectIntent(norm, text);
  const report = detectReportRead(norm, text);
  if (report) {
    const entityRequests: EntityRequest[] = [];
    const isMovement = /حركه|حركات|product\s+ledger|item\s+movement|stock\s+movement|mouvement\s+de\s+stock|movimiento\s+de/.test(`${norm} ${f}`);
    const isPartyBalance = /حساب|رصيد\s+(?:ال)?عميل|رصيد\s+(?:ال)?مورد|statement|customer\s+balance|supplier\s+balance|solde\s+(?:(?:du|de)\s+)?(?:client|fournisseur)|saldo\s+(?:del\s+|de\s+)?(?:cliente|proveedor)/.test(`${norm} ${f}`);
    const wantsSupplier = /مورد|supplier|fournisseur|proveedor/.test(`${norm} ${f}`);
    if (isMovement) {
      entityRequests.push(...extractPlannedEntityRequests(text, 'generic', ['product']));
    } else if (isPartyBalance) {
      entityRequests.push(...extractPlannedEntityRequests(text, 'generic', [wantsSupplier ? 'supplier' : 'customer']));
    }
    return {
      intent: 'report.read',
      writeTool: null,
      slots: { quantities: [], prices: [], lines: [], journalLegs: [], date: report.period.fromDate },
      entityRequests,
      missing: [],
      plan: 'report-read',
      report,
    };
  }
  const isQuestion = QUESTION_RE.test(norm) || text.includes('?') || /^(?:what|whats|how\s+much|how\s+many|which|when|where|why|quel|quelle|combien|cuando|cuanto|cuanta|cual|quien)\b/.test(f);
  const hasAction = ACTION_RE.test(norm) || /\b(?:create|make|add|register|record|post|book|delete|remove|edit|update|issue|pay|receive|créer|creer|cree|enregistrer|ajouter|supprimer|modifier|payer|crear|registrar|anadir|agregar|pagar|contabilizar|eliminar)\b/.test(f);
  if (intent !== 'generic' && isQuestion && !hasAction) {
    // Information question about an entity — never a write plan, but still
    // pre-resolve the mentioned party/item so the model can answer in one call.
    const qKinds: EntityKind[] = /مورد|supplier|fournisseur|proveedor/.test(`${norm} ${f}`)
      ? ['supplier']
      : /عميل|زبون|customer|client/.test(`${norm} ${f}`)
        ? ['customer']
        : /منتج|صنف|product|produit|producto/.test(`${norm} ${f}`)
          ? ['product']
          : [];
    const entityRequests = qKinds.length ? extractPlannedEntityRequests(text, 'generic', qKinds) : [];
    return {
      intent: 'generic',
      writeTool: null,
      slots: { quantities: [], prices: [], lines: [], journalLegs: [] },
      entityRequests,
      missing: [],
      plan: 'generic',
    };
  }
  if (intent === 'generic') {
    // Pure read questions that fell through report detection still benefit
    // from pre-resolved party/item IDs — but ONLY when explicitly marked.
    const hasExplicitParty = /(?:العميل|لعميل|زبون|customer|cliente|client|مورد|supplier|fournisseur|proveedor)\s+[^\s]{2,}/i.test(text);
    const entityRequests = hasExplicitParty
      ? extractPlannedEntityRequests(text, 'generic', [
          /(?:مورد|supplier|fournisseur|proveedor)/i.test(text) ? 'supplier' : 'customer',
        ])
      : [];
    return {
      intent,
      writeTool: null,
      slots: { quantities: [], prices: [], lines: [], journalLegs: [] },
      entityRequests,
      missing: [],
      plan: 'generic',
    };
  }

  const isCash =
    CASH_RE.test(norm) ||
    /\b(?:cash|paid\s+cash|cash\s+only|en\s+especes|au\s+comptant|comptant|en\s+effectif|en\s+efectivo|al\s+contado|contado)\b/.test(f);
  const slots: PlannedRequest['slots'] = { quantities: [], prices: [], lines: [], journalLegs: [] };
  const isInvoiceLike =
    intent === 'sales.invoice' ||
    intent === 'purchases.invoice' ||
    intent === 'invoice.undirected' ||
    intent === 'pos.sale';
  if (isInvoiceLike) {
    slots.paymentType = isCash ? 'cash' : 'credit';
    let nums = extractDocumentNumbers(text);
    // A lone price-anchored number ("بسعر 500", no quantity said) is a
    // KNOWN price with a MISSING quantity — not a quantity of 500.
    let knownPrice: number[] = [];
    if (nums.length === 1 && extractPriceAnchored(text).has(nums[0])) {
      knownPrice = nums;
      nums = [];
    }
    const paired = extractLinePairs(nums);
    slots.quantities = paired.quantities;
    slots.prices = [...paired.prices, ...knownPrice];
    slots.lines = paired.lines;
  }
  // Phase-3 golden catch: vouchers carry the cash hint too ("سند قبض نقدي")
  // — slots.paymentType is the renderPlannedSlots cash directive source.
  if ((intent === 'accounting.receipt' || intent === 'accounting.payment') && isCash) {
    slots.paymentType = 'cash';
  }
  if (intent === 'manufacturing.work_order') {
    // Quantity matters; unit cost comes from the BOM (never asked here).
    const paired = extractLinePairs(extractDocumentNumbers(text));
    slots.quantities = paired.quantities;
    slots.prices = paired.prices;
    slots.lines = paired.lines;
  }
  if (intent === 'manufacturing.work_order_status') {
    slots.workOrderStatus = /مكتمل|اكتمل|انهاء|اغلاق/.test(norm) || /\b(?:completed|complete|finished|done|termine|terminer|completado|completar)\b/.test(f)
      ? 'completed'
      : 'in_progress';
  }
  if (intent === 'tax.period') {
    // Fiscal year travels with the plan — the model must not re-parse it
    // per turn ("اقفل السنة 2025" → 2025, never an amount). Up to two words
    // may sit between ("السنة المالية 2025").
    const m = text.match(/(?:سنة|سنه|عام|فتره|فترة)(?:\s+\S+){0,2}\s*(\d{4})|(\d{4})\s*(?:سنة|سنه|عام)/) || text.match(/\b(20\d{2}|19\d{2})\b/);
    const y = m ? Number(m[1] ?? m[2]) : NaN;
    if (Number.isInteger(y) && y >= 2000 && y <= 2100) slots.fiscalYear = y;
  }
  // Journal legs split BEFORE entity requests are built — resolution is
  // per-leg (each account text independently).
  const journalSplit =
    intent === 'accounting.journal' ? extractJournalLegs(text) : null;
  if (journalSplit) slots.journalLegs = journalSplit.legs;
  const date = extractDate(text);
  if (date) slots.date = date;

  const kinds = needsFor(intent);
  // Report-read override (live 2026-12-15): "كشف حركة الصنف في المبيعات" is a
  // READ, but detectIntent sees مبيعات → sales.invoice → needsFor demands a
  // CUSTOMER that the request never mentions. The missing-customer verdict
  // then derails the model into create-a-customer talk. For pure report
  // reads (no action verb at all) resolve only the kind actually named:
  // movement → product; account statement → the party side; anything else
  // → no pre-resolution (the model searches mid-chain itself).
  const isReportRead = (/كشف|تقرير|اعرض|اظهر|بيان|ملخص/.test(norm) && !ACTION_RE.test(norm)) || (REPORT_LATIN_RE.test(f) && !hasAction);
  if (isReportRead) {
    kinds.length = 0;
    if (/حركه|حركات|movement|ledger/.test(`${norm} ${f}`)) kinds.push('product');
    else if (/حساب|statement|solde|saldo/.test(`${norm} ${f}`)) kinds.push(intent === 'purchases.invoice' ? 'supplier' : 'customer');
  }
  // Cash boxes / warehouses are pre-resolved ONLY when explicitly named
  // (entityRequestExtractor filters unmarked cash_box/warehouse requests).
  if ((intent === 'sales.invoice' || intent === 'purchases.invoice' || intent === 'pos.sale') && slots.paymentType === 'cash' && !kinds.includes('cash_box')) {
    kinds.push('cash_box');
  }
  const entityRequests: EntityRequest[] = extractPlannedEntityRequests(text, intent, kinds, slots.journalLegs);

  // Plan-time gaps only (resolution gaps come from entityService scores).
  // NOTE (live 2026-10-02): a missing unit price is NOT a gap — the tools
  // require unitPrice but the model fills it from the catalog
  // (search.products costPrice/salePrice), which is data, not invention.
  // Asking the price for every "20 شوكلاتة" (no price said) would block the
  // dominant flow; explicit user prices ride in the hint below and win.
  const missing: MissingField[] = [];
  if (isInvoiceLike) {
    if (slots.quantities.length === 0) {
      missing.push({ field: 'quantity', questionAr: 'ما الكمية المطلوبة؟', questionEn: 'What quantity is needed for each line item?' });
    }
  }
  if (intent === 'manufacturing.work_order' && slots.quantities.length === 0) {
    missing.push({ field: 'quantity', questionAr: 'ما كمية الإنتاج المطلوبة؟', questionEn: 'What production quantity is needed?' });
  }
  if (intent === 'accounting.receipt' || intent === 'accounting.payment') {
    const numbers = extractDocumentNumbers(text);
    if (numbers.length === 0) {
      missing.push({ field: 'amount', questionAr: 'ما مبلغ السند؟', questionEn: 'What is the voucher amount?' });
    } else {
      slots.prices = numbers;
    }
  }
  if (intent === 'accounting.journal' && journalSplit) {
    if (journalSplit.legs.length === 0) {
      missing.push({
        field: 'legs',
        questionAr: 'ما أطراف القيد؟ (اذكر كل طرف بمبلغه وحسابه، مثال: مدين 500000 الصندوق الرئيسي، دائن 500000 رأس المال)',
        questionEn: 'What are the journal legs (account and debit/credit amount for each)?',
      });
    } else if (!journalSplit.balanced) {
      missing.push({
        field: 'legs',
        questionAr: `أطراف القيد غير متوازنة (مدين ${journalSplit.totalDebit} مقابل دائن ${journalSplit.totalCredit}) — صحّح المبالغ أو الحسابات ثم أعد الطلب`,
        questionEn: `The journal is unbalanced (debit ${journalSplit.totalDebit} vs credit ${journalSplit.totalCredit}) — ask the user to confirm corrected amounts; never invent a plug.`,
      });
    }
  }

  return {
    intent,
    // Undirected invoices name no tool — the block decides (rule 55).
    // HR operations / assets / periods / settings are multi-step by nature.
    writeTool:
      intent === 'invoice.undirected' ||
      intent === 'hr.operations' ||
      intent === 'accounting.asset' ||
      intent === 'tax.period' ||
      intent === 'settings.manage' ||
      intent === 'report.read'
        ? null
        : INTENT_WRITE_TOOL[intent],
    slots,
    entityRequests,
    missing,
    plan: missing.length > 0 ? 'ask' : 'single-write',
  };
}

/**
 * Render the planner's extracted scalars as a hint block for the model.
 * The slots were previously computed and then DISCARDED — the model
 * re-parsed numbers from prose every turn and misread them (live
 * 2026-10-02: multi-line invoices built with wrong quantities/prices).
 * These are EXTRACTION hints, not execution orders: IDs still come from
 * the entity block, and priceless lines must be asked (rule 3).
 * Returns null when there is nothing worth showing.
 */
export function renderPlannedSlots(planned: PlannedRequest): string | null {
  // Report-read directive: binding defaults computed by the planner. The
  // model executes NOW — no clarifying question for period/status/limit —
  // and states any applied assumption in one line. Entity ambiguity in a
  // read resolves to the best candidate + stated assumption, never a block.
  if (planned.plan === 'report-read' && planned.report) {
    const r = planned.report;
    const lines = [
      `<report_plan>`,
      `Execute this report NOW with computed defaults — do NOT ask clarifying questions about period, status or limit, and present the result in the user's reply language.`,
      `- Period: fromDate=${r.period.fromDate}, toDate=${r.period.toDate} (${r.period.labelEn ?? r.period.labelAr})${r.period.assumed ? ' — assumed because none was named; mention this briefly in one line' : ''}. Pass fromDate/toDate verbatim where supported.`,
      `- Status: posted by default (exclude drafts unless the user asked for drafts/all statuses).`,
      ...(r.groupByHint ? [`- Grouping: group by ${r.groupByHint} (use groupBy in analytics tools or the matching detailed report).`] : []),
      ...(r.compareWithPrevious
        ? [`- Comparison requested: use analytics.compare with the same spec over two equal-length periods (current vs previous of equal length) and report % change per group.`]
        : []),
      ...(r.chartRequested
        ? [`- Chart requested: result report cards render a suitable chart automatically; state a chart type briefly only if helpful.`]
        : []),
      ...(r.exportRequested
        ? [`- Export requested (${r.exportRequested}): run the report first — print/PDF/Excel buttons on the report card export THIS reply's card; tell the user the button is ready (never claim you already downloaded a file).`]
        : []),
      `- Entity candidates: for reads you may use the strongest matching candidate and state your assumption briefly; never block a report with multi-question interrogation.`,
      `- Multi-section reports: prefer analytics.multi_query (up to 6 parallel sections) and analytics.compare instead of many serial calls.`,
      `- Answer shape: direct answer / executive summary → key KPIs & top rows → brief data-backed insights (recommendations only if analysis/advice was requested).`,
      `</report_plan>`,
    ];
    return lines.join('\n');
  }
  if (planned.plan !== 'single-write') return null;
  const parts: string[] = [];
  if (planned.slots.lines.length > 0) {
    const bits = planned.slots.lines.map((l) =>
      l.unitPrice === undefined
        ? `${l.quantity} × (unit price from item card / party last price — omit unitPrice or use tool default)`
        : `${l.quantity} × unitPrice ${l.unitPrice}`,
    );
    parts.push(`- Extracted line slots: ${bits.join('; ')}. Verify each line's productId matches its own mentioned item (do not cross-assign names between lines).`);
  }
  if (planned.slots.journalLegs.length > 0) {
    const bits = planned.slots.journalLegs.map((l) =>
      l.debit !== undefined
        ? `debit ${l.debit} → ${l.accountText}`
        : l.credit !== undefined
          ? `credit ${l.credit} → ${l.accountText}`
          : `${l.accountText} (balancing)`,
    );
    parts.push(`- Extracted balanced journal legs: ${bits.join('; ')} — copy these debit/credit sides and amounts into entries with accountIds from the resolution block.`);
  }
  if (planned.slots.date) parts.push(`- Date: ${planned.slots.date} (pass as date).`);
  if (planned.slots.fiscalYear) {
    parts.push(`- Fiscal year: ${planned.slots.fiscalYear} (use in period/closing tools).`);
  }
  if (planned.slots.workOrderStatus) {
    parts.push(`- Target work-order status: ${planned.slots.workOrderStatus} (use with the resolved workOrderId).`);
  }
  if (planned.slots.paymentType === 'cash') {
    parts.push('- Payment: cash — pass paymentType="cash" with a valid cashBoxId (from the resolution block or search.cash_boxes). If only one cash box exists, use it and mention its name; never leave a cash sale as credit.');
  }
  if (parts.length === 0) return null;
  return `<extracted_slots>\n${parts.join('\n')}\n</extracted_slots>`;
}

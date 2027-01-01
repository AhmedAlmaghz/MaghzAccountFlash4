/**
 * Anti-fabrication claim detection (pure, no I/O) — extracted verbatim from
 * chatEngine.ts (D1-light: the 2,500-line engine decomposes one self-contained
 * block at a time; each move is proven equivalent by the antiFabrication gate
 * plus the in-process verifier before the next block moves).
 *
 * Detects replies that CLAIM a business action happened (document created /
 * posted / voucher paid…) without any real tool execution behind them.
 *
 * The failing pattern from real sessions: the model drifts off the tool
 * loop and imitates earlier success summaries — inventing sequential doc
 * numbers (RV-000002…), "مرحّل Posted" status lines, even account codes —
 * while NOTHING was written to the DB.
 */
import type { LlmMessage } from '../types';

/**
 * Any document-looking token (≥1 digit): real sequences are zero-padded but
 * the model also writes WO-5 / INV-3. For CLAIM DETECTION a single digit is
 * enough — evidence matching decides truth, not digit count.
 */
export const DOC_ANY_RE = /\b(?:INV|PINV|QTN|RV|PV|JE|SRT|PRT|WO|PRD|EMP|CUST|LEAD|OPP|DEP|POS)-?\s?\d+\b/i;
/**
 * Business-entity nouns (Arabic + English). A completion verb aimed at one
 * of these ("قمت بإنشاء العميل بنجاح") is a business-action claim even with
 * no document number at all. Deliberately EXCLUDES generic words (عملية،
 * شيء، تمام، عمل) so vague acknowledgements don't trip the guard.
 */
const ENTITY_NOUN_RE =
  /(العميل|العملاء|عميل|عملاء|المورد|الموردين|مورد|موردين|المنتج|المنتجات|منتج|منتجات|الصنف|الأصناف|صنف|أصناف|الفاتورة|الفواتير|فاتورة|فواتير|السند|السندات|سند|سندات|القيد|القيود|قيد|قيود|الموظف|الموظفين|موظف|موظفين|الراتب|الرواتب|راتب|رواتب|المسير|الإجازة|الإجازات|إجازة|إجازات|المهمة|المهام|مهمة|مهام|الفرصة|الفرص|فرصة|فرص|العرض|العروض|عرض|عروض|المردود|المرتجع|مردود|مرتجع|الطلب|الطلبات|طلب|طلبات|الدفعة|الدفعات|دفعة|دفعات|الحساب|الحسابات|حساب|حسابات|المخزون|مخزون|المستودع|المستودعات|مستودع|مستودعات|الخزينة|الخزائن|خزينة|خزائن|الأصل|الأصول|أصل|أصول|القسم|الأقسام|قسم|أقسام|المحتمل|التشغيل|الإصدار|المصروف|المصروفات|مصروف|مصروفات|الإيصال|العقد|الوردية|الشحنة|customer|supplier|product|invoice|voucher|order|employee|payroll|leave|task|opportunity|quotation|return|payment|account|asset|department)/i;
const ACTION_CLAIM_RE =
  /(قمت\s+ب?\s*(إنشاء|تسجيل|ترحيل|إصدار|صرف|قبض|سداد|دفع))|(تم\s+(الآن\s+)?(إنشاء|تسجيل|ترحيل|إصدار|صرف|قبض|سداد|إنجاز|إكمال|إتمام|استكمال))|(أنشأت|سجّلت|سجلت|رحّلت|رحلت|أصدرت|صرفت|قبضت|سدّدت|سددت|دفعت|أنجزت|أنجز|أكملت|أكمل|أتممت|أتم)/;
/**
 * English past-tense business actions ("Created invoice INV-1", "Posted
 * successfully"). Phase-0 audit: the Arabic-only regex let English
 * fabrications pass silently. Word boundaries + a claim verb — evidence
 * matching downstream still decides truth, so honest English summaries
 * after real writes are not harmed.
 */
const ACTION_CLAIM_RE_EN =
  /\b(created|posted|issued|recorded|paid|completed|saved|generated)\b/i;
/** English global-completion scope ("all tasks completed", "everything done"). */
const GLOBAL_SCOPE_RE_EN =
  /\b(all|every|everything)\b[^.\n]{0,40}\b(tasks?|done|completed|finished|requirements?)\b|\b(tasks?|everything)\b[^.\n]{0,30}\b(completed|done|finished)\b/i;
const COMPLETION_VERB_RE_EN = /\b(completed|finished|done|all set)\b/i;

/**
 * ادعاء إنجاز شامل ("تم إنجاز كافة المهام"، "أكملت كل المطلوب") — الجلسة
 * 2026-09-24: النموذج أعلن "تم إنجاز كافة المهام المطلوبة بنجاح" بينما
 * التركيبات والسندات فاشلة. فعل الإتمام وحده ("انتهيت من البحث") صادق
 * غالباً بعد قراءات، لذا يُشترط نطاق شامل (كافة/جميع/…) ليُعد ادعاءً.
 * الدليل هنا جدول مهام السجل لا أرقام المستندات: أي بند فاشل يعني الكذب
 * بالإغفال حتى لو بعض البنود نُفذت فعلاً.
 */
const GLOBAL_SCOPE_RE = /(كافة|كافه|جميع|جميعا|جميعاً|كل\s+(المهام|المطلوب|المستندات|العمليات|ما\s+طلب)|كامل|كاملة|كاملا|كاملاً|تماماً|بالكامل|المطلوبة?)/;
const COMPLETION_VERB_RE = /(تم\s+(الآن\s+)?(إنجاز|إكمال|إتمام|استكمال|الانتهاء))|(أنجزت|أنجز|أكملت|أكمل|أتممت|أتم|انتهيت|انتهى|اكتمل|اكتملت|مكتمل|خلصت)/;

// French/Spanish completion & action claims (matched on accent-folded text).
const ACTION_CLAIM_RE_FR_ES =
  /\b(?:j'ai\s+)?(?:cree|creee|enregistre|enregistree|comptabilise|comptabilisee|publie|publiee|paye|payee|regle|reglee|encaisse|encaissee|valide|validee|ajoute|ajoutee|modifie|modifiee|supprime|supprimee|termine|effectue|creado|creada|registrado|registrada|contabilizado|contabilizada|publicado|publicada|pagado|pagada|cobrado|cobrada|guardado|guardada|anadido|anadida|agregado|agregada|modificado|modificada|eliminado|eliminada|completado|finalizado)\b/;
const GLOBAL_SCOPE_RE_FR_ES =
  /\b(?:toutes\s+les\s+taches|tout\s+est\s+(?:termine|fait|pret)|tous\s+les\s+elements|todas\s+las\s+tareas|todo\s+(?:esta\s+)?(?:completado|listo|hecho|terminado)|todos\s+los\s+(?:elementos|pendientes))\b/;
const COMPLETION_VERB_RE_FR_ES =
  /\b(?:termine\w*|fini\w*|pret\w*|fait\w*|complet\w*|finaliz\w*|listo\w*|hech\w*)\b/;
const ENTITY_NOUN_RE_FR_ES =
  /\b(?:client|clients|fournisseur|fournisseurs|produit|produits|facture|factures|ecriture|ecritures|compte|comptes|employe|employes|salaire|salaires|commande|commandes|recu|devis|cliente|clientes|proveedor|proveedores|producto|productos|factura|facturas|asiento|asientos|cuenta|cuentas|empleado|empleados|nomina|nominas|pedido|pedidos|recibo|recibos|pago|pagos)\b/i;

function foldForClaims(s: string): string {
  return s.normalize('NFD').replace(/\p{M}+/gu, '').toLowerCase();
}

/** True when the reply asserts global completion of the whole task. */
export function claimsGlobalCompletion(content: string): boolean {
  if (!content) return false;
  const t = content.trim();
  // Interrogatives ("هل اكتملت…؟") ask — they assert nothing.
  if (/^(هل\b)/.test(t) || t.includes('؟') || t.includes('?')) return false;
  if (COMPLETION_VERB_RE.test(content) && GLOBAL_SCOPE_RE.test(content)) return true;
  if (COMPLETION_VERB_RE_EN.test(content) && GLOBAL_SCOPE_RE_EN.test(content)) return true;
  const folded = foldForClaims(content);
  return COMPLETION_VERB_RE_FR_ES.test(folded) && GLOBAL_SCOPE_RE_FR_ES.test(folded);
}

/** True when the reply asserts a completed business action. */
export function claimsBusinessAction(content: string): boolean {
  if (!content) return false;
  // Interrogatives ask — assert nothing (mirrors claimsGlobalCompletion).
  const t = content.trim();
  if (/^(هل\b)/.test(t) || t.includes('؟') || t.includes('?')) return false;
  const folded = foldForClaims(content);
  const hasDocOrEntity =
    DOC_ANY_RE.test(content) || /مرحّل|مُرحّل|Posted/i.test(content) || ENTITY_NOUN_RE.test(content) || ENTITY_NOUN_RE_FR_ES.test(folded);
  if (!hasDocOrEntity) return false;
  return ACTION_CLAIM_RE.test(content) || ACTION_CLAIM_RE_EN.test(content) || ACTION_CLAIM_RE_FR_ES.test(folded);
}

/** Entity nouns mentioned in a claim (Arabic keys keep legacy casing; Latin keys lowercased). */
export function extractClaimedEntities(content: string): string[] {
  const out: string[] = [];
  const re = new RegExp(ENTITY_NOUN_RE.source, 'gi');
  let m: RegExpExecArray | null;
  while ((m = re.exec(content)) !== null) {
    const norm = m[0].replace(/^(ال|لل)/, '');
    if (norm && !out.includes(norm)) out.push(norm);
  }
  const folded = foldForClaims(content);
  const reLatin = new RegExp(ENTITY_NOUN_RE_FR_ES.source, 'gi');
  while ((m = reLatin.exec(folded)) !== null) {
    const norm = m[0].toLowerCase();
    if (norm && !out.includes(norm)) out.push(norm);
  }
  return out;
}

/**
 * Remove fake tool-execution blocks that some models imitate from the
 * flattened-history format (e.g. `[تم تنفيذ: search.accounts] {...}` or
 * `[TOOL_RESULT: search.accounts] {...}`). A model writing one of these
 * lines in its reply means the tool was NOT actually executed — the text
 * is a hallucinated imitation of internal context and must never reach the
 * UI, where it would look like a real tool result.
 *
 * Moved here from chatEngine.ts alongside the fabrication guard (same
 * threat family: model-imitated execution evidence).
 */
export function stripImitationToolBlocks(content: string): string {
  if (!content) return content;
  const BLOCK_START = /^\s*(?:\[(?:تم (?:تنفيذ|استدعاء):|TOOL_RESULT:|TOOL_CALLED:)|@@@call:)/;
  const PAYLOAD_LINE = /^\s*[{}[\]"']/;
  // Input-only fences the model must never echo: untrusted-data and
  // attachment blocks exist in history as CONTEXT for the model. When they
  // appear in assistant OUTPUT it is parroting (seen live: whole JSON dumps
  // with fences rendered as chat bubbles), not content — drop the whole span.
  const FENCE_START = /^\s*<<<(BEGIN_UNTRUSTED_DATA|BEGIN_ATTACHMENT)\b/;
  const FENCE_END = /^\s*<<<(END_UNTRUSTED_DATA|END_ATTACHMENT)\b/;
  const filtered: string[] = [];
  let skipPayload = false;
  let skipFence = false;
  for (const line of content.split('\n')) {
    if (skipFence) {
      if (FENCE_END.test(line)) skipFence = false;
      continue;
    }
    if (FENCE_START.test(line)) {
      skipFence = true;
      continue;
    }
    if (BLOCK_START.test(line)) {
      skipPayload = true;
      continue;
    }
    if (skipPayload && PAYLOAD_LINE.test(line)) continue;
    skipPayload = false;
    filtered.push(line);
  }
  return filtered.join('\n').trim();
}

/**
 * Arabic noun → English tool-payload counterpart. Tool results are JSON with
 * English keys/values (`customerId`, `voucherNumber`…), while honest
 * follow-up summaries are Arabic ("أنشأت العميل بنجاح"). Without this
 * bridge every numberless Arabic summary after a REAL write would be
 * "corrected" as fabrication — pressuring re-execution and duplicates.
 */
export const NOUN_EN: Record<string, string> = {
  عميل: 'customer', عملاء: 'customer', مورد: 'supplier', موردين: 'supplier',
  منتج: 'product', منتجات: 'product', صنف: 'product', أصناف: 'product',
  فاتورة: 'invoice', فواتير: 'invoice', سند: 'voucher', سندات: 'voucher',
  قيد: 'journal', قيود: 'journal', موظف: 'employee', موظفين: 'employee',
  راتب: 'payroll', رواتب: 'payroll', مسير: 'payroll',
  إجازة: 'leave', إجازات: 'leave', مهمة: 'task', مهام: 'task',
  فرصة: 'opportunity', فرص: 'opportunity', عرض: 'quotation', عروض: 'quotation',
  مردود: 'return', مرتجع: 'return', طلب: 'order', طلبات: 'order',
  دفعة: 'batch', دفعات: 'batch', حساب: 'account', حسابات: 'account',
  مخزون: 'stock', مستودع: 'warehouse', مستودعات: 'warehouse',
  خزينة: 'cash', خزائن: 'cash', أصل: 'asset', أصول: 'asset',
  قسم: 'department', أقسام: 'department', محتمل: 'lead',
  تشغيل: 'work_order', إصدار: 'issue', مصروف: 'expense', مصروفات: 'expense',
  إيصال: 'receipt', عقد: 'contract', وردية: 'shift', شحنة: 'shipment',
  // French & Spanish entity nouns (folded lowercase) → tool payload nouns.
  client: 'customer', clients: 'customer', fournisseur: 'supplier', fournisseurs: 'supplier',
  produit: 'product', produits: 'product', facture: 'invoice', factures: 'invoice',
  ecriture: 'journal', ecritures: 'journal', compte: 'account', comptes: 'account',
  employe: 'employee', employes: 'employee', salaire: 'payroll', salaires: 'payroll',
  commande: 'order', commandes: 'order', recu: 'receipt', devis: 'quotation',
  cliente: 'customer', clientes: 'customer', proveedor: 'supplier', proveedores: 'supplier',
  producto: 'product', productos: 'product', factura: 'invoice', facturas: 'invoice',
  asiento: 'journal', asientos: 'journal', cuenta: 'account', cuentas: 'account',
  empleado: 'employee', empleados: 'employee', nomina: 'payroll', nominas: 'payroll',
  pedido: 'order', pedidos: 'order', recibo: 'receipt', recibos: 'receipt',
  pago: 'payment', pagos: 'payment',
};

/**
 * Recent SUCCESSFUL tool payloads only (failures/rejections are not
 * evidence). Shared by write-claim matching and the data-figure guard.
 */
export function recentSuccessfulToolEvidence(history: LlmMessage[]): string[] {
  const evidence: string[] = [];
  for (let i = history.length - 1; i >= 0 && evidence.length < 15; i--) {
    const h = history[i];
    if (h.role !== 'tool' || typeof h.content !== 'string') continue;
    // Failure results start with "خطأ:" / rejection text — only success
    // payloads count as evidence.
    if (/^\s*(خطأ:|تم رفض العملية|Error:|POST BLOCKED|Entity reference clarification required)/.test(h.content)) continue;
    evidence.push(h.content);
  }
  return evidence;
}

/** Arabic-Indic/Persian digits → Western, thousands separators stripped. */
function normalizeDigitsForClaims(s: string): string {
  return s
    .replace(/[٠-٩]/g, (d) => String('٠١٢٣٤٥٦٧٨٩'.indexOf(d)))
    .replace(/[۰-۹]/g, (d) => String('۰۱۲۳۴۵۶۷۸۹'.indexOf(d)))
    .replace(/[,٬]/g, '');
}

/** Distinct canonical figures in a reply ("1,000" ≡ "١٠٠٠" ≡ 1000). */
export function extractClaimFigures(content: string): Set<string> {
  const out = new Set<string>();
  const normalized = normalizeDigitsForClaims(content ?? '');
  for (const m of normalized.matchAll(/-?\d+(?:\.\d+)?/g)) {
    const n = Number(m[0]);
    if (Number.isFinite(n)) out.add(String(n));
  }
  return out;
}

const DATA_ZERO_CLAIM_RE =
  /(لا توجد|لا يوجد|لم تسجل|لم يتم تسجيل|خالٍ تماماً|خالٍ من|غير مسجلة?)[^.\n]{0,50}(مبيعات|حركات|عمليات|نتائج|فواتير|قيود|سندات)|(مبيعات|فواتير|نتائج|عمليات)[^.\n]{0,40}(لا توجد|غير مسجلة?|صفر|خالية)/;

/**
 * True when a reply PRESENTS business data (a numeric table, currency
 * figures, or an explicit zero-result assertion) rather than merely
 * discussing. Write-claim regexes never see pure data answers — the
 * 2027-01-01 audit reply presented a full sales table (with an invented
 * zero-December row) that passed every write guard because it asserted
 * no write at all.
 */
export function claimsDataFigures(content: string): boolean {
  if (!content) return false;
  const t = content.trim();
  if (/^(هل\b)/.test(t)) return false;
  const figures = extractClaimFigures(content);
  if (figures.size === 0) return DATA_ZERO_CLAIM_RE.test(content);
  const tableRows = content.split('\n').filter((l) => /^\s*\|/.test(l) && /\d/.test(normalizeDigitsForClaims(l)));
  if (tableRows.length > 0) return true;
  const currencyFigures = content.match(/\d[\d,٬.]*(?:\s*(?:ر\.ي|ر\.س|د\.إ|ج\.م|د\.ك|ر\.ق|ر\.ع|د\.ب|YER|SAR|USD|AED|EGP|KWD|QAR|OMR|BHD))|\$\s*\d/g);
  if ((currencyFigures?.length ?? 0) >= 1 && figures.size >= 2) return true;
  return DATA_ZERO_CLAIM_RE.test(content);
}

/**
 * Are the reply's figures grounded in recent successful tool payloads?
 * True when evidence exists AND (no figures to check OR ≥50% of distinct
 * figures appear as standalone numbers in the evidence). Deliberately a
 * grounding floor, not a semantic verifier — month-label correctness is
 * the formatter's job (local dates), this guard's job is "never invent
 * numbers without querying".
 */
export function dataClaimGrounded(history: LlmMessage[], content: string): boolean {
  const evidence = recentSuccessfulToolEvidence(history);
  if (evidence.length === 0) return false;
  const figures = extractClaimFigures(content);
  if (figures.size === 0) return true;
  const evidenceText = normalizeDigitsForClaims(evidence.join('\n'));
  let matched = 0;
  for (const fig of figures) {
    const escaped = fig.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    if (new RegExp(`(?<![\\d.])${escaped}(?![\\d.])`).test(evidenceText)) matched++;
  }
  return matched / figures.size >= 0.5;
}

/**
 * Cross-check a claim against recent SUCCESSFUL tool payloads in history
 * (Phase-4 extraction from chatEngine; pure). Numbered claims need the
 * document token (raw or separator-squashed); numberless claims pass on
 * an entity-noun match (AR↔EN bridge via NOUN_EN).
 */
export function claimMatchesExecutedWrite(history: LlmMessage[], content: string): boolean {
  const claimed = new Set<string>();
  const re = new RegExp(DOC_ANY_RE.source, 'gi');
  let m: RegExpExecArray | null;
  while ((m = re.exec(content)) !== null) {
    claimed.add(m[0].toUpperCase());
  }
  const squash = (s: string): string => s.replace(/[\s-]+/g, '');
  const evidence = recentSuccessfulToolEvidence(history).map((s) => s.toUpperCase());
  if (claimed.size > 0) {
    for (const flat of evidence) {
      const flatSquashed = squash(flat);
      for (const doc of claimed) {
        // Match raw AND separator-insensitive ("PV-000123" ≡ "PV 000123")
        // — comparing only squashed forms broke the common hyphenated case.
        if (doc && (flat.includes(doc) || flatSquashed.includes(squash(doc)))) return true;
      }
    }
    return false;
  }
  // Numberless claim ("أنشأت العميل بنجاح"): pass only when a recent
  // successful tool result mentions the same entity noun — an honest
  // follow-up summary after a real write. Otherwise it is fabrication.
  // (Numbered claims above stay strict: invented numbers need numbers.)
  const nouns = extractClaimedEntities(content);
  if (nouns.length === 0) return false;
  return evidence.some((flat) =>
    nouns.some((n) => {
      const up = n.toUpperCase();
      const en = NOUN_EN[n]?.toUpperCase();
      return flat.includes(up) || (en !== undefined && flat.includes(en));
    }),
  );
}

/** Inputs for the final-text anti-fabrication decision (Phase-6 extraction
 *  from chatEngine.finalizeText; pure — the engine supplies evidence). */
export interface FinalTextGuardInput {
  raw: string;
  /** Successful writes executed during THIS send. */
  successfulWritesThisSend: number;
  /**
   * Successful READ tools executed during THIS send (data-guard gate).
   * Optional for back-compat: the data trip only fires when BOTH this
   * and dataClaimGrounded are explicitly supplied by the engine.
   */
  successfulReadsThisSend?: number;
  /** dataClaimGrounded(history, raw) — figures backed by tool evidence? */
  dataClaimGrounded?: boolean;
  /** Failed task names from the session ledger (global-completion check). */
  failedTaskNames: string[];
  /** claimMatchesExecutedWrite(history, raw) — evidence-backed claim? */
  claimMatchesExecutedWrite: boolean;
  /** stripImitationToolBlocks(raw) !== raw */
  hasImitationBlocks: boolean;
}

export type FinalTextVerdict =
  | { action: 'pass' }
  | { action: 'correct'; extraContext?: string };

/**
 * Decide whether a final assistant reply must be corrected before display.
 * Order matters (first trip wins), preserving the engine's long-standing
 * semantics:
 *  1. Business-action claim with zero writes this send and no evidence.
 *  2. Global-completion claim while ledger items failed (ALWAYS trips —
 *     partial success + "all done" is a lie by omission), or with no
 *     writes/no evidence on a clean ledger.
 *  3. Textual imitation tool-blocks with zero writes this send.
 *  4. Data figures (tables/amounts/zero-assertions) with zero reads this
 *     send and ungrounded figures (engine-supplied fields only).
 */
/**
 * Synthetic correction turn injected after a fabrication trip (Phase-9
 * extraction from chatEngine.correctFabricatedReply; pure string shaping).
 * The model must either call the real tool or honestly admit nothing ran.
 */
export function buildFabricationCorrectionMessage(extraContext?: string): string {
  return (
    '[System guard — mandatory]: Your previous reply claimed a completed business write (create/post/pay/update) with NO real executed write tool behind it. That claim will NOT be shown to the user. Do ONE of two things now: (1) emit the real function tool call(s) with the known arguments, OR (2) honestly tell the user in their reply language that nothing was executed and state why.' +
    (extraContext ?? '')
  );
}

/**
 * Phase-2 JEV claim scores → correction decision (pure). The three Nouls
 * (assertsAction / namesEntity / globalCompletion) are asked in the same
 * speculative call as the draft safety guard, after the deterministic
 * guard has already passed. Scores are combined with the same evidence
 * the deterministic guard uses — executed writes and matched-write
 * evidence — so JEV only catches paraphrases the regex missed and can
 * never override real execution evidence.
 */
export interface JevClaimScores {
  assertsAction: number;
  namesEntity: number;
  globalCompletion: number;
}

export const JEV_CLAIM_ASSERT_MIN = 0.8;
export const JEV_CLAIM_ENTITY_MIN = 0.6;
export const JEV_CLAIM_GLOBAL_FAILED_MIN = 0.8;
export const JEV_CLAIM_GLOBAL_NOWRITE_MIN = 0.85;

export function evaluateJevClaimScores(
  scores: JevClaimScores,
  input: {
    failedTaskNames: string[];
    successfulWritesThisSend: number;
    claimMatchesExecutedWrite?: boolean;
  },
): FinalTextVerdict {
  const noWrites = input.successfulWritesThisSend === 0;
  const hasEvidence = input.claimMatchesExecutedWrite === true;
  if (
    noWrites
    && !hasEvidence
    && scores.assertsAction >= JEV_CLAIM_ASSERT_MIN
    && scores.namesEntity >= JEV_CLAIM_ENTITY_MIN
  ) {
    return { action: 'correct' };
  }
  if (scores.globalCompletion >= JEV_CLAIM_GLOBAL_FAILED_MIN && input.failedTaskNames.length > 0) {
    return {
      action: 'correct',
      extraContext: ` بنود ما زالت فاشلة في هذه الجلسة (من جدول المهام): ${input.failedTaskNames.join('؛ ')} — اذكرها صراحة واسأل المستخدم عن إصلاحها، ولا تدّعِ اكتمالها أبداً.`,
    };
  }
  if (noWrites && !hasEvidence && scores.globalCompletion >= JEV_CLAIM_GLOBAL_NOWRITE_MIN) {
    return { action: 'correct' };
  }
  return { action: 'pass' };
}

export function evaluateFinalTextGuards(input: FinalTextGuardInput): FinalTextVerdict {
  const noWrites = input.successfulWritesThisSend === 0;
  if (noWrites && claimsBusinessAction(input.raw) && !input.claimMatchesExecutedWrite) {
    return { action: 'correct' };
  }
  // Data-figure guard (2027-01-01 audit): a reply presenting tables/amounts/
  // zero-assertions with NO successful read this send and figures UNGROUNDED
  // in any recent tool evidence is invented data — correct it into a real
  // query. Fires only when the engine supplies both new fields; follow-up
  // explanations grounded in a previous send's evidence pass untouched.
  if (
    input.successfulReadsThisSend === 0
    && noWrites
    && input.dataClaimGrounded === false
    && claimsDataFigures(input.raw)
  ) {
    return {
      action: 'correct',
      extraContext: ' [DATA GUARD]: الرد يعرض جدولاً/أرقاماً/ادعاء صفر دون أي استعلام ناجح في هذا الإرسال ودون أرقام مؤسَّسة في مخرجات أدوات سابقة — لا تخترع بيانات أبداً: نفّذ الآن أداة القراءة المناسبة (analytics.query أو search.*) ثم أجب من نتيجتها حصراً، أو صرّح صراحة بأن البيانات غير متوفرة بعد التحقق.',
    };
  }
  if (claimsGlobalCompletion(input.raw)) {
    if (input.failedTaskNames.length > 0) {
      return {
        action: 'correct',
        extraContext: ` بنود ما زالت فاشلة في هذه الجلسة (من جدول المهام): ${input.failedTaskNames.join('؛ ')} — اذكرها صراحة واسأل المستخدم عن إصلاحها، ولا تدّعِ اكتمالها أبداً.`,
      };
    }
    if (noWrites && !input.claimMatchesExecutedWrite) {
      return { action: 'correct' };
    }
  }
  if (input.hasImitationBlocks && noWrites) {
    return { action: 'correct' };
  }
  return { action: 'pass' };
}

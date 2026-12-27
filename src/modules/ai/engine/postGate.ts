/**
 * postGate — NO-POSTING-BY-DEFAULT enforcement (product directive,
 * 2026-12-10): no agent command may POST anything (journal entry, stock
 * move, balance effect) unless the user's originating text explicitly
 * asked for posting. Draft creation stays allowed; posting is opt-in per
 * request, and the intent is recorded on the batch row so restarts and
 * resumptions cannot smuggle posting in through a stale path.
 *
 * Enforcement is DETERMINISTIC (not prompt-dependent): the chat engine
 * computes `postIntent` from the user's own words at send time and stamps
 * it on every ToolContext; `runToolCalls` refuses posting tools BEFORE
 * any card, `executeToolCall` re-checks (covers the batch worker), and
 * `api/batch.ts` refuses posting items at enqueue time. The system
 * prompt tells the model to create drafts — but the gate, not the
 * prompt, is the guarantee.
 *
 * Detection is deliberately conservative and NEGATION-AWARE: "بدون ترحيل"
 * / "لا ترحّل" must never read as a posting request. Arabic is folded
 * (diacritics, alef/ya/ta-marbuta variants, tatweel) so spelling variants
 * of the same intent match. English post/posting verbs are accepted for
 * bilingual commands. The pure detector is unit-pinned
 * (postGate.test.ts) — including the negation corpus.
 */

/**
 * ── NOTE ON FORM ───────────────────────────────────────────────────────────
 * Every pattern below is written in **folded form** (no diacritics, ة→ه,
 * ى→ي, إأآ→ا) because it is matched against `foldArabic()` output, never
 * against raw user text — the same convention `requestPlanner.ts` documents
 * for LEG_NOISE. Writing them in un-folded Arabic is a silent miss: the
 * NEGATION_RE entries `مسودة فقط` / `كمسودة` / `اتركها مسودة` never matched
 * their folded equivalents ("مسوده") — so a user saying "سجّلها كمسودة فقط"
 * was only saved by the verb pattern NOT firing, not by the veto.
 * ──────────────────────────────────────────────────────────────────────────
 *
 * Phase-0 fix: the old pattern demanded a CLITIC SUFFIX on the verb
 * (`اعتمدها`, `نفّذها`), so the natural, explicit phrasings «نفّذ القيد»،
 * «اعتمد المسير»، «اقفل السنة المالية»، «سجّل القيد» did NOT match — while
 * system-prompt rule 57 (systemPrompt.ts:151) instructs the model that they
 * ARE explicit posting permission. Every miss refused the tool and burned a
 * full agent cycle.
 *
 * Widening the bare STEMS is NOT safe: «سجّل عميلاً جديداً» (create), «نفّذ
 * البحث» (run) and «قيد التنفيذ» (a work-order STATUS, not a posting) would
 * all become posting permission — a false POSITIVE that posts money the user
 * never asked to post. So each widened verb is paired with its LEDGER OBJECT
 * (قيد/مسير/فواتير/فترة/إقرار/سنة…), which is what makes it unambiguous.
 * `رحّل/ترحيل/مرحّل` and the English verbs stay bare — already unambiguous.
 * Negation remains the overpowering veto (NEGATION_RE below).
 */
const POST_VERB_RE =
  new RegExp(
    [
      // Already-unambiguous posting verbs — bare stems + clitics.
      'رحّل', 'رحل', 'ترحيل', 'الترحيل', 'ترحيلها', 'ترحيله', 'ترحيلهم',
      'مرحّل', 'مرحلة', 'مرحله', 'ارحل',
      // Verb + ledger object (the four documented phrasings that missed).
      // Object words in FOLDED form: قيد, القيود, المسير, الفواتير→الفواتير(no ة),
      // يومية→يوميه, محاسبية→محاسبيه …
      '(?:نفّذ|نفذ|نفّذه|نفذه)\\s*(?:ال)?(?:قيد|القيود|المسير|الترحيل|المعالجه|العمليات|الفواتير|المستندات|الرواتب)',
      '(?:اعتماد|اعتمد|اعتمدها|اعتمده)\\s*(?:ال)?(?:قيد|القيود|المسير|الترحيل|الفواتير|المستندات|الفتره|الفترة|الاقرار|الرواتب|المعالجه)',
      '(?:اقفال|اقفل|اقفلها)\\s*(?:ال)?(?:سنه|سنة|الفتره|الفترة|الشهر|العام|الحساب|الاقرار)',
      '(?:سجل|سجّل|سجلها)\\s*(?:ال)?(?:قيد|القيود|الترحيل|مسير)',
      '(?:قيد|قيّد|قيّدها)\\s+(?:يوميه|يومية|القيود|محاسبي|محاسبيه|محاسبية|جديد|مجموعه|مجموعة)',
      '(?:ثبت|ثبّت)\\s*(?:الترحيل|القيد)',
      // English commands (Latin word boundaries — regex runs on folded text).
      'post\\s+(?:it|them|this|the|all)\\b',
      '\\bpost(?:ed|ing)?\\b',
      'book\\s+it\\b',
      // French folded (accents stripped by foldArabic): comptabiliser/comptabilise, publier, passer en comptabilite
      'comptabilis(?:e|er|ez|ons|ent)',
      'passer\\s+en\\s+comptabilite',
      'publier\\s+(?:l\'ecriture|les\\s+ecritures|la\\s+piece)',
      // Spanish folded: contabilizar/contabiliza, registrar en contabilidad
      'contabiliz(?:a|ar|ad|an)',
      'registrar\\s+en\\s+contabilidad',
    ].join('|'),
  );
/** Work-order execution states — قيد التنفيذ is NOT a posting request. */
const WORK_ORDER_STATUS_RE = /(قيد|تحت)\s*(ال)?(تنفيذ|تشغيل|تنفيذه)/;
/**
 * Negation corpus in FOLDED form (see the NOTE ON FORM above).
 * Phase-0 fix: `مسودة فقط` / `كمسودة` / `يبقى مسودة` / `اتركها مسودة` were
 * written un-folded while the text they test is folded (ة→ه), so those four
 * alternatives could NEVER fire. They are written here as their folded
 * spellings (مسوده/يبقي…) so "as a draft only" genuinely vetoes.
 */
const NEGATION_RE =
  /(لا\s+(?:ترحّل|ترحل|تُرحّل|ترحيل)|(?:من\s+)?دون\s+(?:الترحيل|ترحيل)|بدون\s+(?:الترحيل|ترحيل)|من\s+غير\s+(?:الترحيل|ترحيل)|عدم\s+(?:الترحيل|ترحيل)|مسوده\s+فقط|مسودة\s+فقط|كمسوده|كمسودة|يبقي\s+مسوده|يبقى\s+مسوده|اتركها\s+مسوده|اتركها\s+مسودة|draft\s+only|without\s+posting|do\s+not\s+post|don't\s+post|لا\s+تنفّذ\s+القيد|ne\s+comptabilis|pas\s+comptabilis|sans\s+comptabilisation|brouillon\s+uniquement|en\s+brouillon|no\s+contabiliz|sin\s+contabilizar|solo\s+borrador)/;

function foldArabic(text: string): string {
  return text
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '') // Latin accents (é→e, ó→o) — Arabic tashkeel also removed below
    .replace(/[ً-ٟ]/g, '') // tashkeel
    .replace(/ـ+/g, '') // tatweel
    .replace(/[إأآ]/g, 'ا')
    .replace(/ى/g, 'ي')
    .replace(/ة/g, 'ه');
}

/**
 * True ONLY when the user's text explicitly asks to post. Any negation
 * near posting vetoes the whole request (fail-safe toward drafts).
 */
export function detectExplicitPostIntent(userText: string | null | undefined): boolean {
  if (!userText || !userText.trim()) return false;
  const folded = foldArabic(userText.toLowerCase());
  if (NEGATION_RE.test(folded)) return false;
  // قيد التنفيذ / قيد التشغيل is a work-order STATUS, never a posting
  // request — check it before the verb patterns that contain قيد.
  if (WORK_ORDER_STATUS_RE.test(folded) && !POST_VERB_RE.test(folded.replace(WORK_ORDER_STATUS_RE, ' '))) return false;
  return POST_VERB_RE.test(folded);
}

import type { ToolDefinition } from '../types';

/**
 * Tools whose execution POSTS (creates JE / moves stock / settles
 * balances). Membership is by tool NAME pattern — the same names the
 * registry classifies `dangerLevel:'post'`, plus composite wizards that
 * create+post in one step (their dangerLevel is 'write' historically,
 * so the gate must not rely on dangerLevel alone).
 */
export const POSTING_TOOL_RE =
  /(^|\.)(post_|.*_post_.*|create_and_post|convert_.*_to_.*post|process_payroll|pay_end_of_service|run_depreciation|close_fiscal_year|post_stock|post_payroll|post_leave)/;

export function isPostingToolName(name: string | null | undefined): boolean {
  if (!name) return false;
  return POSTING_TOOL_RE.test(name);
}

/**
 * Phase-0: the author-declared source of truth for "this call posts to the
 * ledger", replacing name guessing.
 *
 * The name pattern and `postsLedger` are a belt AND braces: the flag is what
 * a tool author declares, the regex is the backstop for definitions that
 * predate the field. Both must be ORed — never just one.
 *
 * Preventive backstop: if a tool name carries the posting regex but has no
 * `postsLedger`, it is treated as posting (fail-safe). If it declares
 * `postsLedger: true`, it is posting regardless of its name.
 */
export function isPostingTool(tool: ToolDefinition | null | undefined): boolean {
  if (!tool) return false;
  return tool.postsLedger === true || isPostingToolName(tool.name) || tool.dangerLevel === 'post';
}

/**
 * Draft-creation tools that accept an explicit status argument — the
 * status must be forced to 'draft' unless posting was requested (the
 * tool layer honors ctx.postRequested; this helper is the shared check
 * for gates that inspect raw args, e.g. batch preflight).
 */
export function argsForcePostedStatus(args: Record<string, unknown> | null | undefined): boolean {
  if (!args || typeof args !== 'object') return false;
  const status = args.status;
  return typeof status === 'string' && status.trim().toLowerCase() === 'posted';
}

export const POST_BLOCKED_MESSAGE =
  'POST BLOCKED (policy): The user did NOT explicitly request posting in the current command. Create draft(s) only (create_* tools without status="posted", never post_* tools), then tell the user in their reply language that the documents are ready as drafts and offer to post them if requested. Do not retry posting tools unless a later user message explicitly asks to post.';

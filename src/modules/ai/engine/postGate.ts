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

const POST_VERB_RE =
  /(رحّل|رحل|ترحيل|التَرحيل|ترحيلها|ترحيله|ترحيلهم|مرحّل|مرحّلة|مرحله|اعتمدها|اعتمادها|نفّذها|نفذها|سجّلها\s+مرح|قيّدها|قيده|قيّد|post(?:ed|ing)?\b|book\s+it\b)/;
const NEGATION_RE =
  /(لا\s+(?:ترحّل|ترحل|تُرحّل|ترحيل)|(?:من\s+)?دون\s+(?:الترحيل|ترحيل)|بدون\s+(?:الترحيل|ترحيل)|من\s+غير\s+(?:الترحيل|ترحيل)|عدم\s+(?:الترحيل|ترحيل)|مسودة\s+فقط|كمسودة|يبقى\s+مسودة|اتركها\s+مسودة|draft\s+only|without\s+posting|do\s+not\s+post|لا\s+تنفّذ\s+القيد)/;

function foldArabic(text: string): string {
  return text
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
  return POST_VERB_RE.test(folded);
}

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
  '⛔ الترحيل ممنوع في هذا الأمر: لم يطلب المستخدم الترحيل صراحة. نفّذ المطلوب كمسودات فقط (create_* بدون post_*)، ثم أخبر المستخدم أن المستندات جاهزة مسودةً واعرض ترحيلها إن أراد — ولا تستدعِ أدوات الترحيل ما لم يطلبها نصاً في أمر لاحق.';

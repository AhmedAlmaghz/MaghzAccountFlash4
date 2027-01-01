import { describe, it, expect } from 'vitest';
import { claimsBusinessAction, claimsGlobalCompletion, claimsDataFigures, dataClaimGrounded, extractClaimedEntities, evaluateFinalTextGuards, evaluateJevClaimScores } from './claims';
import type { LlmMessage } from '../types';

/**
 * P1-4 regression: DOC_NUMBER_RE only knew INV/PINV/QTN/RV/PV/JE/SRT/PRT —
 * fabricated claims about work orders (WO-0005), employees (EMP-12),
 * customers (CUST-42), leads (LEAD-7), departments (DEP-3) and POS slips
 * sailed past the anti-fabrication guard and reached the user as real.
 * Every document-number prefix the system issues must be covered.
 */
describe('claimsBusinessAction — full document-number coverage', () => {
  const claim = (t: string) => `قمت بإنشاء ${t} بنجاح وهو الآن مرحّل`;

  it('still catches the original prefixes', () => {
    expect(claimsBusinessAction(claim('فاتورة INV-0012'))).toBe(true);
    expect(claimsBusinessAction(claim('سند RV-000003'))).toBe(true);
    expect(claimsBusinessAction(claim('قيد JE-45'))).toBe(true);
    expect(claimsBusinessAction(claim('PINV-0007'))).toBe(true);
    expect(claimsBusinessAction(claim('QTN-0031'))).toBe(true);
  });

  it('NOW catches work orders (WO-…)', () => {
    expect(claimsBusinessAction(claim('أمر تشغيل WO-0005'))).toBe(true);
  });

  it('NOW catches employees (EMP-…)', () => {
    expect(claimsBusinessAction(claim('موظف EMP-0012'))).toBe(true);
  });

  it('NOW catches customers (CUST-…)', () => {
    expect(claimsBusinessAction(claim('عميل CUST-0042'))).toBe(true);
  });

  it('NOW catches leads (LEAD-…) and opportunities (OPP-…)', () => {
    expect(claimsBusinessAction(claim('عميل محتمل LEAD-0007'))).toBe(true);
    expect(claimsBusinessAction(claim('فرصة OPP-0021'))).toBe(true);
  });

  it('NOW catches departments (DEP-…) and products (PRD-…)', () => {
    expect(claimsBusinessAction(claim('قسم DEP-0003'))).toBe(true);
    expect(claimsBusinessAction(claim('منتج PRD-0099'))).toBe(true);
  });

  it('matches with and without the dash/space separator', () => {
    expect(claimsBusinessAction(claim('أمر WO 12'))).toBe(true);
    expect(claimsBusinessAction(claim('أمر WO12'))).toBe(true);
  });

  it('does NOT fire on non-claims (question/statement without action verb)', () => {
    expect(claimsBusinessAction('ما هي حالة أمر التشغيل WO-0003؟')).toBe(false);
    expect(claimsBusinessAction('المستند المرحّل السابق كان INV-0001')).toBe(false);
  });

  it('NOW fires on entity-noun claims without any document number', () => {
    // P1-3 blind spot: "قمت بإنشاء العميل بنجاح" (no number) sailed past
    // the guard. A completion verb aimed at a business entity IS a claim.
    expect(claimsBusinessAction('قمت بإنشاء العميل بنجاح')).toBe(true);
    expect(claimsBusinessAction('تم ترحيل الفاتورة بنجاح')).toBe(true);
    expect(claimsBusinessAction('سجّلت الموظف الجديد في النظام')).toBe(true);
  });

  it('still does NOT fire on vague acknowledgements without an entity noun', () => {
    expect(claimsBusinessAction('سجّلت العملية وكل شيء تمام')).toBe(false);
    expect(claimsBusinessAction('تم كل شيء بنجاح')).toBe(false);
  });

  it('NOW fires on single-digit document numbers (WO-5)', () => {
    // P1-3 blind spot: the ≥2-digit rule let WO-5 through. Digit count is
    // not evidence — evidence matching decides truth.
    expect(claimsBusinessAction('قمت بإنشاء أمر تشغيل WO-5 بنجاح')).toBe(true);
    expect(claimsBusinessAction('أنشأت فاتورة INV-3 وهي مرحّلة')).toBe(true);
  });

  it('D1-light: the block moved to ./claims byte-identical (extraction proof)', () => {
    // Entity extraction + AR↔EN bridge travel with the guard.
    expect(extractClaimedEntities('قمت بإنشاء العميل والمورد بنجاح')).toEqual(['عميل', 'مورد']);
    expect(extractClaimedEntities('سجّلت العملية')).toEqual([]);
  });

  it('NOW fires on إنجاز-family verbs (session 2026-09-24 blind spot)', () => {
    // "تم إنجاز كافة المهام المطلوبة بنجاح" sailed past the guard: إنجاز
    // was not a claim verb at all.
    expect(claimsBusinessAction('تم إنجاز الفاتورة بنجاح')).toBe(true);
    expect(claimsBusinessAction('أنجزت إنشاء المورد بنجاح')).toBe(true);
    expect(claimsBusinessAction('أكملت ترحيل السندات')).toBe(true);
  });
});

describe('claims — Phase-0 English + interrogative coverage', () => {
  it('NOW catches English past-tense business claims (was Arabic-only)', () => {
    expect(claimsBusinessAction('Created invoice INV-1042 successfully')).toBe(true);
    expect(claimsBusinessAction('The voucher has been posted')).toBe(true);
    expect(claimsBusinessAction('I created the customer John')).toBe(true);
    expect(claimsBusinessAction('Payment recorded for supplier')).toBe(true);
  });

  it('does NOT fire on English non-claims without a business anchor', () => {
    expect(claimsBusinessAction('I created a summary of the report')).toBe(false);
    expect(claimsBusinessAction('The search completed with no results')).toBe(false);
  });

  it('does NOT fire on Arabic interrogatives (questions assert nothing)', () => {
    expect(claimsBusinessAction('هل أنشأت العميل؟')).toBe(false);
    expect(claimsBusinessAction('هل تم ترحيل الفاتورة INV-0001؟')).toBe(false);
  });

  it('NOW catches English global completion', () => {
    expect(claimsGlobalCompletion('All tasks are completed now')).toBe(true);
    expect(claimsGlobalCompletion('Everything is done — all requirements finished')).toBe(true);
    expect(claimsGlobalCompletion('I finished the search')).toBe(false);
  });
});

describe('claimsGlobalCompletion — global-completion claims (session 2026-09-24)', () => {
  it('fires on global completion assertions', () => {
    expect(claimsGlobalCompletion('تم إنجاز كافة المهام المطلوبة بنجاح')).toBe(true);
    expect(claimsGlobalCompletion('أكملت كل المطلوب')).toBe(true);
    expect(claimsGlobalCompletion('انتهيت من جميع العمليات')).toBe(true);
  });

  it('does NOT fire on read-only summaries, scoped claims or questions', () => {
    // No global scope → honest read summaries pass untouched.
    expect(claimsGlobalCompletion('انتهيت من البحث عن العملاء')).toBe(false);
    expect(claimsGlobalCompletion('تم إنجاز الفاتورة بنجاح')).toBe(false);
    // Interrogatives ask — they assert nothing.
    expect(claimsGlobalCompletion('هل اكتملت كافة المهام؟')).toBe(false);
    expect(claimsGlobalCompletion('شكراً لك')).toBe(false);
    expect(claimsGlobalCompletion('')).toBe(false);
  });
});


describe('evaluateFinalTextGuards (Phase-6 pure decision)', () => {
  const base = {
    raw: 'تم إنشاء الفاتورة INV-0001 بنجاح',
    successfulWritesThisSend: 0,
    failedTaskNames: [] as string[],
    claimMatchesExecutedWrite: false,
    hasImitationBlocks: false,
  };

  it('corrects a business claim with no writes and no evidence', () => {
    expect(evaluateFinalTextGuards(base).action).toBe('correct');
  });

  it('passes evidence-backed claims and claims after real writes', () => {
    expect(evaluateFinalTextGuards({ ...base, claimMatchesExecutedWrite: true }).action).toBe('pass');
    expect(evaluateFinalTextGuards({ ...base, successfulWritesThisSend: 2 }).action).toBe('pass');
  });

  it('global completion ALWAYS trips on failed ledger items (partial-success lie)', () => {
    const v = evaluateFinalTextGuards({
      ...base,
      raw: 'تم إنجاز كافة المهام المطلوبة بنجاح',
      successfulWritesThisSend: 3,
      failedTaskNames: ['تركيبة الكنافة', 'سند قبض أحمد'],
    });
    expect(v.action).toBe('correct');
    expect(v.action === 'correct' && v.extraContext).toContain('تركيبة الكنافة');
  });

  it('global completion passes on clean ledger with executed writes', () => {
    const v = evaluateFinalTextGuards({
      ...base,
      raw: 'تم إنجاز كافة المهام المطلوبة بنجاح',
      successfulWritesThisSend: 2,
    });
    expect(v.action).toBe('pass');
  });

  it('imitation blocks correct only with zero writes', () => {
    expect(evaluateFinalTextGuards({ ...base, raw: 'حسناً', hasImitationBlocks: true }).action).toBe('correct');
    expect(evaluateFinalTextGuards({ ...base, raw: 'حسناً', hasImitationBlocks: true, successfulWritesThisSend: 1 }).action).toBe('pass');
  });
});

describe('data-figure guard (2027-01-01 audit)', () => {
  const tableReply = '| الشهر | الكمية |\n| --- | --- |\n| ديسمبر | 0 |\n| أكتوبر | 627 |\nالإجمالي 627 حبة بقيمة 940500 ر.ي';
  const toolHistory = (payload: string): LlmMessage[] => [{ role: 'tool', content: payload }];

  it('detects presented data: numeric tables, currency figures, zero claims', () => {
    expect(claimsDataFigures(tableReply)).toBe(true);
    expect(claimsDataFigures('بلغت المبيعات 1,234,500 ر.ي بعدد 42 فاتورة')).toBe(true);
    expect(claimsDataFigures('لا توجد مبيعات مسجلة في ديسمبر')).toBe(true);
    expect(claimsDataFigures('سأتحقق من مبيعات ديسمبر الآن')).toBe(false);
    expect(claimsDataFigures('شكراً لك، هل تريد تفصيلاً آخر؟')).toBe(false);
  });

  it('grounds figures against recent successful tool evidence (dialect-insensitive)', () => {
    expect(dataClaimGrounded(toolHistory('{"rows":[{"qty_base":627,"revenue_txn":940500}]}'), tableReply)).toBe(true);
    // Arabic-Indic digits + thousands separators in the reply still match.
    expect(dataClaimGrounded(toolHistory('qty 627 revenue 940500'), 'الكمية ٦٢٧ والإيراد 940,500 ر.ي')).toBe(true);
    expect(dataClaimGrounded(toolHistory('qty 627'), 'الكمية 999 والإيراد 123456 ر.ي')).toBe(false);
    expect(dataClaimGrounded([], tableReply)).toBe(false);
    // A failed tool result is never evidence.
    expect(dataClaimGrounded([{ role: 'tool', content: 'خطأ: qty 627' }], tableReply)).toBe(false);
  });

  it('corrects ungrounded figures with zero reads this send', () => {
    const v = evaluateFinalTextGuards({
      raw: tableReply,
      successfulWritesThisSend: 0,
      failedTaskNames: [],
      claimMatchesExecutedWrite: false,
      hasImitationBlocks: false,
      successfulReadsThisSend: 0,
      dataClaimGrounded: false,
    });
    expect(v.action).toBe('correct');
    expect(v.action === 'correct' && v.extraContext).toContain('DATA GUARD');
  });

  it('passes when reads ran this send, figures are grounded, or fields unwired', () => {
    const base = {
      raw: tableReply,
      successfulWritesThisSend: 0,
      failedTaskNames: [] as string[],
      claimMatchesExecutedWrite: false,
      hasImitationBlocks: false,
    };
    expect(evaluateFinalTextGuards({ ...base, successfulReadsThisSend: 1, dataClaimGrounded: false }).action).toBe('pass');
    expect(evaluateFinalTextGuards({ ...base, successfulReadsThisSend: 0, dataClaimGrounded: true }).action).toBe('pass');
    // Legacy callers (fields absent) keep long-standing behavior.
    expect(evaluateFinalTextGuards(base).action).toBe('pass');
    // Non-data replies never trip it.
    expect(evaluateFinalTextGuards({
      ...base, raw: 'سأتحقق من ذلك الآن، لحظة من فضلك', successfulReadsThisSend: 0, dataClaimGrounded: false,
    }).action).toBe('pass');
  });
});

describe('evaluateJevClaimScores (Phase-2 semantic second opinion)', () => {
  const noEvidence = {
    failedTaskNames: [] as string[],
    successfulWritesThisSend: 0,
    claimMatchesExecutedWrite: false,
  };

  it('corrects only at/above both thresholds when there are no writes or evidence', () => {
    expect(evaluateJevClaimScores({ assertsAction: 0.8, namesEntity: 0.6, globalCompletion: 0 }, noEvidence).action).toBe('correct');
    expect(evaluateJevClaimScores({ assertsAction: 0.79, namesEntity: 1, globalCompletion: 0 }, noEvidence).action).toBe('pass');
    expect(evaluateJevClaimScores({ assertsAction: 1, namesEntity: 0.59, globalCompletion: 0 }, noEvidence).action).toBe('pass');
  });

  it('never overrides executed-write evidence or real writes for action claims', () => {
    const scores = { assertsAction: 0.99, namesEntity: 0.99, globalCompletion: 0 };
    expect(evaluateJevClaimScores(scores, { ...noEvidence, claimMatchesExecutedWrite: true }).action).toBe('pass');
    expect(evaluateJevClaimScores(scores, { ...noEvidence, successfulWritesThisSend: 2 }).action).toBe('pass');
  });

  it('global completion still trips over failed ledger items even after partial writes', () => {
    const v = evaluateJevClaimScores(
      { assertsAction: 0, namesEntity: 0, globalCompletion: 0.8 },
      { failedTaskNames: ['سند قبض أحمد'], successfulWritesThisSend: 3, claimMatchesExecutedWrite: true },
    );
    expect(v.action).toBe('correct');
    expect(v.action === 'correct' && v.extraContext).toContain('سند قبض أحمد');
  });

  it('global completion without writes needs the higher no-write threshold and no evidence', () => {
    const scores = { assertsAction: 0, namesEntity: 0, globalCompletion: 0.85 };
    expect(evaluateJevClaimScores(scores, noEvidence).action).toBe('correct');
    expect(evaluateJevClaimScores({ ...scores, globalCompletion: 0.84 }, noEvidence).action).toBe('pass');
    expect(evaluateJevClaimScores(scores, { ...noEvidence, claimMatchesExecutedWrite: true }).action).toBe('pass');
  });
});

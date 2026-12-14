import { describe, it, expect } from 'vitest';
import { detectExplicitPostIntent, isPostingToolName, argsForcePostedStatus } from './postGate';

/**
 * Phase-24 no-posting-by-default: the detector is the single decision
 * point for "did the user explicitly ask to post". Conservative +
 * negation-aware — a false positive posts money, a false negative only
 * costs a follow-up question, so ambiguity always resolves to FALSE.
 */
describe('detectExplicitPostIntent', () => {
  it('detects explicit Arabic posting requests', () => {
    expect(detectExplicitPostIntent('رحّلها الآن')).toBe(true);
    expect(detectExplicitPostIntent('اعتمد الفواتير ورحّلها')).toBe(true);
    expect(detectExplicitPostIntent('أنشئ الفواتير ثم رحلها')).toBe(true);
    expect(detectExplicitPostIntent('سجّل السندات مرحّلة')).toBe(true);
    expect(detectExplicitPostIntent('نفّذ القيد واعتمدها')).toBe(true);
    expect(detectExplicitPostIntent('أدخل الفواتير وترحيلها فوراً')).toBe(true);
  });

  it('detects English posting requests', () => {
    expect(detectExplicitPostIntent('create the invoices and post them')).toBe(true);
    expect(detectExplicitPostIntent('POST the voucher')).toBe(true);
  });

  it('returns false for plain creation requests (no posting words)', () => {
    expect(detectExplicitPostIntent('أنشئ ٥ فواتير مبيعات')).toBe(false);
    expect(detectExplicitPostIntent('أدخل هذه السندات')).toBe(false);
    expect(detectExplicitPostIntent('سجّل مصروف الإيجار ٥٠٠٠')).toBe(false);
    expect(detectExplicitPostIntent('create invoices for these customers')).toBe(false);
    expect(detectExplicitPostIntent('')).toBe(false);
    expect(detectExplicitPostIntent(null)).toBe(false);
    expect(detectExplicitPostIntent(undefined)).toBe(false);
  });

  it('negations ALWAYS veto (fail-safe toward drafts)', () => {
    expect(detectExplicitPostIntent('أنشئ الفواتير بدون ترحيل')).toBe(false);
    expect(detectExplicitPostIntent('لا ترحّلها، اتركها مسودة')).toBe(false);
    expect(detectExplicitPostIntent('سجّلها كمسودة فقط')).toBe(false);
    expect(detectExplicitPostIntent('دون ترحيل من فضلك')).toBe(false);
    expect(detectExplicitPostIntent('create the vouchers as draft only')).toBe(false);
    expect(detectExplicitPostIntent('do not post anything')).toBe(false);
    // Even with an affirmative verb elsewhere, negation wins.
    expect(detectExplicitPostIntent('رحّل ما تم اعتماده سابقاً، أما الجديدة فبدون ترحيل')).toBe(false);
  });

  it('Phase-26 negation articles: دون الترحيل / من دون ترحيل veto', () => {
    expect(detectExplicitPostIntent('أنشئها دون الترحيل')).toBe(false);
    expect(detectExplicitPostIntent('أدخلها من دون ترحيل')).toBe(false);
    expect(detectExplicitPostIntent('بدون الترحيل من فضلك')).toBe(false);
    expect(detectExplicitPostIntent('لا ترحّلها أبداً')).toBe(false);
    // Affirmative still detected when no negation present.
    expect(detectExplicitPostIntent('أدخلها ورحّلها بعد ذلك')).toBe(true);
  });

  it('cash payment wording is NOT a posting request', () => {
    expect(detectExplicitPostIntent('العميل دفع نقداً، سجّل الفاتورة')).toBe(false);
    expect(detectExplicitPostIntent('فاتورة نقدية فورية')).toBe(false);
  });

  it('folds Arabic spelling variants (tashkeel / alef / tatweel)', () => {
    expect(detectExplicitPostIntent('رحِّلها الآن')).toBe(true);
    expect(detectExplicitPostIntent('رحـــّلها')).toBe(true);
  });
});

describe('isPostingToolName', () => {
  it('matches posting tools and composite create+post wizards by name', () => {
    expect(isPostingToolName('sales.post_invoice')).toBe(true);
    expect(isPostingToolName('purchases.post_return')).toBe(true);
    expect(isPostingToolName('accounting.post_journal_entry')).toBe(true);
    expect(isPostingToolName('inventory.post_stock_adjustment')).toBe(true);
    expect(isPostingToolName('hr.post_payroll_run')).toBe(true);
    expect(isPostingToolName('sales.create_and_post_invoice')).toBe(true);
    expect(isPostingToolName('purchases.create_and_post_invoice')).toBe(true);
    expect(isPostingToolName('hr.process_payroll_flow')).toBe(true);
    expect(isPostingToolName('hr.pay_end_of_service')).toBe(true);
  });

  it('does not match draft-creating tools', () => {
    expect(isPostingToolName('sales.create_invoice')).toBe(false);
    expect(isPostingToolName('accounting.create_receipt_voucher')).toBe(false);
    expect(isPostingToolName('inventory.create_product')).toBe(false);
    expect(isPostingToolName('ai.enqueue_batch')).toBe(false);
    expect(isPostingToolName(null)).toBe(false);
    expect(isPostingToolName(undefined)).toBe(false);
  });
});

describe('argsForcePostedStatus', () => {
  it('flags args that try to land directly in posted', () => {
    expect(argsForcePostedStatus({ status: 'posted' })).toBe(true);
    expect(argsForcePostedStatus({ status: ' Posted ' })).toBe(true);
    expect(argsForcePostedStatus({ status: 'draft' })).toBe(false);
    expect(argsForcePostedStatus({})).toBe(false);
    expect(argsForcePostedStatus(null)).toBe(false);
  });
});

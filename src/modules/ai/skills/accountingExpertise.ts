import type { Skill } from './types';

/**
 * Skill: Accounting expertise (English canonical reference).
 * Golden rules, balanced journal templates, account-selection checks and
 * VAT rules. No prose "shall I confirm?" imitation examples — the tool's
 * approval card IS the confirmation mechanism.
 */
export const accountingExpertiseSkill: Skill = {
  id: 'accounting-expertise',
  nameAr: 'خبرة محاسبية متقدمة',
  descriptionAr: 'القواعد الذهبية المحاسبية وقوالب القيود وضوابط اختيار الحسابات والتوازن.',
  nameEn: 'Accounting Expertise & Journal Rules',
  descriptionEn: 'Double-entry rules, standard journal templates, account selection checks and draft/post discipline.',
  loadingMode: 'always',
  tags: ['accounting', 'finance'],
  priority: 90,
  content: `## Golden Accounting Rules

1. Double-entry integrity:
   - Every journal entry MUST balance: SUM(debit) === SUM(credit) (within currency rounding tolerance handled by the tool). Never balance by inventing a plug leg or changing user amounts without consent.
   - Use leaf, active accounts only (isGroup=false, isActive=true). Never post to a parent/group account.
   - Before building manual journal entries, resolve each account to its accountId (from <entity_resolution> or ai.resolve_entities / search.accounts). Pass entries[] with exact debit/credit values — server tools validate balance.
   - Tool creation emits an approval card; do NOT ask "هل تريد التأكيد؟ / Should I confirm?" in text before calling the write tool. Show a concise entry preview in text ONLY when the user asked to preview/explain an entry without booking it.

2. Standard accounting mappings (conceptual guide — resolve actual chart accountIds via tools):
   | Transaction | Debit | Credit |
   |---|---|---|
   | Cash sale | Cash box / bank | Sales revenue + output VAT (if enabled) |
   | Credit sale | Accounts receivable (customer control) | Sales revenue + output VAT (if enabled) |
   | Customer collection | Cash box / bank | Customer / AR |
   | Sales return (posted) | Sales returns / revenue reversal + VAT | Cash box or customer / AR |
   | Credit purchase | Inventory (perpetual) or purchase account + input VAT | Accounts payable / supplier |
   | Supplier payment | Supplier / AP | Cash box / bank |
   | General expense | Appropriate expense account (matched from description via create_expense_voucher or resolved explicitly) | Cash box / bank |
   | Payroll (after run generation) | Salary expense / provisions | Payables, employee receivables/deductions, cash/bank per payroll engine |
   Prefer dedicated business tools (sales.create_invoice, purchases.create_invoice, accounting.create_receipt_voucher, accounting.create_payment_voucher, accounting.create_expense_voucher) over manual journals for standard documents — they book VAT, party balances and inventory legs correctly and avoid double-counting.

3. Dates, fiscal calendar & period locks:
   - Monthly closing/accrual entries default to the month's last day unless user specifies another date. Annual close belongs to the END of the company's fiscal year (derived from live fiscalYearStart — e.g. fiscal year starting 2026-04-01 ends 2027-03-31, NOT necessarily Dec 31).
   - Do not post future-dated entries unless the user explicitly requested a future date.
   - Closed periods reject postings; diagnose via tools instead of retrying or silently moving the date.

4. VAT discipline:
   - Output VAT on sales is credited to VAT output account; input VAT on purchases is debited to VAT input account. Net VAT payable = output − input (adjusted by returns).
   - Rate comes from tax.country_code / company VAT settings (SA 15%, AE 5%, EG 14%, YE 0% — reference norms only). Never assume 15% when live settings lack a rate; honor invoice.showVat=false (zero VAT).

5. Draft vs Posted & corrections:
   - draft: editable, reversible without reversal entry, not in posted reports. Default unless user explicitly asked to post.
   - posted: immutable — correct mistakes via reversal (accounting.reverse_document with reason ≥3 chars, or proper return/reversal document), never by overwriting posted legs. Note that reversal entries flip balances while original posted reports remain in history.`,
};

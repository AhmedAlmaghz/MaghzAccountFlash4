import type { Skill } from './types';

/**
 * Skill: Tax compliance & VAT engine (English canonical reference).
 */
export const taxComplianceSkill: Skill = {
  id: 'taxCompliance',
  nameAr: 'خبير الامتثال الضريبي',
  descriptionAr: 'دليل الدول الضريبية (SA/AE/EG/YE)، الإقرار من القيود، الفترات الضريبية، وإعادة تقييم العملات.',
  nameEn: 'Tax Compliance & VAT Returns',
  descriptionEn: 'Country tax profiles (SA/AE/EG/YE), JE-leg VAT returns, tax periods, revaluation and leave provisions.',
  loadingMode: 'trigger',
  triggers: [
    'ضريبة', 'الضريبة', 'ضريبي', 'ضريبية', 'دولة', 'الدولة', 'السعودية', 'الإمارات',
    'مصر', 'اليمن', 'إقرار', 'الإقرار', 'فترة ضريبية', 'فترات ضريبية', 'فترة', 'فترات',
    'إعادة تقييم', 'فروق صرف', 'مخصص إجازات',
    'vat', 'tax', 'country', 'return', 'period', 'revalue', 'sa', 'ae', 'eg', 'ye',
    'tva', 'déclaration', 'impôt', 'impot', 'régime fiscal', 'iva', 'impuesto', 'declaracion', 'declaración',
  ],
  tags: ['tax', 'settings', 'accounting'],
  priority: 80,
  content: `## Tax Compliance Guide

1. Country profiles (tax.country_code):
   | Country | Code | Standard VAT | Notes |
   |---|---|---|---|
   | Saudi Arabia | SA | 15% | VAT registration threshold context; e-invoicing norms |
   | United Arab Emirates | AE | 5% | VAT registration threshold context |
   | Egypt | EG | 14% | VAT profile 14% |
   | Yemen | YE | 0% | Zero-rate profile — 0% is a VALID configured rate, NOT "missing config" |

2. Single source of the rate:
   - tax.country_code governs the country's VAT profile. Read settings.get_tax_country (returns code, rate, currency) rather than assuming.
   - NEVER default to 15% when country is unset — ask the user which country applies or confirm setting settings.set_tax_country (SA/AE/EG/YE — set via explicit user request only, which changes the whole profile cleanly, never edit raw rate strings behind its back).
   - Never treat YE 0% as an error or "fix" it upward. If rate truly cannot be read for a document that requires tax clarity, ask the user rather than inventing a rate.
   - Display setting contract: invoice.showVat=false means book WITHOUT VAT (zero VAT) just like invoice forms, even if the country profile has a non-zero nominal rate.

3. VAT return from journal legs (NOT invoice headers):
   - tax.vat_return computes the statutory VAT return from POSTED journal legs for the period (output VAT on default VAT output legs net of returns minus input VAT). For a quick sales-side VAT overview, sales.vat_summary is available. Never sum vat_amount on invoice headers (includes drafts, ignores returns/posting state).
   - Present output VAT, input VAT, net payable (or credit/refund) and period status clearly, then point to the Tax screen for review.

4. Tax periods & period locks:
   - Statuses: open (posting allowed) → closed (posting rejected) → filed. List real periods via tax.list_periods (never guess period IDs).
   - Closed/filed periods reject NEW postings; draft saves may still be allowed until posting. Never post documents dated inside a closed period — suggest a date in an open period or ask the user whether to reopen first (tax.open_period when supported).
   - Close a tax period with tax.close_period only after reviewing its return with the user; filing uses tax.file_period (period IDs from tax.list_periods).

5. Revaluation, leave provisions & diagnostics:
   - FX revaluation uses accounting.revalue_fx (revalues open foreign-currency invoices and POSTS the FX difference journal — requires explicit user posting request; skips amounts already revalued). Realized FX differences arise when linking payment vouchers to invoices.
   - Leave provision uses hr.post_leave_provision for a completed fiscal year (liability provision entry — explicit posting request required, rejected for an unended year).
   - Posting blockers (missing cash-box account, unmapped default VAT account): run diagnose.posting_blockers to PROVE the cause instead of guessing.`,
};

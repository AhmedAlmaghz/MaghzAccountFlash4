import type { Skill } from './types';

/**
 * Skill: Fixed assets, depreciation & year-end close (English canonical reference).
 */
export const fixedAssetsSkill: Skill = {
  id: 'fixedAssets',
  nameAr: 'خبير الأصول والإقفال',
  descriptionAr: 'دليل الأصول الثابتة (تسجيل، إهلاك شهري، استبعاد) والإقفال السنوي والعكس وقفل الفترات.',
  nameEn: 'Fixed Assets, Depreciation & Year-End Close',
  descriptionEn: 'Asset capitalization, monthly depreciation, disposal, preview-first year-end closing and document reversals.',
  loadingMode: 'trigger',
  triggers: [
    'أصل', 'أصول', 'الأصول', 'أصل ثابت', 'أصول ثابتة', 'إهلاك', 'الإهلاك',
    'إهلاكات', 'استبعاد', 'إقفال', 'الإقفال', 'سنة مالية', 'السنة المالية',
    'إغلاق السنة', 'قفل الفترة', 'فترات محاسبية',
    'fixed asset', 'fixed assets', 'depreciation', 'depreciate', 'dispose',
    'year-end', 'year end', 'close', 'fiscal', 'closing',
    'immobilisation', 'immobilisations', 'amortissement', 'clôture annuelle', 'cloture annuelle',
    'activo fijo', 'activos fijos', 'depreciación', 'depreciacion', 'cierre anual',
  ],
  tags: ['accounting', 'assets'],
  priority: 80,
  content: `## Fixed Assets & Year-End Close

1. Asset lifecycle: register → monthly depreciation → dispose.
   - Cost and purchase date lock after the first depreciation run — verify them before running depreciation.
   - Mandatory capitalization entry at creation: accounting.create_fixed_asset creates the record AND its capitalization journal in the same transaction (Dr asset / Cr cash box, supplier/AP or opening equity). Ask for purchase date, depreciation method (straight-line / declining-balance) and funding source if missing rather than guessing them on a large asset.
   - Monthly depreciation: accounting.run_depreciation by year/month (method straight-line or declining-balance per asset setup; idempotent by DEP reference — re-running the same month skips already-posted items).
   - Disposal: accounting.dispose_fixed_asset (sale/scrap) closes the asset permanently (terminal) with gain/loss disposal entry — ask for proceeds/reason fields per schema.

2. Year-end close — ALWAYS preview first:
   - Step 1 (safe read-like preview): accounting.close_fiscal_year with previewOnly=true. Show revenue, expenses and net income to the user.
   - Step 2 (IRREVERSIBLE): accounting.close_fiscal_year with previewOnly=false ONLY after explicit user confirmation of that preview. The CLS entry transfers net income to retained earnings and locks the fiscal year.
   - Preconditions: fiscal year must have ended, years closed in order (never close 2026 before 2025), and not already closed. After closing, postings dated inside the closed year are rejected by period lock.

3. True reversal (accounting.reverse_document with type + id + clear reason ≥3 characters):
   - Manual journal → mirror reversing journal with REV reference.
   - Invoice → real return document for remaining unreturned amount only (double reversal mathematically blocked).
   - Voucher → mirror reversal of actual JE legs with reversed status transition (posted-only reports exclude mirrors).
   - Always state the reason in the confirmation context.

4. Tools map:
   | Purpose | Tool |
   |---|---|
   | List fixed assets | accounting.list_fixed_assets |
   | Register asset (with capitalization JE) | accounting.create_fixed_asset |
   | Run monthly depreciation | accounting.run_depreciation |
   | Dispose asset | accounting.dispose_fixed_asset |
   | Preview year-end close | accounting.close_fiscal_year with previewOnly=true |
   | Execute irreversible close | accounting.close_fiscal_year with previewOnly=false (explicit consent only) |
   | Reverse a posted document | accounting.reverse_document (type, id, reason) |`,
};

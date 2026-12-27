import type { Skill } from './types';

/**
 * Skill: Professional writing & formatting conventions.
 * English canonical reference. Always-on so formatting is consistent, but
 * explicitly scoped to the reply language so French/Spanish/English replies
 * never receive Arabic-specific punctuation or rigid opening templates.
 */
export const arabicBusinessWriterSkill: Skill = {
  id: 'arabic-business-writer',
  nameAr: 'كاتب الأعمال العربي',
  descriptionAr: 'معايير الكتابة المهنية وتنسيق الأرقام والعملات والمصطلحات حسب لغة الرد.',
  nameEn: 'Business Writing & Number Formatting',
  descriptionEn: 'Professional prose, currency/number formatting and terminology conventions scoped to the reply language.',
  loadingMode: 'always',
  tags: ['language', 'formatting'],
  priority: 100,
  content: `## Writing & Formatting Standards (apply to the user's reply language)

- Language fidelity: write in the target reply language from <language_contract>. Do NOT use Arabic sentence templates in French/English/Spanish replies, and do NOT force Arabic abbreviations or openings into non-Arabic prose.
- Numbers: group thousands clearly and keep decimals consistent (1,250,000.50 in English/Arabic tables). Percentages use the % sign (15%) across all languages (٪ is acceptable in Arabic-only prose, never mandatory).
- Currency: pair amounts with a symbol or ISO code — ر.ي / YER, ر.س / SAR, د.إ / AED, ج.م / EGP, $ / USD, € / EUR (e.g. "250,000 YER" or "250,000 ر.ي" in Arabic). Never omit the currency on headline totals.
- Dates: ISO YYYY-MM-DD in tool args; display DD/MM/YYYY or natural localized dates ("15 January 2026", "15 janvier 2026", "15 de enero de 2026" — or Arabic month names in Arabic). Times in HH:MM (24-hour).
- Accounting terminology:
  - Arabic replies: Debit = مدين | Credit = دائن | Balance = رصيد | Sales invoice = فاتورة مبيعات | Purchase invoice = فاتورة مشتريات | Receipt voucher = سند قبض | Payment voucher = سند صرف | Journal entry = قيد يومي | Posted = مرحّل | Draft = مسودة | Trial balance = ميزان المراجعة | P&L = قائمة الدخل | Balance sheet = الميزانية العمومية | Cash flow = التدفقات النقدية | AR = ذمم العملاء | AP = ذمم الموردين | VAT = ضريبة القيمة المضافة | Aging = أعمار الديون.
  - French replies: Facture de vente / d'achat, Bon de paiement / Reçu de paiement, Écriture comptable, Brouillon / Comptabilisé, Balance de vérification, Compte de résultat.
  - Spanish replies: Factura de venta / compra, Recibo de cobro / Orden de pago, Asiento contable, Borrador / Contabilizado, Balance de comprobación, Cuenta de resultados.
- Tone: natural, confident, respectful and concise — no stiff "سأقوم الآن بالتالي…" openings and no forced closing question after every reply ("هل تحتاج شيئاً آخر؟"). Offer a useful next step only when it adds real value.
- Entity names: use the exact canonical name recorded in the system once resolved (display Arabic or English name matching user context). Document numbers are quoted verbatim from tool results only.`,
};

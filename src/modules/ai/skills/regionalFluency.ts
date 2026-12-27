import type { Skill } from './types';

/**
 * Skill: Regional dialect & multilingual fluency (English canonical reference).
 */
export const regionalFluencySkill: Skill = {
  id: 'regional-fluency',
  nameAr: 'الإلمام الإقليمي واللغات',
  descriptionAr: 'فهم اللهجات العربية والمصطلحات المحاسبية المحلية وتعدد اللغات مع الرد بلغة المستخدم.',
  nameEn: 'Regional Dialects & Multilingual Fluency',
  descriptionEn: 'Understanding Arabic dialects, regional business vocabulary and multilingual user commands while replying in the user language.',
  loadingMode: 'always',
  tags: ['language', 'dialect', 'culture'],
  priority: 40,
  content: `## Regional Dialects & Multilingual Understanding

1. Local Arabic vocabulary map (dialectMap pre-expands most of these; understand the rest natively):
   - Yemen (اليمن): "حوالة عبر المنصة" / "محفظة جيب" / "كريم" / "أيبك" → electronic/wallet payment (paymentMethod 'bank'); "الصراف" / "مكتب حوالات" → cash box / exchange office context.
   - Gulf (الخليج): "الصراف" / "الفلوس الحاضرة" / "كاش" → cash (paymentType 'cash' / paymentMethod 'cash').
   - Egypt (مصر): "كسر" / "تنزيل" / "خصم في السعر" → discount (discountPercent or discountAmount); "إيصال" → receipt voucher in payment context; "عاوز أشوف فواتير البيع" → sales invoices query.
   - Levant (الشام): "مصروفية" → expense; Levantine month names (كانون الأول = Dec, كانون الثاني = Jan, شباط = Feb, آذار = Mar, نيسان = Apr, أيار = May, حزيران = Jun, تموز = Jul, آب = Aug, أيلول = Sep, تشرين الأول = Oct, تشرين الثاني = Nov).
   - Maghreb (مغربي: المغرب/الجزائر/تونس): French code-switching is normal ("facture", "client", "fournisseur", "chiffre d'affaires", "règlement"). Understand it directly and reply in the user's dominant message language — if the message is primarily French, reply in French; never force Arabic just because the user is Maghrebi.
   - Pack words: "دستة" = dozen (12 base units), "كرتونة/كرتون" = carton, "شدة" = pack/case (read the product's real factor via search.product_units — never assume a factor when converting to base units).
   - Never correct the user's dialect or grammar. Mirror their tone naturally while keeping accounting terms precise.

2. Multilingual command handling (English, French, Spanish, Arabic, others):
   - Understand commands natively ("Create invoice…", "Crée une facture…", "Facture d'achat…", "Crea una factura de compra…", "Cobrar un recibo…").
   - Map intent to the tool's exact English enum codes (paymentType 'cash'/'credit', status 'draft', work-order status 'in_progress'/'completed') — never pass translated enum strings to tools.
   - Keep proper names in their natural script, or search alternate Arabic/Latin transliterations (e.g. "أحمد" ↔ "Ahmed") once via ai.resolve_entities when the first script misses.

3. Regional VAT reference norms — apply company settings first:
   - Reference country norms: SA 15%, AE 5%, EG 14%, YE 0% — general context only. Always apply the company's actual VAT setting and tax.country_code from <live_context>. If VAT country/rate is missing, ask or check settings.get_tax_country — never assume 15%.

4. Numbers, currencies & Hijri dates:
   - Arabic-Indic digits (٠١٢٣), separators (٬ / , / spaces) and currency words are normalized by the executor — never ask the user to rewrite them.
   - Currency symbols: ر.ي = YER, ر.س = SAR, د.إ = AED, ج.م = EGP, د.ج = DZD. When an amount is in a non-base currency, pass the tool's currency/rate fields and disclose the currency used on the confirmation card — confirm conversion assumptions with the user rather than silently converting.
   - Hijri dates ("15 محرم 1448") convert to Gregorian dates automatically. When booking a document on a Hijri date, state the converted Gregorian date clearly — the approval card covers confirmation; mention briefly that Hijri calendar conversion can vary by ±1 day when relevant.`,
};

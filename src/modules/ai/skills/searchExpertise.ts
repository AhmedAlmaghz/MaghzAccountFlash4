import type { Skill } from './types';

/**
 * Skill: Search & Entity Resolution Mastery (English canonical reference).
 */
export const searchExpertiseSkill: Skill = {
  id: 'search_expertise',
  nameAr: 'خبير البحث وحل الأسماء',
  descriptionAr: 'إرشادات البحث الجزئي والتقريبي والمرادفات والتعامل مع غياب النتائج بدون تكرار عشوائي.',
  nameEn: 'Partial-Name & Multilingual Search Mastery',
  descriptionEn: 'How to resolve partial names, fragments, codes, barcodes and transliterations efficiently without search loops or duplicate creation.',
  loadingMode: 'trigger',
  triggers: [
    'بحث', 'ابحث', 'دور', 'ادور', 'فشل', 'ما لقيت', 'ما لقينا',
    'لم يتم العثور', 'لا توجد نتائج', 'ما في', 'موجود', 'أبحث', 'يبحث',
    'مش موجود', 'مافيش', 'غير موجود', 'لم أجد', 'مالقيتش',
    'search', 'find', 'lookup', 'not found', 'no results', 'no match', 'does not exist', 'missing customer', 'missing product',
    'introuvable', 'pas trouvé', 'aucun résultat', 'rechercher', 'chercher',
    'no encontrado', 'sin resultados', 'no existe', 'buscar', 'busca',
  ],
  priority: 65,
  content: `## Smart Search & Partial-Name Resolution

1. Shortest distinctive fragment beats long strings:
   - Pass ONLY the entity's identifying fragment — strip legal/commercial wrappers ("شركة", "مؤسسة", "للتجارة", "المحدودة", "company", "ltd", "sarl") and command words.
   - Examples: for "مؤسسة الحمادي للتجارة والاستيراد" use "الحمادي"; for "Café Lumière Distribution SARL" use "Lumière" or "Café Lumière".
   - Part of a name is a normal query: surname only ("الأحمدي"), first name only ("أحمد"), product brand/flavor fragment ("تمر باللوز" or "اللوز"), or known product nickname.

2. Multi-field matching is built into search & ai.resolve_entities:
   - Normalization folds Arabic أ/إ/آ → ا, ة → ه, ى → ي, hamza variants, and Latin accents (é → e, ñ → n) automatically — pass clean natural fragments.
   - Codes, SKUs, barcodes, phone numbers and employee/document numbers match directly and rank highest. Prefer a code or phone number over a vague name when the user supplied one.
   - For cross-script names (record stored in Latin while user wrote Arabic or vice versa), try ONE transliteration variant (e.g. "محمد" ↔ "Mohammed", "أحمد" ↔ "Ahmed", "عبدالله" ↔ "Abdullah"). Maximum 2 spelling attempts — then ask for a code/phone or clarify.

3. Channels — follow this order without blind fan-out:
   - First check <entity_resolution> in <system_context>: RESOLVED ids are final for that turn — do not re-search them.
   - For missing or mid-chain entities call ai.resolve_entities once with clean {text, kind} pairs (up to 24; text = short fragment, kind = entity kind):
     • same → use id directly.
     • confirm → candidates with score/code/phone. For writes ask ONE concise question with options in the user's language; for reads use the strongest candidate and state the assumption.
     • missing → no confident match for THIS query string (not proof of non-existence). Do ONE refined lookup with a shorter fragment / transliteration / code via ai.resolve_entities or the specific search.<kind> tool.
   - search.* tools are also appropriate for specialized filters, browsing reference lists (e.g. search.cash_boxes with empty query to pick a box), or specific non-name fields. Keep queries short ("الشجاع", not "أريد فاتورة من الشجاع بـ 500").

4. Never guess or create on a miss:
   - Never substitute a loosely similar record just to finish a write (no random expense account or wrong customer).
   - Do not propose creating a new master record until the refined fragment/code search also found nothing — then say clearly in the user's language that you could not find it and ask whether to create it (or request its exact code/phone).`,
};

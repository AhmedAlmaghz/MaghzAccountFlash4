/**
 * languagePolicy — deterministic turn language resolution for «مغزى».
 *
 * Contract (product directive):
 * - Prompts, skills and internal context blocks are written in ENGLISH as the
 *   canonical reference — that never forces the user-facing answer to English.
 * - The assistant replies in the language of the user's LATEST substantive
 *   message (Arabic, English, French, Spanish, and common European/Turkish
 *   languages are auto-detected). Short acknowledgements ("نعم"، "yes",
 *   "oui", "sí", "continue") inherit the conversation's active reply language.
 * - An explicit instruction in the current message ("reply in French",
 *   "أجب بالإنجليزية", "réponds en arabe") overrides auto-detection.
 * - The UI language (`ar` | `en`) is used for on-screen button/menu labels and
 *   as the fallback when no user text language can be determined — so replies
 *   and UI chrome never mix confusingly.
 */
import type { LlmMessage } from '../types';
import { llmTextOf } from './llmParts';
import { foldSearchText } from './entityMatching';

export const RESPONSE_LANGUAGE_CODES = ['ar', 'en', 'fr', 'es', 'de', 'it', 'pt', 'tr'] as const;
export type ResponseLanguageCode = (typeof RESPONSE_LANGUAGE_CODES)[number];

export const LANGUAGE_NAMES: Record<ResponseLanguageCode, string> = {
  ar: 'Arabic',
  en: 'English',
  fr: 'French',
  es: 'Spanish',
  de: 'German',
  it: 'Italian',
  pt: 'Portuguese',
  tr: 'Turkish',
};

export const ARABIC_LANGUAGE_NAMES: Record<ResponseLanguageCode, string> = {
  ar: 'العربية',
  en: 'الإنجليزية',
  fr: 'الفرنسية',
  es: 'الإسبانية',
  de: 'الألمانية',
  it: 'الإيطالية',
  pt: 'البرتغالية',
  tr: 'التركية',
};

function isLanguageCode(v: string): v is ResponseLanguageCode {
  return (RESPONSE_LANGUAGE_CODES as readonly string[]).includes(v);
}

/** Remove model-only context, quoted names, URLs, UUIDs and codes before language detection. */
function textForDetection(text: string): string {
  return text
    .replace(/<system_context>[\s\S]*?<\/system_context>/g, ' ')
    .replace(/<entity_resolution>[\s\S]*?<\/entity_resolution>/g, ' ')
    .replace(/<report_plan>[\s\S]*?<\/report_plan>/g, ' ')
    .replace(/<extracted_slots>[\s\S]*?<\/extracted_slots>/g, ' ')
    .replace(/<<<BEGIN_(?:ATTACHMENT|UNTRUSTED_DATA)[\s\S]*?END_(?:ATTACHMENT|UNTRUSTED_DATA)>>>/g, ' ')
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/https?:\/\/\S+/g, ' ')
    .replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi, ' ')
    .replace(/"[^"]*"|«[^»]*»/g, ' ');
}

const WORD_RE = /[\p{L}]+(?:['’][\p{L}]+)?/gu;

const FR_WORDS = new Set([
  'bonjour', 'merci', 'oui', 'non', 'pour', 'avec', 'dans', 'pas', 'plus', 'vous', 'nous',
  'une', 'les', 'des', 'du', 'au', 'aux', 'sur', 'par', 'est', 'sont', 'facture', 'factures',
  'fournisseur', 'fournisseurs', 'client', 'clients', 'produit', 'montant', 'quantite',
  'prix', 'creer', 'enregistrer', 'ajouter', 'modifier', 'supprimer', 'payer', 'regler',
  'encaisser', 'combien', 'quel', 'quelle', 'montre', 'afficher', 'liste', 'rapport',
  'solde', 'banque', 'tresorerie', 'remise', 'jour', 'mois', 'annee', 'mois', 'hier',
  'demain', 'tout', 'tous', 'toutes', 'cree', 'recu', 'devis', 'avoir', 'stock',
]);

const ES_WORDS = new Set([
  'hola', 'gracias', 'sí', 'si', 'por', 'para', 'con', 'sin', 'una', 'unos', 'unas',
  'los', 'las', 'del', 'que', 'en', 'el', 'y', 'es', 'son', 'factura', 'facturas',
  'proveedor', 'proveedores', 'cliente', 'clientes', 'producto', 'productos', 'monto',
  'cantidad', 'precio', 'crear', 'registrar', 'anadir', 'añadir', 'agregar', 'modificar',
  'eliminar', 'pagar', 'cobrar', 'cuanto', 'cuánto', 'cual', 'cuál', 'muestra', 'mostrar',
  'informe', 'reporte', 'saldo', 'cuenta', 'efectivo', 'hoy', 'ayer', 'manana', 'mañana',
  'todo', 'todos', 'todas', 'recibo', 'asiento', 'stock', 'artículo', 'articulo',
]);

const EN_WORDS = new Set([
  'the', 'and', 'for', 'from', 'with', 'please', 'create', 'make', 'add', 'register',
  'invoice', 'invoices', 'customer', 'customers', 'supplier', 'suppliers', 'product',
  'quantity', 'price', 'amount', 'show', 'list', 'what', 'how', 'balance', 'report',
  'post', 'draft', 'cash', 'to', 'of', 'in', 'on', 'is', 'are', 'do', 'we', 'our',
  'my', 'me', 'can', 'you', 'send', 'record', 'payment', 'receipt', 'voucher', 'entry',
  'journal', 'account', 'stock', 'order', 'bill', 'paid', 'thanks', 'yes', 'continue',
]);

const DE_WORDS = new Set(['bitte', 'rechnung', 'kunde', 'lieferant', 'artikel', 'betrag', 'menge', 'erstelle', 'zeige', 'danke', 'nicht', 'und', 'der', 'die', 'das', 'mit', 'von']);
const IT_WORDS = new Set(['fattura', 'cliente', 'fornitore', 'prodotto', 'importo', 'quantità', 'crea', 'mostra', 'grazie', 'per', 'con', 'della', 'il', 'lo', 'buongiorno']);
const PT_WORDS = new Set(['fatura', 'cliente', 'fornecedor', 'produto', 'valor', 'quantidade', 'criar', 'mostrar', 'obrigado', 'para', 'com', 'uma', 'não', 'por', 'bom']);
const TR_WORDS = new Set(['fatura', 'müşteri', 'musteri', 'tedarikçi', 'tedarikci', 'ürün', 'tutar', 'miktar', 'oluştur', 'göster', 'teşekkür', 'için', 'bir', 'lütfen']);

function scoreWordSet(tokens: string[], set: Set<string>): number {
  let s = 0;
  for (const t of tokens) if (set.has(t)) s += 1;
  return s;
}

/**
 * Best-effort language detection for a single user text. Returns null when
 * text is too short, purely numeric, or script-ambiguous.
 */
export function detectTextLanguage(rawText: string): ResponseLanguageCode | null {
  const cleaned = textForDetection(rawText ?? '').trim();
  if (!cleaned) return null;
  const letters = cleaned.match(/\p{L}/gu) ?? [];
  if (letters.length === 0) return null;

  const arabicLetters = (cleaned.match(/\p{Script=Arabic}/gu) ?? []).length;
  if (arabicLetters >= 4 && arabicLetters / Math.max(1, letters.length) >= 0.35) return 'ar';
  if (arabicLetters > 0 && arabicLetters >= letters.length * 0.25) return 'ar';

  const lower = cleaned.toLowerCase();
  const foldedTokens = foldSearchText(lower).split(/\s+/).filter(Boolean);
  const rawTokens = lower.match(WORD_RE) ?? [];
  const tokens = [...foldedTokens, ...rawTokens].map((t) => t.toLowerCase());
  const tokenSet = new Set(tokens);

  let fr = scoreWordSet([...tokenSet], FR_WORDS);
  let es = scoreWordSet([...tokenSet], ES_WORDS);
  const en = scoreWordSet([...tokenSet], EN_WORDS);
  let de = scoreWordSet([...tokenSet], DE_WORDS);
  const it = scoreWordSet([...tokenSet], IT_WORDS);
  const pt = scoreWordSet([...tokenSet], PT_WORDS);
  let tr = scoreWordSet([...tokenSet], TR_WORDS);

  // Characteristic orthography signals (bounded so they assist, never dominate).
  if (/[çœæ]/.test(lower)) fr += 2;
  if (/[éèêë]/i.test(cleaned)) fr += 1;
  if (/[àù]/.test(lower) && !/[áíóú]/.test(lower)) fr += 1;
  if (/[¿¡ñ]/.test(lower)) es += 2;
  if (/[üäö]/.test(lower)) de += 1;
  if (/[ğış]/.test(lower)) tr += 2;

  const scores: Array<[ResponseLanguageCode, number]> = [
    ['fr', fr], ['es', es], ['en', en], ['de', de], ['it', it], ['pt', pt], ['tr', tr],
  ];
  scores.sort((a, b) => b[1] - a[1]);

  const [bestCode, bestScore] = scores[0];
  const [, secondScore] = scores[1];
  // Short texts need clear separation; longer texts tolerate close scores.
  if (bestScore <= 0) return null;
  if (bestScore < 2 && bestScore - secondScore < 1) return null;
  if (bestScore - secondScore === 0 && tokens.length < 4) return null;
  return bestCode;
}

const LANG_ALIAS: Record<string, ResponseLanguageCode> = {
  arabic: 'ar', arabe: 'ar', ar: 'ar',
  english: 'en', anglais: 'en', ingles: 'en', inglesa: 'en', en: 'en',
  french: 'fr', francais: 'fr', frances: 'fr', fr: 'fr',
  spanish: 'es', espanol: 'es', espagnol: 'es', espanola: 'es', es: 'es',
  german: 'de', allemand: 'de', aleman: 'de', de: 'de',
  italian: 'it', italien: 'it', italiano: 'it', it: 'it',
  portuguese: 'pt', portugais: 'pt', portugues: 'pt', pt: 'pt',
  turkish: 'tr', turc: 'tr', turco: 'tr', tr: 'tr',
};

/** Detect explicit "reply in X / أجب بالـ..." instructions inside the user's message. */
export function detectExplicitLanguageRequest(text: string): ResponseLanguageCode | null {
  const f = foldSearchText(text);
  // English: reply/answer/respond/speak/write in <lang>
  const enM = f.match(/\b(?:reply|respond|answer|write|speak)\s+(?:to\s+me\s+)?in\s+([a-z]+)\b/);
  if (enM) {
    const code = LANG_ALIAS[enM[1]];
    if (code) return code;
  }
  // French: reponds en / repondez en <lang>
  const frM = f.match(/\b(?:reponds|repondez)\s+en\s+([a-z]+)\b/);
  if (frM) {
    const code = LANG_ALIAS[frM[1]];
    if (code) return code;
  }
  // Spanish: responde en / responder en <lang>
  const esM = f.match(/\b(?:responde|respondan)\s+en\s+([a-z]+)\b/);
  if (esM) {
    const code = LANG_ALIAS[esM[1]];
    if (code) return code;
  }
  // Arabic: أجب/رد/اكتب باللغة الفرنسية أو بالعربية / بالفرنسية...
  const arM =
    text.match(/(?:أجب|اجب|رد|اكتب|تحدث|تكلم)\s+باللغة\s+(العربية|الانجليزية|الإنجليزية|الفرنسية|الاسبانية|الإسبانية|الألمانية|الالمانية|الإيطالية|التركية|البرتغالية)/) ||
    text.match(/(?:أجب|اجب|رد|اكتب|تحدث|تكلم)[^\n.،]{0,20}?بال(عربية|انجليزية|إنجليزية|فرنسية|اسبانية|إسبانية|ألمانية|المانية|إيطالية|تركية|برتغالية)/) ||
    text.match(/^بال(عربية|انجليزية|إنجليزية|فرنسية|اسبانية|إسبانية)\s*$/);
  if (arM) {
    const w = arM[1] ?? arM[2];
    const map: Record<string, ResponseLanguageCode> = {
      العربية: 'ar', عربية: 'ar', الانجليزية: 'en', الإنجليزية: 'en', انجليزية: 'en', إنجليزية: 'en',
      الفرنسية: 'fr', فرنسية: 'fr', الاسبانية: 'es', الإسبانية: 'es', اسبانية: 'es', إسبانية: 'es',
      الألمانية: 'de', الالمانية: 'de', ألمانية: 'de', المانية: 'de',
      إيطالية: 'it', التركية: 'tr', تركية: 'tr', البرتغالية: 'pt', برتغالية: 'pt',
    };
    if (map[w]) return map[w];
  }
  // Short standalone language switch command ("بالفرنسية", "en français", "in Arabic")
  const shortM = f.match(/^(?:باللغة\s*)?(بالعربية|بالفرنسية|بالانجليزية|بالاسبانية|in\s+[a-z]+|en\s+(?:francais|anglais|arabe|espagnol))$/);
  if (shortM) {
    const tok = shortM[1];
    if (tok.includes('عرب')) return 'ar';
    if (tok.includes('فرنس')) return 'fr';
    if (tok.includes('انجليز') || tok.includes('engl')) return 'en';
    if (tok.includes('اسبان') || tok.includes('espagn')) return 'es';
  }
  return null;
}

function historyUserTextsNewestFirst(history: readonly LlmMessage[]): string[] {
  const out: string[] = [];
  for (let i = history.length - 1; i >= 0; i--) {
    const m = history[i];
    if (!m || m.role !== 'user') continue;
    try {
      const t = llmTextOf(m.content).trim();
      if (t) out.push(t);
    } catch { /* skip malformed */ }
  }
  return out;
}

/**
 * Resolve the target reply language for the current turn.
 * Priority: explicit request in current message → detected language of current
 * message → language of most recent substantive user turn (for short follow-ups)
 * → UI language (`ar` | `en`).
 */
export function resolveResponseLanguage(
  text: string,
  history: readonly LlmMessage[] = [],
  uiLanguage: string = 'ar',
): ResponseLanguageCode {
  const explicit = detectExplicitLanguageRequest(text);
  if (explicit) return explicit;

  const own = detectTextLanguage(text);
  if (own) return own;

  for (const prev of historyUserTextsNewestFirst(history)) {
    if (prev === text.trim()) continue;
    const prevLang = detectTextLanguage(prev);
    if (prevLang) return prevLang;
  }
  return uiLanguage === 'en' ? 'en' : 'ar';
}

export function normalizeResponseLanguage(v: unknown): ResponseLanguageCode {
  return typeof v === 'string' && isLanguageCode(v) ? v : 'ar';
}

/**
 * Compact canonical language contract injected into the dynamic prompt tail
 * and per-turn context. Written in English; targets the user's reply language.
 */
export function renderLanguageContract(
  responseLang: ResponseLanguageCode,
  uiLanguage: string,
): string {
  const name = LANGUAGE_NAMES[responseLang] ?? 'English';
  const uiName = uiLanguage === 'en' ? 'English' : 'Arabic';
  return [
    `<language_contract>`,
    `Target reply language: ${name} (${responseLang}). UI interface language: ${uiName} (${uiLanguage}).`,
    `- Write ALL user-facing prose, headings, bullet labels and clarification questions in ${name}. Never default to English or Arabic just because internal instructions or tool results are in English/Arabic.`,
    `- Keep only proper names (customers/suppliers/products/people), codes, document numbers, and exact tool/field identifiers in their original form.`,
    `- When naming an on-screen button, menu or tab, use its ${uiName} UI label (matching the interface language).`,
    `- Do not mix languages sentence by sentence or switch scripts mid-reply. Exception: content the user explicitly asked to draft in a specific language (e.g., "write an English note") follows that requested language inside the draft only.`,
    `</language_contract>`,
  ].join('\n');
}

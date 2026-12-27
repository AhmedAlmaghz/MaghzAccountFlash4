/**
 * entityRequestExtractor — kind-specific entity spans for pre-LLM resolution.
 *
 * Root cause fixed: requestPlanner used to send the SAME cleaned blob
 * (e.g. "أحمد كرتون") as the lookup text for customer, product AND cash_box.
 * Party queries got diluted by item words (and vice versa), producing false
 * "missing" verdicts — and rule 52 then forbade re-searching them.
 *
 * This extractor separates explicit spans ("للعميل X" vs "10 كرتون") across
 * Arabic, English, French and Spanish, and NEVER searches a definition zone
 * ("اسمه X" / "named X") that defines a NEW master record.
 */
import { normalizeArabic } from '@/core/utils/normalizeArabic';
import { cleanEntityQueryText, foldSearchText, searchTokens } from './entityMatching';
import type { EntityRequest, EntityKind } from './entityService';
import type { PlannedIntent, PlannedJournalLeg } from './requestPlanner';

/** Delimiters that always end an entity span. */
const HARD_DELIM_RE = /[،,؛;.\n?!؟]/;

/** Stop phrases (matched with space/punctuation boundaries, never mid-word). */
const TAIL_STOP_SOURCE = [
  // Arabic — written with common letter variants, matched with flexible fold below
  'بسعر', 'سعر', 'مبلغ', 'بمبلغ', 'بقيمة', 'قيمة', 'بـ', 'لـ',
  'في', 'الى', 'إلى', 'الي', 'على', 'عن', 'مع', 'بتاريخ', 'تاريخ',
  'نقدي', 'نقدا', 'نقداً', 'كاش', 'آجل', 'مؤجل', 'بدون', 'بخصم', 'خصم',
  'بواسطة', 'حوالة', 'تحويل', 'شيك', 'طريقة', 'وحدة', 'وحدات',
  'غداً', 'غدا', 'اليوم', 'أمس', 'امس', 'tomorrow', 'demain', 'mañana',
  // English
  'at', 'price', 'priced', 'for', 'from', 'to', 'with', 'without', 'in', 'on',
  'by', 'via', 'cash', 'credit', 'paid', 'discount', 'date', 'dated', 'quantity', 'qty',
  // French
  'prix', 'pour', 'avec', 'sans', 'dans', 'date', 'payé', 'espèces',
  'crédit', 'remise', 'quantité', 'de', 'du', 'des',
  // Spanish
  'precio', 'para', 'por', 'con', 'sin', 'fecha', 'pagado', 'efectivo', 'crédito',
  'descuento', 'cantidad', 'del',
  // Standalone French connector
  'à', 'en',
];

function stopToFlexibleRegexWord(s: string): string {
  return s
    .replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
    .replace(/[اأإآ]/g, '[اأإآ]')
    .replace(/[ةه]/g, '[ةه]')
    .replace(/[ىي]/g, '[ىي]')
    .replace(/[éèê]/g, '[éèê]')
    .replace(/[ùû]/g, '[ùû]');
}

const STOP_TAIL_RE = new RegExp(
  `(?:^|\\s)(?:${TAIL_STOP_SOURCE.map(stopToFlexibleRegexWord).join('|')})(?=$|\\s|[،,.])`,
  'i',
);

/** Number that starts a quantity/amount (not part of a hyphenated code like INV-001). */
const NUMBER_TOKEN_RE = /(?:^|\s|(?<=و)|(?<=ف))(\d+(?:[.,]\d+)?)(?=$|\s|[،,.])/g;

function cutSpanAtStop(span: string): string {
  const s = span.trim();
  if (!s) return '';
  // Question marks terminate an entity span ("ما رصيد العميل أحمد؟" → "أحمد").
  const hard = s.search(HARD_DELIM_RE);
  let end = hard === -1 ? s.length : hard;
  const tail = s.slice(0, end);
  // Stop at standalone number token (quantity/amount), not code digits.
  const numMatch = /(^|\s)(\d+(?:[.,]\d+)?)(?=\s|$|[،,.])/.exec(tail);
  if (numMatch) end = numMatch.index + numMatch[1].length;
  const sub = s.slice(0, end);
  const stop = STOP_TAIL_RE.exec(sub);
  if (stop) {
    // STOP_TAIL_RE includes a leading (^|\s) group — keep content before it.
    end = stop.index;
  }
  return cleanSpan(s.slice(0, end));
}

const NON_ITEM_PHRASE_RE = /^(?:each|per|and|et|y|a|à|at|of|de|du|des|en|to|in|with|unit|units|piece|pieces|unidad|unidades|unite|unités|unités|unité|en\s+especes|especes|efectivo|cash|credit|crédit)$/i;
const CURRENCY_ONLY_RE = /^(?:ريال|ر\.ي|يمني|سعودي|درهم|دولار|جنيه|يورو|eur|yer|sar|usd|aed|egp|gbp|euro|dollars?)$/i;

function isCurrencyOrStopOnly(s: string): boolean {
  const toks = searchTokens(s);
  if (!toks.length) return true;
  return toks.every((t) => NON_ITEM_PHRASE_RE.test(t) || CURRENCY_ONLY_RE.test(t));
}

function cleanSpan(raw: string): string {
  return raw
    .replace(/^[\s:–—\-]+|[\s:–—\-]+$/g, '')
    .replace(/^[\s?؟!]+|[\s?؟!]+$/g, '')
    .replace(/^(?:العميل|مورد|منتج|صنف|حساب|خزنة|صندوق|مستودع|customer|supplier|client|fournisseur|produit|producto|cuenta|compte)\s+/i, '')
    .replace(/[\s:]+(?:ب|بـ|لـ|de|du|del|des|à|por|en)$/iu, '')
    .replace(/[\s?؟!،,.]+$/g, '')
    .trim();
}

interface MarkerDef {
  kind: EntityKind;
  /** Regex matched against raw user text (case-insensitive, unicode). */
  re: RegExp;
  maxSpans?: number;
}

const AR_END = '(?=[\\s:：,.،؛]|$)\\s*[:：]?\\s*';
const MARKERS: MarkerDef[] = [
  {
    kind: 'customer',
    re: new RegExp(`(?:للعميل|لعميل|العميل|عميل|للزبون|لزبون|زبون|customers|customer|clientes|cliente|clients|client)${AR_END}`, 'giu'),
    maxSpans: 2,
  },
  {
    kind: 'supplier',
    re: new RegExp(`(?:من\\s+المورد|للمورد|من\\s+مورد|المورد|مورد|مورّد|suppliers|supplier|fournisseurs|fournisseur|proveedores|proveedor)${AR_END}`, 'giu'),
    maxSpans: 2,
  },
  {
    kind: 'product',
    re: new RegExp(`(?:المنتج|منتج|الصنف|صنف|products|producto|product|produits|produit|articulos|articulo|artículo|items|item)${AR_END}`, 'giu'),
    maxSpans: 4,
  },
  {
    kind: 'account',
    re: new RegExp(`(?:الحساب|حساب|accounts|account|comptes|compte|cuentas|cuenta)${AR_END}`, 'giu'),
    maxSpans: 4,
  },
  {
    kind: 'warehouse',
    re: new RegExp(`(?:من\\s+مستودع|إلى\\s+مستودع|المستودع|مستودع|المخزن|مخزن|warehouses|warehouse|entrep[oô]ts|entrep[oô]t|almac[eé]n)${AR_END}`, 'giu'),
    maxSpans: 2,
  },
  {
    kind: 'cash_box',
    re: new RegExp(`(?:الخزنة|خزنة|الخزينة|خزينة|صندوق\\s+النقدية|صندوق|cash\\s*box|till|caisse)${AR_END}`, 'giu'),
    maxSpans: 2,
  },
  {
    kind: 'employee',
    re: new RegExp(`(?:الموظف|موظف|employees|employee|employ[eé]s|employ[eé]|empleados|empleado|salari[eé]s|salari[eé])${AR_END}`, 'giu'),
    maxSpans: 3,
  },
];

function extractMarkedSpans(text: string, kind: EntityKind): string[] {
  const out: string[] = [];
  const defs = MARKERS.filter((m) => m.kind === kind);
  for (const def of defs) {
    def.re.lastIndex = 0;
    let m: RegExpExecArray | null;
    while ((m = def.re.exec(text)) !== null) {
      // Skip when marker itself was matched inside a longer Latin word.
      if (m.index > 0 && /[A-Za-zÀ-ÿ]/.test(text[m.index - 1])) continue;
      const after = text.slice(m.index + m[0].length, m.index + m[0].length + 120);
      const span = cutSpanAtStop(after);
      if (span.length >= 2 && !out.some((x) => normalizeArabic(x) === normalizeArabic(span))) {
        out.push(span);
      }
      if (out.length >= (def.maxSpans ?? 3)) return out;
    }
  }
  return out;
}

const MONTH_WORDS =
  'january|janvier|enero|february|février|fevrier|febrero|march|mars|marzo|april|avril|abril|may|mai|mayo|june|juin|junio|july|juillet|julio|august|août|aout|agosto|september|septembre|septiembre|october|octobre|octubre|november|novembre|noviembre|december|décembre|decembre|diciembre';

/** Strip date tokens (ISO, numeric, Arabic/Latin month names) before product scanning. */
function maskDates(text: string): string {
  return text
    .replace(/\b\d{4}[-/.]\d{1,2}[-/.]\d{1,2}\b/g, ' ')
    .replace(/\b\d{1,2}[/-]\d{1,2}(?:[/-]\d{2,4})?\b/g, ' ')
    .replace(new RegExp(`\\d{1,2}(?:st|nd|rd|th)?\\s+(?:de\\s+)?(?:${MONTH_WORDS})\\s*(?:de\\s+)?\\d{0,4}`, 'giu'), ' ')
    .replace(new RegExp(`(?:${MONTH_WORDS})\\s+\\d{1,2}(?:st|nd|rd|th)?,?\\s*\\d{0,4}`, 'giu'), ' ')
    .replace(/\b\d{1,2}\s+(?:يناير|فبراير|مارس|أبريل|ابريل|مايو|يونيو|يوليو|أغسطس|اغسطس|سبتمبر|أكتوبر|اكتوبر|نوفمبر|ديسمبر)\s*\d{0,4}/g, ' ');
}

function isPricePositionBefore(text: string, numIndex: number): boolean {
  const before = text.slice(Math.max(0, numIndex - 32), numIndex);
  return (
    /(?:بـ|بسعر|سعر|بمبلغ|مبلغ|بقيمة)\s*$/.test(before) ||
    /(?:^|\s)(?:at|price|prix|precio|por|à|a|@)\s*$/i.test(before)
  );
}

/**
 * Quantity-adjacent item phrases: "10 كرتون بسعر 500 و5 علب بـ 200" → ["كرتون", "علب"].
 * Price-prefixed numbers ("بـ 500", "at 500", "à 12,50") are NEVER item openers.
 */
export function extractQuantityItemSpans(rawText: string): string[] {
  const text = maskDates(rawText);
  const hits: Array<{ start: number; end: number }> = [];
  const re = new RegExp(NUMBER_TOKEN_RE.source, 'g');
  let m: RegExpExecArray | null;
  while ((m = re.exec(text)) !== null) {
    const numStart = m.index + m[0].lastIndexOf(m[1]);
    const numEnd = numStart + m[1].length;
    const val = Number(m[1].replace(',', '.'));
    if (val >= 1900 && val <= 2100 && Number.isInteger(val) && !/[.,]\d/.test(m[1])) continue;
    if (isPricePositionBefore(text, numStart)) continue;
    hits.push({ start: numStart, end: numEnd });
  }
  const out: string[] = [];
  for (let i = 0; i < hits.length; i++) {
    const from = hits[i].end;
    const to = i + 1 < hits.length ? hits[i + 1].start : text.length;
    let seg = text.slice(from, Math.min(to, from + 120));
    const stopM = /(بسعر|بمبلغ|بقيمة|سعر|مبلغ|(?:^|\s)at\s|\bprice\b|\bfor\b|\bà\b|\bau\b|\ba\b|\bpor\b|\bprecio\b|\bprix\b|€|\$|\bYER\b|\bSAR\b|\bUSD\b|\bEUR\b|ريال|دولار)/iu.exec(seg);
    if (stopM) seg = seg.slice(0, stopM.index);
    seg = seg
      .trim()
      .replace(/^(?:وحدة|وحدات|حبة|حبات|قطعة|قطع|واحد|واحدة|من|لـ)\s+/i, '')
      .replace(/^(?:unit|units|pc|pcs|piece|pieces|unidad|unidades|pieza|piezas|unité|unités)\s+/i, '')
      .replace(/^(?:cartons?|boxes|packs?|bo[iî]tes|cajas)\s+(?:of|de)\s+/i, '')
      .replace(/^(?:of|de|du|des)\s+/i, '')
      .trim();
    const span = cutSpanAtStop(seg);
    if (!span || isCurrencyOrStopOnly(span)) continue;
    if (span.length >= 2 && !out.some((x) => normalizeArabic(x) === normalizeArabic(span))) {
      out.push(span);
    }
    if (out.length >= 6) break;
  }
  return out;
}

/** Residual clean party text after removing item phrases and price clauses. */
function residualPartyQuery(rawText: string, productSpans: string[]): string {
  let s = rawText;
  for (const span of productSpans) {
    if (span && s.includes(span)) s = s.replace(span, ' ');
  }
  // Remove explicit "for customer X" style clause content only partially — we
  // still want X as the party query, so strip the connector but keep the name.
  s = s
    .replace(/(?:للعميل|لعميل|العميل|عميل|للزبون|زبون|للمورد|المورد|مورد|customer|client|supplier|fournisseur|proveedor|cliente)\s*[:：]?\s*/giu, ' ')
    .replace(/(?:^|\s)(?:ل|لـ)\s*/g, ' ');
  const cleaned = cleanEntityQueryText(s);
  // Drop trailing unit/item words that survive (e.g. "كرتون", "علب") when they were
  // quantity items and not part of the party name.
  const pTokens = new Set(productSpans.flatMap((p) => searchTokens(p)));
  if (pTokens.size) {
    const filtered = searchTokens(cleaned).filter((t) => !pTokens.has(t));
    if (filtered.length) return filtered.join(' ');
  }
  return cleaned;
}

const NEW_MASTER_INTENTS = new Set<PlannedIntent>(['hr.employee', 'crm.lead', 'inventory.product']);

/**
 * Build clean, per-kind EntityRequests from the originating user text.
 * - Creation of a NEW master record never pre-resolves its own new name as an
 *   existing entity (that used to inject an existing employee's id into a
 *   "create employee Omar" request!).
 * - Product requests use explicit item spans or quantity-adjacent spans — never
 *   the customer name blob.
 * - Cash boxes / warehouses are pre-resolved ONLY when the user named one.
 */
export function extractPlannedEntityRequests(
  rawText: string,
  intent: PlannedIntent,
  kinds: readonly EntityKind[],
  journalLegs: readonly PlannedJournalLeg[] = [],
): EntityRequest[] {
  if (!rawText.trim()) return [];
  if (intent === 'accounting.journal' && journalLegs.length > 0) {
    const legReqs: EntityRequest[] = journalLegs
      .map((l) => ({ text: l.accountText.trim(), kind: 'account' as const }))
      .filter((r) => r.text.length >= 2);
    if (legReqs.length > 0) return dedupeRequests(legReqs, 12);
  }
  if (NEW_MASTER_INTENTS.has(intent)) return [];

  const out: EntityRequest[] = [];
  const productSpans = kinds.includes('product') ? extractQuantityItemSpans(rawText) : [];
  const partyFallback = residualPartyQuery(rawText, productSpans);
      // Only use fallback spans when the lookup actually carries distinctive signal
      // and is NOT a collective/plural reference ("كل الموظفين", "all customers").
  const collective = /(?:جميع|كل)\s+ال(?:موظفين|عملاء|موردين|أصناف|منتجات)|\b(?:all|every)\s+(?:employees|customers|clients|suppliers|products)\b|\btous\s+les\s+employ/i.test(rawText);
  const goodFallback = !collective && analyzeDistinctive(partyFallback) ? partyFallback : '';

  for (const kind of kinds) {
    if (kind === 'product') {
      const marked = extractMarkedSpans(rawText, 'product');
      const productTexts = marked.length > 0 ? marked : productSpans;
      if (productTexts.length === 0 && !kinds.includes('customer') && !kinds.includes('supplier') && goodFallback) {
        out.push({ text: goodFallback, kind });
      } else {
        for (const t of productTexts) out.push({ text: t, kind });
      }
      continue;
    }
    if (kind === 'cash_box' || kind === 'warehouse') {
      const marked = extractMarkedSpans(rawText, kind);
      for (const t of marked) out.push({ text: t, kind });
      continue;
    }
    if (kind === 'customer' || kind === 'supplier' || kind === 'employee') {
      const marked = extractMarkedSpans(rawText, kind);
      // POS: the customer is optional (defaults to the CASH walk-in customer;
      // the till comes from the active shift). Pre-resolve a party ONLY when
      // the user explicitly names one — never from residual words like
      // "بيع في الكاشير" (which used to leak a bogus customer lookup).
      if (intent === 'pos.sale' && kind !== 'employee') {
        for (const t of marked) out.push({ text: t, kind });
        continue;
      }
      // Bare "فاتورة لأحمد 10 كرتون" (preposition لـ without كلمة عميل).
      const barePreposition = kind === 'customer' && marked.length === 0 ? extractBareCustomerSpan(rawText, productSpans) : [];
      const allowFallback = kind !== 'employee' || marked.length > 0 || barePreposition.length > 0;
      const list = marked.length > 0 ? marked : barePreposition.length > 0 ? barePreposition : (allowFallback && goodFallback ? [goodFallback] : []);
      for (const t of list) out.push({ text: t, kind });
      continue;
    }
    // Remaining kinds (workOrder, lead, asset, invoice, …): short cleaned query.
    const clean = cleanEntityQueryText(rawText);
    if (clean && analyzeDistinctive(clean)) out.push({ text: clean, kind });
  }

  return dedupeRequests(out, 12);
}

function analyzeDistinctive(text: string): boolean {
  return searchTokens(text).some((t) => t.length >= 2 && !/^\d+$/.test(t)) && !foldSearchText(text).match(/^\d+$/);
}

function extractBareCustomerSpan(rawText: string, productSpans: string[]): string[] {
  const text = maskDates(rawText);
  // "فاتورة ... لأحمد علي ..." or "invoice ... to Ahmed Ali" or "facture ... à Ahmed"
  const re = /(?:فاتور\S*|invoice|facture|factura|فاتوره)\s+(?:مبيعات|بيع|نقدي[ةه]?|ضريبي[ةه]?|مبيع|sales|de\s+vente|de\s+venta)?\s*(?:ل|لـ|إلى|الي|لـ\s+|to\s+|for\s+|à\s+|a\s+)([^\d،,.\n]{2,60})/iu.exec(text);
  if (!re) return [];
  const span = cutSpanAtStop(re[1]);
  const pTokens = new Set(productSpans.flatMap((p) => searchTokens(p)));
  // Preserve original spelling/hamza of raw name tokens (only fold for filtering).
  const rawWords = span.split(/\s+/).filter((w) => {
    const folded = foldSearchText(w);
    return folded.length >= 2 && !/^\d+$/.test(folded) && !pTokens.has(folded);
  });
  const cleaned = cleanSpan(rawWords.join(' '));
  return cleaned.length >= 2 ? [cleaned] : [];
}

function dedupeRequests(reqs: EntityRequest[], max: number): EntityRequest[] {
  const seen = new Set<string>();
  const out: EntityRequest[] = [];
  for (const r of reqs) {
    const t = r.text.replace(/\s+/g, ' ').trim();
    if (t.length < 2) continue;
    const key = `${r.kind}:${normalizeArabic(t)}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ text: t, kind: r.kind });
    if (out.length >= max) break;
  }
  return out;
}

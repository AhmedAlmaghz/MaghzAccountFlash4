/**
 * entityMatching — shared multilingual entity text normalization and partial-name scoring.
 *
 * Canonical reference language: English (code comments, labels, scoring rules).
 * Used by BOTH `entityResolver` (pre-LLM + ai.resolve_entities) and `searchTools`
 * so every search path ranks partial names, codes, SKUs, barcodes and phones
 * with ONE consistent algorithm instead of competing whole-string Levenshtein
 * or single-token OR rules.
 *
 * Key properties:
 *  - Folds Arabic orthography variants AND Latin diacritics (French/Spanish/…).
 *  - Token-coverage matching (order-insensitive), not whole-string Levenshtein:
 *    a distinctive fragment ("أحمد" for "أحمد علي", "Hammadi" for "Al Hammadi
 *    Trading") scores high, while noise words carry little weight.
 *  - Generic legal/commercial suffixes ("شركة", "للتجارة", "ltd", "sarl") never
 *    auto-match on their own.
 *  - Short codes are NEVER matched via `query.includes(code)` ("1" inside a
 *    sentence must not give an account code 0.9 confidence).
 */
import { levenshtein, normalizeArabic } from '@/core/utils/normalizeArabic';

/** Legal suffix tokens: zero entity-name weight. Entries are pre-folded. */
const LEGAL_SUFFIX_RAW = [
  'شركة', 'شركه', 'الشركة', 'الشركه', 'مؤسسة', 'مؤسسه', 'المؤسسة', 'المؤسسه',
  'مجموعة', 'مجموعه', 'شركات', 'وشركاه', 'شركاه', 'محدودة', 'المحدوده', 'محدوده',
  'ذمم', 'مساهمة', 'المساهمة', 'مساهم', 'القابضة', 'قابضه',
  'company', 'co', 'corp', 'corporation', 'ltd', 'llc', 'inc', 'incorporated',
  'limited', 'group', 'holdings', 'holding', 'enterprise', 'enterprises',
  'societe', 'sarl', 'eurl', 'sas', 'sa', 'sci', 'cie',
  'sociedad', 'empresa', 'sl', 'srl', 'limitada', 'cia',
];

/** Generic commercial words: weak weight (0.25), never sufficient alone. */
const GENERIC_WORD_RAW = [
  'للتجارة', 'للتجاره', 'التجارة', 'التجاره', 'تجارة', 'تجاره', 'التجارية', 'التجاريه', 'تجاري',
  'استيراد', 'الاستيراد', 'تصدير', 'التصدير', 'للاستيراد', 'للتصدير',
  'مصنع', 'المصنع', 'مخازن', 'مخزن', 'مكتب', 'office', 'est', 'establishment',
  'trading', 'trade', 'factory', 'industries', 'industry', 'international',
  'brothers', 'bros', 'worldwide', 'global',
];

/**
 * Command / prose words that may surround an entity mention. In scoring they
 * get tiny query weight (0.1) so an unsegmented tail barely dilutes a name;
 * `cleanEntityQueryText` removes them outright when building lookup queries.
 */
const QUERY_FILLER_RAW = [
  // Arabic commands & document nouns (folded via foldSearchText at init)
  'سجل', 'تسجيل', 'انشئ', 'انشاء', 'اضف', 'اضافه', 'ضيف', 'افتح', 'احذف', 'حذف',
  'عدل', 'تعديل', 'رحل', 'ترحيل', 'اعتمد', 'اعتماد', 'دفع', 'ادفع', 'سدد', 'سداد',
  'صرف', 'اصرف', 'قبض', 'اقبض', 'تحصيل', 'استلم', 'استلام', 'اصدر', 'اصدار',
  'فاتورة', 'فواتير', 'سند', 'سندات', 'قيد', 'قيود', 'يوميه', 'مبيعات', 'مشتريات',
  'بيع', 'شراء', 'زبون', 'عميل', 'عملاء', 'للعميل', 'مورد', 'موردين', 'منتج', 'منتجات',
  'صنف', 'اصناف', 'حساب', 'حسابات', 'كميه', 'كميات', 'بسعر', 'سعر', 'بمبلغ', 'مبلغ',
  'بقيمه', 'قيمه', 'نقدي', 'نقدا', 'كاش', 'اجل', 'بتاريخ', 'تاريخ', 'جديد', 'جديده',
  'اسم', 'اسمه', 'اسمها', 'باسم', 'تحت', 'من', 'في', 'الي', 'الى', 'علي', 'عن', 'مع',
  'هذا', 'هذه', 'ذلك', 'التي', 'الذي', 'كل', 'كافه', 'جميع', 'تقرير', 'تقارير', 'كشف',
  'حركه', 'حركات', 'رصيد', 'ارصده', 'اظهر', 'اعرض', 'اعطني', 'ابحث', 'دور', 'لي', 'لنا',
  'المطلوب', 'يرجي', 'ارجو', 'من فضلك', 'هو', 'هي', 'كان', 'تكون', 'بـ', 'لـ',
  // English
  'create', 'make', 'add', 'new', 'register', 'record', 'save', 'edit', 'update',
  'delete', 'remove', 'post', 'book', 'pay', 'payment', 'payments', 'receive', 'receipt',
  'voucher', 'issue', 'invoice', 'invoices', 'bill', 'journal', 'entry', 'entries',
  'customer', 'customers', 'client', 'clients', 'supplier', 'suppliers', 'vendor', 'vendors',
  'product', 'products', 'item', 'items', 'account', 'accounts', 'quantity', 'qty',
  'price', 'amount', 'at', 'per', 'for', 'from', 'to', 'with', 'of', 'in', 'on', 'by',
  'the', 'a', 'an', 'and', 'please', 'show', 'list', 'get', 'find', 'search', 'report',
  'statement', 'balance', 'total', 'today', 'yesterday', 'this', 'that', 'my', 'our',
  // French
  'creer', 'cree', 'enregistrer', 'enregistre', 'ajouter', 'ajoute', 'modifier', 'modifie',
  'supprimer', 'supprime', 'payer', 'paye', 'regler', 'regle', 'encaisser', 'facture',
  'factures', 'reglement', 'paiement', 'recu', 'ecriture', 'client', 'clients',
  'fournisseur', 'fournisseurs', 'produit', 'produits', 'article', 'articles', 'compte',
  'quantite', 'prix', 'montant', 'pour', 'du', 'des', 'le', 'la', 'les', 'un', 'une',
  'au', 'aux', 'chez', 'sur', 'avec', 'sans', 'vous', 'plait', 'bonjour', 'merci',
  'afficher', 'liste', 'rapport', 'solde', 'avoir', 'debit', 'credit',
  // Spanish
  'crear', 'crea', 'registrar', 'registra', 'anadir', 'agregar', 'agrega', 'modificar',
  'eliminar', 'borrar', 'pagar', 'paga', 'cobrar', 'cobro', 'facturas', 'recibo', 'pago',
  'asiento', 'cliente', 'clientes', 'proveedor', 'proveedores', 'producto', 'productos',
  'articulo', 'articulos', 'cuenta', 'cantidad', 'monto', 'para', 'por', 'del', 'los',
  'las', 'el', 'un', 'una', 'con', 'sin', 'favor', 'mostrar', 'informe', 'reporte', 'saldo',
];

export const LEGAL_SUFFIX_TOKENS = new Set(LEGAL_SUFFIX_RAW.map((t) => foldSearchText(t)).filter(Boolean));
export const GENERIC_NAME_TOKENS = new Set(
  [...LEGAL_SUFFIX_RAW, ...GENERIC_WORD_RAW].map((t) => foldSearchText(t)).filter(Boolean),
);
const QUERY_FILLER_TOKENS = new Set(QUERY_FILLER_RAW.map((t) => foldSearchText(t)).filter(Boolean));

/**
 * Orthographic + diacritic fold for multilingual search matching.
 * Keeps Arabic and Latin letters, digits, internal hyphen/underscore/dot in codes.
 */
export function foldSearchText(text: string): string {
  return normalizeArabic(text ?? '')
    .normalize('NFD')
    .replace(/\p{M}+/gu, '')
    .replace(/œ/g, 'oe')
    .replace(/æ/g, 'ae')
    .replace(/ß/g, 'ss')
    .replace(/[’‘]/g, "'")
    // Protect decimal commas/dots between digits ("12,50" / "1,250.50") from
    // being split into separate numbers by punctuation folding. The marker
    // MUST be letters so the non-letter punctuation pass does not eat it.
    .replace(/(\d)[.,](?=\d)/g, '$1zzdecimalzz')
    .replace(/[^\p{L}\p{N}_-]+/gu, ' ')
    .replace(/zzdecimalzz/g, '.')
    .replace(/(?:^|\s)[-_]+(?=\s|$)|(?:^)[-_]+|[-_]+$/gm, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/** Clean separator-trimmed tokens (hyphenated codes stay one token). */
export function searchTokens(text: string): string[] {
  return foldSearchText(text)
    .split(/\s+/)
    .map((t) => t.replace(/^[-_]+|[-_]+$/g, ''))
    .filter(Boolean);
}

/** Clitic-stripped variants for Arabic prefix comparison ("والعميل" → ["والعميل","العميل","عميل"]). */
export function tokenForms(token: string): string[] {
  const out = [token];
  const prefixes3 = ['وال', 'بال', 'لل', 'كال'];
  const prefixes2 = ['ال'];
  for (const p of prefixes3) {
    if (token.startsWith(p) && token.length - p.length >= 3) out.push(token.slice(p.length));
  }
  for (const p of prefixes2) {
    if (token.startsWith(p) && token.length - p.length >= 2) out.push(token.slice(p.length));
  }
  if (token.length >= 4 && ['و', 'ب', 'ل', 'ك'].includes(token[0])) out.push(token.slice(1));
  return [...new Set(out)];
}

export function isGenericToken(token: string): boolean {
  return GENERIC_NAME_TOKENS.has(token);
}

export function isQueryFillerToken(token: string): boolean {
  return QUERY_FILLER_TOKENS.has(token);
}

/**
 * Remove command/prose filler, pure numbers and dates from a lookup query while
 * keeping distinctive name/code tokens. Falls back to distinctive tokens or raw
 * input so the returned query is never empty when input has signal.
 */
export function cleanEntityQueryText(raw: string): string {
  const tokens = searchTokens(raw);
  if (!tokens.length) return raw.trim();
  const isFiller = (t: string): boolean =>
    QUERY_FILLER_TOKENS.has(t) || (t.startsWith('ال') && QUERY_FILLER_TOKENS.has(t.slice(2)));
  const kept = tokens.filter((t) => {
    if (isFiller(t)) return false;
    if (LEGAL_SUFFIX_TOKENS.has(t)) return false;
    if (/^\d+(?:[.,]\d+)?$/.test(t)) return false;
    // Skip pure currency codes/symbols words commonly trailing amounts.
    if (['yer', 'sar', 'aed', 'egp', 'usd', 'eur', 'gbp', 'ريال', 'درهم', 'جنيه', 'دولار'].includes(t)) return false;
    return t.length >= 2;
  });
  if (kept.length) return kept.join(' ');
  const noNums = tokens.filter((t) => !/^\d+$/.test(t) && !QUERY_FILLER_TOKENS.has(t));
  return noNums.length ? noNums.join(' ') : raw.trim();
}

export interface GenericQueryCheck {
  genericOnly: boolean;
  distinctiveTokens: string[];
}

export function analyzeEntityQuery(query: string): GenericQueryCheck {
  const toks = searchTokens(query);
  const distinctive = toks.filter(
    (t) => !LEGAL_SUFFIX_TOKENS.has(t) && !GENERIC_NAME_TOKENS.has(t) && !QUERY_FILLER_TOKENS.has(t) && t.length >= 2 && !/^\d+$/.test(t),
  );
  const genericOnly =
    toks.length > 0 &&
    distinctive.length === 0 &&
    toks.every(
      (t) =>
        t.length >= 2 &&
        (LEGAL_SUFFIX_TOKENS.has(t) ||
        GENERIC_NAME_TOKENS.has(t) ||
        QUERY_FILLER_TOKENS.has(t) ||
        /^\d+$/.test(t)),
    );
  return { genericOnly, distinctiveTokens: distinctive };
}

function tokenSimilarity(q: string, t: string): number {
  if (!q || !t) return 0;
  if (q === t) return 1;
  const maxLen = Math.max(q.length, t.length);
  const minLen = Math.min(q.length, t.length);
  // Short 1–2 char tokens only match exactly (prevents "ل" / "a" false hits).
  if (minLen < 3) {
    const d = levenshtein(q, t);
    return d === 0 ? 1 : 0;
  }
  if (t.startsWith(q) || q.startsWith(t)) {
    const ratio = minLen / maxLen;
    return 0.82 + 0.16 * ratio; // 0.82..0.98 for genuine prefixes
  }
  if (t.includes(q) || q.includes(t)) {
    const ratio = minLen / maxLen;
    return 0.72 + 0.18 * ratio;
  }
  const dist = levenshtein(q, t);
  const sim = 1 - dist / maxLen;
  // One-character typo on a 5+ char word is strong evidence (score ~0.93),
  // not diluted to ~0.82 — while short words (<5) require stricter similarity.
  if (dist === 1 && minLen >= 5) return 0.93;
  if (sim >= 0.82) return sim;
  if (sim >= 0.68) return sim * 0.9;
  return 0;
}

export interface TextMatchScore {
  score: number;
  queryCoverage: number;
  targetCoverage: number;
  genericOnly: boolean;
  exact: boolean;
}

function tokenWeight(token: string, isQuery: boolean): number {
  if (LEGAL_SUFFIX_TOKENS.has(token)) return 0;
  if (GENERIC_NAME_TOKENS.has(token)) return 0.25;
  if (isQuery && QUERY_FILLER_TOKENS.has(token)) return 0.1;
  if (token.length === 1) return 0.4;
  return Math.min(8, Math.max(2, token.length));
}

/**
 * Score a query against ONE target name string with order-insensitive token coverage.
 */
export function scoreEntityText(query: string, target: string): TextMatchScore {
  const nq = foldSearchText(query);
  const nt = foldSearchText(target);
  if (!nq || !nt) {
    return { score: 0, queryCoverage: 0, targetCoverage: 0, genericOnly: !nq, exact: false };
  }
  if (nq === nt) {
    return { score: 1, queryCoverage: 1, targetCoverage: 1, genericOnly: false, exact: true };
  }

  const qTokens = [...new Set(nq.split(' '))];
  const tTokens = [...new Set(nt.split(' '))];
  const qWeights = qTokens.map((t) => tokenWeight(t, true));
  const tWeights = tTokens.map((t) => tokenWeight(t, false));
  const totalQ = qWeights.reduce((a, b) => a + b, 0);
  const totalT = tWeights.reduce((a, b) => a + b, 0);
  if (totalQ <= 0 || totalT <= 0) {
    return { score: 0.2, queryCoverage: 0, targetCoverage: 0, genericOnly: true, exact: false };
  }

  // Matrix of best similarity between each query token and each target token.
  const simMatrix: number[][] = qTokens.map((qt) => {
    const qForms = tokenForms(qt);
    return tTokens.map((tt) => {
      const tForms = tokenForms(tt);
      let best = 0;
      for (const qf of qForms) {
        for (const tf of tForms) {
          // 1-char Arabic/Latin prefixes like لغدة → غدة: tokenForms already handles clitics.
          const s = tokenSimilarity(qf, tf);
          if (s > best) best = s;
        }
      }
      return best;
    });
  });

  const matchedTBest = new Array<number>(tTokens.length).fill(0);
  let matchedQWeight = 0;
  let strongDistinctiveQ = 0;
  let distinctiveQCount = 0;

  qTokens.forEach((qt, qi) => {
    let rowBest = 0;
    let bestTj = -1;
    for (let tj = 0; tj < tTokens.length; tj++) {
      const s = simMatrix[qi][tj];
      // Prefer matching a non-generic target token when similarity ties.
      const adjusted = s - (tWeights[tj] === 0.25 ? 0.005 : 0);
      if (adjusted > (bestTj >= 0 ? simMatrix[qi][bestTj] - (tWeights[bestTj] === 0.25 ? 0.005 : 0) : -1)) {
        rowBest = s;
        bestTj = tj;
      }
    }
    if (bestTj >= 0) {
      matchedTBest[bestTj] = Math.max(matchedTBest[bestTj], rowBest);
      matchedQWeight += qWeights[qi] * rowBest;
    }
    const isDistinctive = !LEGAL_SUFFIX_TOKENS.has(qt) && !GENERIC_NAME_TOKENS.has(qt) && !QUERY_FILLER_TOKENS.has(qt) && qt.length >= 2;
    if (isDistinctive) {
      distinctiveQCount++;
      if (rowBest >= 0.7) strongDistinctiveQ++;
    }
  });

  const matchedTWeight = matchedTBest.reduce((sum, s, tj) => sum + s * tWeights[tj], 0);
  const qCov = Math.min(1, matchedQWeight / totalQ);
  const tCov = Math.min(1, matchedTWeight / totalT);
  const genericOnly = analyzeEntityQuery(query).genericOnly;

  // Forward: query treated as the entity phrase itself.
  // Single-token partial ("أحمد" in "أحمد علي"): qCov=1, tCov≈0.33 → ~0.867.
  let forward = 0.8 * qCov + 0.2 * tCov;
  if (genericOnly) {
    forward = Math.min(0.48, 0.42 * qCov);
  } else {
    // Extra noise tokens that never matched must drag a long blob down — unless
    // the full target name is cleanly contained in the query (checked below).
    forward = Math.min(1, forward);
  }

  // Containment: every substantive token of the target name appears in the query.
  const tSubstantiveIndices = tWeights.map((w, i) => (w >= 2 ? i : -1)).filter((i) => i >= 0);
  const allSubstantiveMatched =
    tSubstantiveIndices.length > 0 &&
    tSubstantiveIndices.every((i) => matchedTBest[i] >= 0.85);

  let containment = 0;
  if (!genericOnly && allSubstantiveMatched && tCov >= 0.85) {
    const dqRatio = distinctiveQCount > 0 ? strongDistinctiveQ / distinctiveQCount : 1;
    containment = 0.86 + 0.1 * dqRatio;
  }

  const score = Math.max(forward, containment);
  return {
    score: Math.max(0, Math.min(1, Math.round(score * 1000) / 1000)),
    queryCoverage: qCov,
    targetCoverage: tCov,
    genericOnly,
    exact: false,
  };
}

export interface EntityFieldScoreInput {
  /** Primary display name. */
  name: string;
  /** Other names (English name, alias, title…). */
  altNames?: string[];
  /** Codes: code, SKU, barcode, invoice/voucher/order number, employee number. */
  codes?: string[];
  /** Phone numbers. */
  phones?: string[];
  /** Secondary text (customer/supplier name on a document, parent account name…). */
  altText?: string[];
  /** Group/parent account flag — tiny tie-break preference for leaves. */
  isGroup?: boolean;
}

export interface ScoredEntityFields {
  score: number;
  matchKind: 'exact-name' | 'name' | 'code' | 'phone' | 'alt' | 'none';
  genericOnly: boolean;
}

function normalizeCode(v: string): string {
  return foldSearchText(v).replace(/[^a-z0-9\p{Script=Arabic}]/gu, '');
}

function phoneDigits(v: string): string {
  return v.replace(/\D/g, '');
}

/**
 * Score a candidate across its names, codes, barcodes, SKUs and phones.
 */
export function scoreEntityFields(query: string, input: EntityFieldScoreInput): ScoredEntityFields {
  const q = foldSearchText(query);
  if (!q) return { score: 0, matchKind: 'none', genericOnly: false };

  let best: ScoredEntityFields = { score: 0, matchKind: 'none', genericOnly: false };

  const names = [input.name, ...(input.altNames ?? [])].filter((s): s is string => !!s && !!s.trim());
  for (let i = 0; i < names.length; i++) {
    const r = scoreEntityText(query, names[i]);
    if (r.score > best.score || (r.score === best.score && best.matchKind === 'none' && r.score > 0)) {
      best = {
        score: r.score,
        matchKind: r.exact ? 'exact-name' : 'name',
        genericOnly: r.genericOnly,
      };
    }
  }

  // Codes: exact normalized match = 0.99, token-equality = 0.95, prefix ≥3 = 0.93.
  const qNorm = normalizeCode(query);
  const qTokens = searchTokens(query);
  for (const rawCode of input.codes ?? []) {
    if (!rawCode) continue;
    const cNorm = normalizeCode(String(rawCode));
    if (!cNorm) continue;
    let cs = 0;
    if (qNorm.length >= 2 && qNorm === cNorm) cs = 0.99;
    else if (cNorm.length >= 4 && qNorm.length >= 3 && cNorm.startsWith(qNorm)) cs = 0.93;
    if (cs === 0) {
      for (const qt of qTokens) {
        const tNorm = normalizeCode(qt);
        if (tNorm.length >= 2 && tNorm === cNorm) cs = Math.max(cs, 0.95);
      }
    }
    if (cs > best.score) best = { score: cs, matchKind: 'code', genericOnly: false };
  }

  // Phones: exact last-8-digit match or unambiguous digit run.
  const qDigits = phoneDigits(query);
  if (qDigits.length >= 7) {
    for (const rawPhone of input.phones ?? []) {
      const pDigits = phoneDigits(String(rawPhone ?? ''));
      if (pDigits.length < 7) continue;
      let ps = 0;
      if (pDigits.slice(-8) === qDigits.slice(-8)) ps = 0.97;
      else if (pDigits.includes(qDigits)) ps = 0.93;
      if (ps > best.score) best = { score: ps, matchKind: 'phone', genericOnly: false };
    }
  }

  // Secondary text (e.g. customer name on invoice): capped below direct name hits.
  for (const alt of input.altText ?? []) {
    if (!alt) continue;
    const r = scoreEntityText(query, alt);
    if (!r.genericOnly && r.score >= 0.65) {
      const capped = Math.min(0.92, r.score * 0.95);
      if (capped > best.score) best = { score: capped, matchKind: 'alt', genericOnly: false };
    }
  }

  if (input.isGroup && best.score > 0 && best.matchKind !== 'exact-name' && best.matchKind !== 'code') {
    best = { ...best, score: Math.max(0, best.score * 0.97) };
  }

  return best;
}

/** Threshold at which a search result is worth keeping in a fuzzy candidate list. */
export const SEARCH_RESULT_MIN_SCORE = 0.34;

/**
 * Generic ranked list helper for in-memory collections (searchTools & resolver).
 */
export function rankEntityList<T>(
  query: string,
  items: readonly T[],
  extract: (item: T) => EntityFieldScoreInput,
  limit = 10,
  minScore = SEARCH_RESULT_MIN_SCORE,
): Array<{ item: T; score: number; matchKind: ScoredEntityFields['matchKind'] }> {
  const out: Array<{ item: T; score: number; matchKind: ScoredEntityFields['matchKind'] }> = [];
  for (const item of items) {
    const r = scoreEntityFields(query, extract(item));
    if (r.score >= minScore) out.push({ item, score: r.score, matchKind: r.matchKind });
  }
  out.sort((a, b) => {
    if (b.score !== a.score) return b.score - a.score;
    // Deterministic tie-break: shorter primary name first (closer to exact phrase).
    const la = extract(a.item).name.length;
    const lb = extract(b.item).name.length;
    return la - lb;
  });
  return out.slice(0, limit);
}

const HINT_GENERIC_TOKENS = new Set([
  'مصروف', 'مصروفات', 'حساب', 'بند', 'expense', 'expenses', 'account', 'fee', 'cost', 'general',
]);

/**
 * Score a free-text hint/description ("سداد اشتراك الانترنت") against a short
 * catalog label ("مصروفات الإنترنت والاتصالات"): measures how much of the
 * target's substantive words are evidenced inside the hint, unlike
 * scoreEntityText which expects the query to BE the name.
 */
export function scoreTextHint(hint: string, targetLabel: string, extraCodes: string[] = []): number {
  const hTokens = [...new Set(searchTokens(hint))];
  const tTokens = searchTokens(targetLabel).filter((t) => !LEGAL_SUFFIX_TOKENS.has(t));
  if (!hTokens.length || !tTokens.length) return 0;
  // Direct code evidence in hint.
  const codeBonus = extraCodes.some((c) => {
    const cn = normalizeCode(c);
    return cn.length >= 3 && hTokens.some((t) => normalizeCode(t) === cn);
  }) ? 0.25 : 0;

  const weights = tTokens.map((t) => (GENERIC_NAME_TOKENS.has(t) || HINT_GENERIC_TOKENS.has(t) ? 0.25 : Math.min(8, Math.max(2, t.length))));
  const totalW = weights.reduce((a, b) => a + b, 0);
  if (totalW <= 0) return 0;
  let matchedW = 0;
  let bestSingle = 0;
  tTokens.forEach((tt, ti) => {
    let best = 0;
    for (const ht of hTokens) {
      if (ht.length < 3 && ht !== tt) continue;
      let s = 0;
      for (const hf of tokenForms(ht)) {
        for (const tf of tokenForms(tt)) s = Math.max(s, tokenSimilarity(hf, tf));
      }
      if (s > best) best = s;
    }
    matchedW += weights[ti] * best;
    if (weights[ti] >= 3) bestSingle = Math.max(bestSingle, best);
  });
  const tCov = matchedW / totalW;
  // Blend overall target coverage with the strongest substantive hit so a
  // long account name with one clear specific noun still surfaces cleanly.
  const score = 0.62 * tCov + 0.38 * bestSingle + codeBonus;
  return Math.min(1, Math.round(score * 1000) / 1000);
}

/**
 * Server-side query variants for breaking the 200-row cache window without
 * sending a polluted full sentence to ILIKE. Returns a short phrase (when clean)
 * plus top distinctive tokens, longest first, deduped and bounded.
 */
export function serverQueryVariants(rawQuery: string, max = 3): string[] {
  const cleaned = cleanEntityQueryText(rawQuery);
  const out: string[] = [];
  const push = (s: string) => {
    const v = s.trim();
    if (v.length < 2) return;
    if (analyzeEntityQuery(v).genericOnly) return;
    if (!out.some((x) => foldSearchText(x) === foldSearchText(v))) out.push(v);
  };
  const toks = searchTokens(cleaned).filter(
    (t) => t.length >= 3 && !/^\d+$/.test(t) && !GENERIC_NAME_TOKENS.has(t) && !QUERY_FILLER_TOKENS.has(t),
  );
  // Longest tokens carry the most identifying signal; keep original word order for phrase.
  const bySignal = [...toks].sort((a, b) => b.length - a.length);
  for (const t of bySignal.slice(0, 2)) push(t);
  // Also try cleaned phrase when short enough for ILIKE to hit exact multi-word names.
  if (cleaned.length <= 48) push(cleaned);
  return out.slice(0, Math.max(1, max));
}

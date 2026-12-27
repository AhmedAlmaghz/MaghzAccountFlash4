/**
 * entityService — unified entity-resolution choke point (Phase 1 of unification).
 *
 * Problem it fixes: the engine had TWO competing pre-LLM search paths
 * (jevSearchAll + resolveEntitiesInText token fan-out) PLUS ~30 individual
 * search.* tools the model could fan out to. The same request paid the
 * search cost 3-6 times and each path ranked differently, so the model
 * re-searched instead of executing.
 *
 * Contract (approved):
 * - Local fuzzy resolution FIRST (single source: entityResolver.searchEntities).
 * - JEV is FALLBACK only, consulted once for ambiguous (0.55–0.85) cases.
 * - score ≥ 0.85 → 'same' (execute silently).
 * - score < 0.55 or zero hits → 'missing' (ask to create, never retry silently).
 * - in between → 'confirm' (exactly ONE clarifying question, never execute blind).
 */
import { normalizeArabic } from '@/core/utils/normalizeArabic';
import {
  searchEntities,
  type EntityMatch,
  type EntityType,
} from '../entityResolver';
import { analyzeEntityQuery } from './entityMatching';

export type EntityKind =
  | 'customer'
  | 'supplier'
  | 'product'
  | 'account'
  | 'cash_box'
  | 'warehouse'
  | 'employee'
  | 'lead'
  | 'opportunity'
  | 'invoice'
  | 'purchaseInvoice'
  | 'quotation'
  | 'receiptVoucher'
  | 'paymentVoucher'
  | 'workOrder'
  | 'bom'
  | 'task'
  | 'activity'
  | 'asset';

export interface EntityRequest {
  /** Raw user text for this entity ("محمد الأحمدي"، "كرتون"). */
  text: string;
  kind: EntityKind;
}

export type ResolveStatus = 'same' | 'confirm' | 'missing' | 'skip';

export interface ResolvedEntity {
  request: EntityRequest;
  status: ResolveStatus;
  /** Usable UUID when status === 'same'. */
  id: string | null;
  /** Canonical display name. */
  name: string | null;
  /** Local fuzzy score of the best candidate (0–1). */
  score: number;
  /** Top candidates for the single clarifying question / create suggestion. */
  candidates: Array<{ id: string; name: string; score: number; code?: string; phone?: string }>;
}

/** Approved thresholds: ≥0.85 auto, <0.55 missing, between → confirm once. */
export const ENTITY_SAME_THRESHOLD = 0.85;
export const ENTITY_MISSING_THRESHOLD = 0.55;
/** Rival within this gap of the winner forces 'confirm' (never guess). */
const AMBIGUITY_GAP = 0.05;
/**
 * JEV fallback promotion bar — raised from 0.70: an advisory classifier at
 * 0.70 must NEVER bind a write to one of two competing entities. Without a
 * rival 0.85 suffices; with a near-tie rival it needs ≥0.90.
 */
const JEV_PROMOTE_CONFIDENCE = 0.85;
const JEV_RIVAL_PROMOTE_CONFIDENCE = 0.9;

const KIND_TO_TYPES: Record<EntityKind, EntityType[]> = {
  customer: ['customer'],
  supplier: ['supplier'],
  product: ['product'],
  account: ['account'],
  cash_box: ['cashBox'],
  warehouse: ['warehouse'],
  employee: ['employee'],
  lead: ['lead'],
  opportunity: ['opportunity'],
  invoice: ['invoice'],
  purchaseInvoice: ['purchaseInvoice'],
  quotation: ['quotation'],
  receiptVoucher: ['receiptVoucher'],
  paymentVoucher: ['paymentVoucher'],
  workOrder: ['workOrder'],
  bom: ['bom'],
  task: ['task'],
  activity: ['activity'],
  asset: ['asset'],
};

/** Public mapping helper (used by entityArgResolver for single-reference lookups). */
export function entityTypesForKind(kind: EntityKind): EntityType[] {
  return KIND_TO_TYPES[kind] ?? [];
}

const KIND_LABEL_AR: Record<EntityKind, string> = {
  customer: 'عميل',
  supplier: 'مورد',
  product: 'منتج',
  account: 'حساب',
  cash_box: 'خزنة',
  warehouse: 'مستودع',
  employee: 'موظف',
  lead: 'عميل محتمل',
  opportunity: 'فرصة بيعية',
  invoice: 'فاتورة مبيعات',
  purchaseInvoice: 'فاتورة مشتريات',
  quotation: 'عرض سعر',
  receiptVoucher: 'سند قبض',
  paymentVoucher: 'سند صرف',
  workOrder: 'أمر تشغيل',
  bom: 'شجرة منتج',
  task: 'مهمة',
  activity: 'نشاط',
  asset: 'أصل ثابت',
};

const KIND_LABEL_EN: Record<EntityKind, string> = {
  customer: 'customer',
  supplier: 'supplier',
  product: 'product',
  account: 'account',
  cash_box: 'cash box',
  warehouse: 'warehouse',
  employee: 'employee',
  lead: 'lead',
  opportunity: 'opportunity',
  invoice: 'sales invoice',
  purchaseInvoice: 'purchase invoice',
  quotation: 'quotation',
  receiptVoucher: 'receipt voucher',
  paymentVoucher: 'payment voucher',
  workOrder: 'work order',
  bom: 'BOM',
  task: 'task',
  activity: 'activity',
  asset: 'fixed asset',
};

export function entityKindLabel(kind: EntityKind): string {
  return KIND_LABEL_AR[kind] ?? kind;
}

/**
 * Stable dedup key for the read-loop guard: same entity text + kind asked
 * twice with different spelling ("شركة" vs "شركه") maps to one key so the
 * second identical search is nudged, not executed.
 */
export function normalizeEntityKey(kind: string, text: string): string {
  return `${normalizeArabic(kind)}::${normalizeArabic(text)}`;
}

function toCandidates(matches: EntityMatch[], limit = 4): ResolvedEntity['candidates'] {
  return matches.slice(0, limit).map((m) => {
    const code = m.code || (typeof m.data?.code === 'string' ? m.data.code : undefined);
    const phone = typeof m.data?.phone === 'string' ? m.data.phone : undefined;
    return {
      id: m.id,
      name: m.name,
      score: Math.round(m.confidence * 100) / 100,
      ...(code ? { code } : {}),
      ...(phone ? { phone } : {}),
    };
  });
}

export interface EntityDecision {
  status: 'same' | 'confirm' | 'missing';
  winner: EntityMatch | null;
  rival: boolean;
}

/**
 * Pure same/confirm/missing decision (Phase-3 extraction for the golden
 * eval): ≥0.85 with no near-tie rival (gap 0.05) → same; <0.55 → missing;
 * everything else → confirm (the JEV fallback in resolveOne may still
 * promote a winner from the confirm band). Matches must be score-sorted
 * desc (searchEntities guarantees this).
 */
export function decideEntityStatus(matches: EntityMatch[]): EntityDecision {
  const best = matches[0];
  if (!best) return { status: 'missing', winner: null, rival: false };
  const rival = matches.some(
    (m) => m.id !== best.id && m.confidence >= best.confidence - AMBIGUITY_GAP,
  );
  if (best.confidence >= ENTITY_SAME_THRESHOLD && !rival) {
    return { status: 'same', winner: best, rival: false };
  }
  if (best.confidence < ENTITY_MISSING_THRESHOLD) {
    return { status: 'missing', winner: null, rival };
  }
  return { status: 'confirm', winner: null, rival };
}

interface LocalResolution {
  result: ResolvedEntity;
  matches: EntityMatch[];
  rival: boolean;
  genericOnly: boolean;
}

async function resolveLocal(
  req: EntityRequest,
  companyId: string,
  rbacFilter: boolean,
): Promise<LocalResolution> {
  const text = req.text?.trim() ?? '';
  const base = (status: ResolveStatus, extra: Partial<ResolvedEntity> = {}): ResolvedEntity => ({
    request: req,
    status,
    id: null,
    name: null,
    score: 0,
    candidates: [],
    ...extra,
  });
  if (!text) return { result: base('missing'), matches: [], rival: false, genericOnly: false };
  // Long blobs are task lists, not names — skip instead of fake-missing.
  if (text.length > 400) return { result: base('skip'), matches: [], rival: false, genericOnly: false };

  const types = KIND_TO_TYPES[req.kind] ?? [];
  let matches: EntityMatch[] = [];
  try {
    // RBAC-filtered by default: entity names from modules the user cannot view
    // must not leak into model context just because downstream tools are gated.
    matches = await searchEntities(text, companyId, types, { rbacFilter });
  } catch {
    matches = [];
  }
  if (matches.length === 0) {
    return { result: base('missing'), matches, rival: false, genericOnly: analyzeEntityQuery(text).genericOnly };
  }

  const decision = decideEntityStatus(matches);
  const best = matches[0];
  const genericOnly = analyzeEntityQuery(text).genericOnly;

  // Generic suffix alone ("للتجارة" / "company") never binds to one entity.
  const status: 'same' | 'confirm' | 'missing' =
    genericOnly
      ? (best.confidence >= ENTITY_MISSING_THRESHOLD ? 'confirm' : 'missing')
      : decision.status;

  if (status === 'same' && decision.winner && !genericOnly) {
    return {
      result: base('same', {
        id: decision.winner.id,
        name: decision.winner.name,
        score: decision.winner.confidence,
        candidates: toCandidates(matches),
      }),
      matches,
      rival: false,
      genericOnly,
    };
  }
  if (status === 'missing') {
    return {
      result: base('missing', {
        score: best.confidence,
        candidates: toCandidates(matches, 3),
      }),
      matches,
      rival: decision.rival,
      genericOnly,
    };
  }
  return {
    result: base('confirm', {
      score: best.confidence,
      candidates: toCandidates(matches, 4),
    }),
    matches,
    rival: decision.rival,
    genericOnly,
  };
}

/**
 * Resolve a batch of entity requests with per-entity error isolation and
 * ONE batched JEV fallback call for all ambiguous entries (previously each
 * ambiguous entity fired its own separate JEV network call in parallel).
 */
const RESOLVE_CONCURRENCY = 4;

export async function resolveEntities(
  requests: EntityRequest[],
  companyId: string,
  opts?: { jevFallback?: boolean; rbacFilter?: boolean },
): Promise<ResolvedEntity[]> {
  if (!companyId || requests.length === 0) return [];
  const rbacFilter = opts?.rbacFilter !== false; // default TRUE (fail-closed RBAC)
  const out: ResolvedEntity[] = new Array(requests.length);
  const localByIdx = new Map<number, LocalResolution>();
  const missingFor = (req: EntityRequest): ResolvedEntity => ({
    request: req,
    status: 'missing',
    id: null,
    name: null,
    score: 0,
    candidates: [],
  });

  for (let i = 0; i < requests.length; i += RESOLVE_CONCURRENCY) {
    const slice = requests
      .map((req, idx) => ({ req, idx }))
      .slice(i, i + RESOLVE_CONCURRENCY);
    const settled = await Promise.all(
      slice.map(async ({ req, idx }) => {
        try {
          const r = await resolveLocal(req, companyId, rbacFilter);
          localByIdx.set(idx, r);
          return { idx, res: r.result };
        } catch {
          return { idx, res: missingFor(req) };
        }
      }),
    );
    for (const { idx, res } of settled) out[idx] = res;
  }

  // Single batched JEV advisory pass over ambiguous, non-generic queries.
  if (opts?.jevFallback !== false) {
    const pendingIdx = [...localByIdx.entries()]
      .filter(([, l]) => l.result.status === 'confirm' && !l.genericOnly && l.matches.length > 0)
      .map(([idx]) => idx);
    if (pendingIdx.length > 0) {
      try {
        const { jevLinkGroups } = await import('../jev/jevEntityLinker');
        const groups = pendingIdx.map((idx) => {
          const l = localByIdx.get(idx)!;
          return {
            token: `${KIND_LABEL_EN[l.result.request.kind] ?? l.result.request.kind}: ${l.result.request.text}`,
            candidates: l.matches.slice(0, 5).map((m) => ({ id: m.id, name: m.name })),
          };
        });
        const links = await jevLinkGroups(companyId, groups, 'entity-service-fallback');
        pendingIdx.forEach((idx, gi) => {
          const link = links?.[gi];
          const l = localByIdx.get(idx)!;
          if (!link || link.choice === '__none__' || typeof link.confidence !== 'number') return;
          const bar = l.rival ? JEV_RIVAL_PROMOTE_CONFIDENCE : JEV_PROMOTE_CONFIDENCE;
          if (link.confidence < bar) return;
          const byName = l.matches.filter((m) => m.name === link.choice);
          if (byName.length !== 1) return;
          const winner = byName[0];
          out[idx] = {
            request: l.result.request,
            status: 'same',
            id: winner.id,
            name: winner.name,
            score: link.confidence,
            candidates: toCandidates(l.matches),
          };
        });
      } catch {
        // Advisory fallback only — keep local confirm verdicts.
      }
    }
  }

  return out;
}

function formatCandidateLine(c: ResolvedEntity['candidates'][number]): string {
  const meta = [c.code ? `code=${c.code}` : '', c.phone ? `phone=${c.phone}` : ''].filter(Boolean).join(', ');
  return `id="${c.id}" "${c.name}"${meta ? ` (${meta})` : ''} [score ${(c.score * 100).toFixed(0)}%]`;
}

/**
 * Render the model-only entity resolution block (English canonical reference).
 * - `same`: safe id to use directly — do not re-search this entity.
 * - `confirm`: candidates with distinguishing metadata; for writes ask ONE
 *   concise question in the user's language unless user context already
 *   disambiguates; never silently guess a rival.
 * - `missing`: NOT proof of non-existence — allows ONE refined lookup with a
 *   shorter fragment / transliteration / code before concluding not-found.
 */
export function renderEntityBlock(resolved: ResolvedEntity[]): string | null {
  const shown = resolved.filter((r) => r.status !== 'skip');
  if (shown.length === 0) return null;
  const lines: string[] = [];
  for (const r of shown) {
    const label = KIND_LABEL_EN[r.request.kind] ?? r.request.kind;
    if (r.status === 'same' && r.id && r.name) {
      lines.push(`- ${label} ("${r.request.text}") → RESOLVED id="${r.id}" name="${r.name}" (confidence ${(r.score * 100).toFixed(0)}%). Use this id directly; do not re-search it.`);
    } else if (r.status === 'confirm' && r.candidates.length > 0) {
      lines.push(
        `- ${label} ("${r.request.text}") → AMBIGUOUS candidates: ${r.candidates.map(formatCandidateLine).join('; ')}. For a WRITE: use one id ONLY if details elsewhere in the user message uniquely identify it; otherwise ask ONE concise question in the user's reply language listing these options. Never create a duplicate entity with a similar name. For a READ/report: prefer the strongest candidate and state the assumption briefly, or show the top candidates.`,
      );
    } else {
      const nearby = r.candidates.length > 0
        ? ` Weak partial hints (unverified): ${r.candidates.slice(0, 2).map(formatCandidateLine).join('; ')}.`
        : '';
      lines.push(
        `- ${label} ("${r.request.text}") → NO CONFIDENT MATCH for this exact query (best score ${(r.score * 100).toFixed(0)}%). This is NOT proof that the entity does not exist. Before concluding missing, you MAY do ONE refined lookup via ai.resolve_entities (shorter distinctive fragment, Arabic/Latin transliteration, code/phone/SKU) or the matching search.* tool. If still unmatched, say so honestly in the user's language and ask whether to create it — NEVER create a master record implicitly.${nearby}`,
      );
    }
  }
  return `<entity_resolution>\n${lines.join('\n')}\n</entity_resolution>`;
}

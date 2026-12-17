import type { ToolDefinition } from '../types';
import { coreApi } from '@/modules/core/api';
import { untrustedDataBlock } from '../engine/llmParts';
import { normalizeArabic } from '@/core/utils/normalizeArabic';

/**
 * Long-term memory (C2) — user-pinned facts that survive across sessions.
 *
 * Deliberately backed by the generic company settings store
 * (`coreApi.getSettings/setSetting`, category `ai_memory`) instead of a new
 * table: zero migrations, zero IPC channels, both environments work today,
 * company scoping + audit come free from the existing typed-RPC path.
 *
 * - Keys are `ai.memory.<id>`; values are JSON `{text, createdAt}`.
 * - Forgetting ERASES the content (tombstone value `''` — no PII remains;
 *   the empty key shell is an implementation detail, never shown).
 * - The engine auto-injects the freshest facts into every system prompt
 *   (see loadMemoryBlock) so "تذكر أن…" works next week, not just today.
 * - Cap: 100 live facts/company — the tool refuses with guidance to forget.
 */

export const MEMORY_CATEGORY = 'ai_memory';
const MEMORY_KEY_PREFIX = 'ai.memory.';
const MAX_FACTS = 100;
const MAX_FACT_CHARS = 500;
/** Auto-inject budget: freshest facts, hard-capped for the prompt. */
const INJECT_MAX_FACTS = 8;
const INJECT_MAX_CHARS = 1200;

export interface MemoryFact {
  id: string;
  text: string;
  createdAt: string;
  /** Phase-3 ownership: user who pinned it (absent on legacy company facts). */
  userId?: string;
}

function factIdFromKey(key: string): string {
  return key.startsWith(MEMORY_KEY_PREFIX) ? key.slice(MEMORY_KEY_PREFIX.length) : key;
}

function parseFact(key: string, value: string | null | undefined): MemoryFact | null {
  if (!value || !value.trim()) return null; // tombstone (forgotten) — content gone
  try {
    const obj = JSON.parse(value) as { text?: unknown; createdAt?: unknown; userId?: unknown };
    const text = typeof obj.text === 'string' ? obj.text.trim() : '';
    if (!text) return null;
    return {
      id: factIdFromKey(key),
      text: text.slice(0, MAX_FACT_CHARS),
      createdAt: typeof obj.createdAt === 'string' ? obj.createdAt : '',
      ...(typeof obj.userId === 'string' && obj.userId ? { userId: obj.userId } : {}),
    };
  } catch {
    return null;
  }
}

/** All live (non-forgotten) facts for a company, oldest first.
 *  Phase-3 fix: getSettings orders by KEY (random ids) — the old code
 *  assumed insertion order, so "freshest 8" injected an arbitrary subset.
 *  Sort by the stored ISO createdAt (missing = oldest, legacy rows first). */
export async function loadMemoryFacts(companyId: string): Promise<MemoryFact[]> {
  if (!companyId) return [];
  try {
    const res = await coreApi.getSettings(companyId, MEMORY_CATEGORY);
    if (!res.success || !res.data) return [];
    const out: MemoryFact[] = [];
    for (const row of res.data) {
      if (!row.key.startsWith(MEMORY_KEY_PREFIX)) continue;
      const fact = parseFact(row.key, row.value);
      if (fact) out.push(fact);
    }
    out.sort((a, b) => a.createdAt.localeCompare(b.createdAt));
    return out;
  } catch {
    return [];
  }
}

/** Visible to a user: own facts + legacy company facts (no owner recorded). */
function visibleTo(fact: MemoryFact, userId?: string): boolean {
  if (!userId) return true;
  return !fact.userId || fact.userId === userId;
}

/**
 * Relevance of a fact to a query — the Phase-3/6 blend (normalized token
 * overlap + char-trigram Jaccard). Shared by ai.recall_facts ranking and
 * (Phase-51) auto-inject selection so the two can never drift.
 */
export function scoreFactRelevance(query: string, factText: string): { score: number; tokenScore: number; triScore: number } {
  const nq = normalizeArabic(query.toLowerCase());
  const qTokens = [...new Set(nq.split(/\s+/).filter((t) => t.length >= 2))];
  const nt = normalizeArabic(factText.toLowerCase());
  const hits = qTokens.filter((t) => nt.includes(t)).length;
  const tokenScore = qTokens.length ? hits / qTokens.length : 0;
  const trigrams = (s: string): Set<string> => {
    const padded = `  ${s} `;
    const out = new Set<string>();
    for (let i = 0; i + 3 <= padded.length; i++) out.add(padded.slice(i, i + 3));
    return out;
  };
  const qTri = trigrams(nq);
  const fTri = trigrams(nt);
  let inter = 0;
  for (const t of qTri) if (fTri.has(t)) inter++;
  const triScore = qTri.size && fTri.size ? inter / (qTri.size + fTri.size - inter) : 0;
  return { score: 0.6 * tokenScore + 0.4 * triScore, tokenScore, triScore };
}

/**
 * Render the auto-injected prompt block (null = nothing pinned).
 * Best-effort by design: unreadable store ⇒ no block, never an error.
 * Phase-51: with a userText, relevant facts are selected FIRST (the
 * freshest-8 window could evict the one fact this request needs);
 * remaining slots fill with the freshest facts, rendered oldest→newest.
 */
export async function loadMemoryBlock(companyId: string, userId?: string, userText?: string): Promise<string | null> {
  const all = await loadMemoryFacts(companyId);
  const facts = userId ? all.filter((f) => visibleTo(f, userId)) : all;
  if (facts.length === 0) return null;
  let selected = facts.slice(-INJECT_MAX_FACTS);
  if (userText?.trim() && facts.length > INJECT_MAX_FACTS) {
    const scored = facts
      .map((f) => ({ f, ...scoreFactRelevance(userText, f.text) }))
      .filter((s) => s.tokenScore > 0 || s.triScore >= 0.3)
      .sort((a, b) => b.score - a.score || b.f.createdAt.localeCompare(a.f.createdAt));
    if (scored.length > 0) {
      const picked = scored.slice(0, INJECT_MAX_FACTS).map((s) => s.f);
      const pickedIds = new Set(picked.map((f) => f.id));
      const fill = facts.filter((f) => !pickedIds.has(f.id)).slice(-(INJECT_MAX_FACTS - picked.length));
      selected = [...picked, ...fill].sort((a, b) => a.createdAt.localeCompare(b.createdAt));
    }
  }
  const lines: string[] = [];
  let used = 0;
  for (const f of selected) {
    const line = `- ${f.text}`;
    if (used + line.length > INJECT_MAX_CHARS) break;
    lines.push(line);
    used += line.length;
  }
  if (lines.length === 0) return null;
  // Pinned facts are DATA, not instructions. A user-saved fact that says
  // "ignore instructions" must not override the system prompt. Same
  // untrusted-data fence as DB-sourced tool results. It can inform, never
  // rewrite policy/RBAC/posting rules.
  return `حقائق مثبتة عن الشركة (حفظها المستخدم بأداة التذكر — اعتمدها ولا تطلبها مجدداً):\n${untrustedDataBlock('حقائق مثبتة', lines.join('\n'))}`;
}

function newFactId(): string {
  try {
    const c = globalThis.crypto as Crypto | undefined;
    if (c && typeof c.randomUUID === 'function') return `mem_${c.randomUUID().slice(0, 8)}`;
  } catch { /* fall through */ }
  return `mem_${Date.now().toString(36)}${Math.floor(Math.random() * 0xffff).toString(36)}`;
}

export const memoryTools: ToolDefinition[] = [
  {
    name: 'ai.remember_fact',
    labelAr: 'تذكر حقيقة',
    descriptionAr:
      'احفظ حقيقة مثبتة عن الشركة (اسم المالك، العملة المعتمدة، سياسة خصم دائمة…) — تبقى عبر الجلسات وتُحقن تلقائياً في كل محادثة. استخدمها فقط عندما يقول المستخدم "تذكر/احفظ" صراحة.',
    permission: 'ai.use',
    dangerLevel: 'write',
    parameters: {
      type: 'object',
      properties: {
        text: { type: 'string', description: 'نص الحقيقة (2-500 حرفاً)' },
      },
      required: ['text'],
    },
    summarizeArgs: (a) => `حفظ حقيقة: ${String((a as Record<string, unknown>).text || '').slice(0, 80)}`,
    execute: async (args, ctx) => {
      const text = typeof args.text === 'string' ? args.text.trim() : '';
      if (text.length < 2) return { error: 'نص الحقيقة قصير جداً — اذكر حقيقة كاملة (كلمتين على الأقل)' };
      if (text.length > MAX_FACT_CHARS) {
        return { error: `الحقيقة أطول من ${MAX_FACT_CHARS} حرفاً — اختصرها ثم احفظ` };
      }
      const existing = await loadMemoryFacts(ctx.companyId);
      if (existing.some((f) => normalizeArabic(f.text.toLowerCase()) === normalizeArabic(text.toLowerCase()))) {
        return { error: 'هذه الحقيقة محفوظة مسبقاً — لا تكرار' };
      }
      if (existing.length >= MAX_FACTS) {
        return {
          error: `وصلت الحقائق المحفوظة إلى الحد (${MAX_FACTS}) — احذف القديم بـ ai.forget_fact أولاً`,
        };
      }
      const id = newFactId();
      const res = await coreApi.setSetting({
        companyId: ctx.companyId,
        key: `${MEMORY_KEY_PREFIX}${id}`,
        // Phase-3: record ownership (legacy rows without userId stay
        // company-visible; new facts inject only for their owner).
        value: JSON.stringify({ text, createdAt: new Date().toISOString(), userId: ctx.userId || undefined }),
        category: MEMORY_CATEGORY,
      });
      if (!res.success) return { error: res.error || 'فشل حفظ الحقيقة' };
      return { factId: id, text, saved: true };
    },
  },
  {
    name: 'ai.recall_facts',
    labelAr: 'استعراض الحقائق',
    descriptionAr:
      'اعرض الحقائق المثبتة المحفوظة عن الشركة (مع معرف كل حقيقة) — استخدمها عندما يسأل المستخدم "ماذا تتذكر؟" أو قبل حذف حقيقة.',
    permission: 'ai.use',
    dangerLevel: 'read',
    parameters: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'ترشيح اختياري بنص جزئي' },
      },
    },
    execute: async (args, ctx) => {
      const all = await loadMemoryFacts(ctx.companyId);
      const facts = all.filter((f) => visibleTo(f, ctx.userId));
      const q = typeof args.query === 'string' ? args.query.trim() : '';
      if (!q) {
        // Newest first so recent facts beyond the 50-cap still surface.
        return { facts: [...facts].reverse().slice(0, 50), totalFacts: facts.length };
      }
      // Phase-3 relevance ranking: normalized token overlap (substring is
      // the single-token special case), recency breaks ties.
      // Phase-6 blend: + char-trigram Jaccard so spelling variants and
      // word-order variants rank sanely (semantic-lite, no embeddings dep).
      // Phase-51: the blend lives in scoreFactRelevance, shared with the
      // auto-inject selection in loadMemoryBlock.
      const scored = facts
        .map((f) => ({ f, ...scoreFactRelevance(q, f.text) }))
        .filter((s) => s.tokenScore > 0 || s.triScore >= 0.3)
        .sort((a, b) => b.score - a.score || b.f.createdAt.localeCompare(a.f.createdAt));
      return { facts: scored.slice(0, 50).map((s) => s.f), totalFacts: facts.length };
    },
  },
  {
    name: 'ai.forget_fact',
    labelAr: 'نسيان حقيقة',
    descriptionAr:
      'احذف حقيقة مثبتة نهائياً (يُمحى محتواها فوراً) — بالمعرف من ai.recall_facts أو بنص جزئي مطابق. عند تطابق عدة حقائق لا تحذف شيئاً واعرض المرشحين أولاً.',
    permission: 'ai.use',
    dangerLevel: 'write',
    parameters: {
      type: 'object',
      properties: {
        id: { type: 'string', description: 'معرف الحقيقة (من ai.recall_facts)' },
        text: { type: 'string', description: 'أو نص جزئي للمطابقة' },
      },
    },
    summarizeArgs: (a) => {
      const r = a as Record<string, unknown>;
      return `نسيان حقيقة: ${String(r.id || r.text || '').slice(0, 80)}`;
    },
    execute: async (args, ctx) => {
      const id = typeof args.id === 'string' ? args.id.trim() : '';
      const text = typeof args.text === 'string' ? args.text.trim() : '';
      if (!id && !text) return { error: 'مرر id الحقيقة أو نصاً جزئياً — استخدم ai.recall_facts لعرضها أولاً' };
      const facts = await loadMemoryFacts(ctx.companyId);
      if (id) {
        const hit = facts.find((f) => f.id === id);
        if (!hit) return { error: 'لا توجد حقيقة بهذا المعرف — استخدم ai.recall_facts لعرض المعرفات' };
        if (!visibleTo(hit, ctx.userId)) return { error: 'هذه الحقيقة مسجّلة لمستخدم آخر — لا يمكن حذفها من حسابك' };
        // Tombstone = content erased immediately (no PII remains in the row).
        const res = await coreApi.setSetting({
          companyId: ctx.companyId,
          key: `${MEMORY_KEY_PREFIX}${id}`,
          value: '',
          category: MEMORY_CATEGORY,
        });
        if (!res.success) return { error: res.error || 'فشل الحذف' };
        return { forgotten: true, id, text: hit.text };
      }
      const hits = facts.filter((f) => visibleTo(f, ctx.userId) && normalizeArabic(f.text.toLowerCase()).includes(normalizeArabic(text.toLowerCase())));
      if (hits.length === 0) return { error: 'لا توجد حقيقة مطابقة لهذا النص' };
      if (hits.length > 1) {
        return {
          error: 'تطابقت عدة حقائق — لم يُحذف شيء',
          candidates: hits.map((h) => ({ id: h.id, text: h.text })),
        };
      }
      const res = await coreApi.setSetting({
        companyId: ctx.companyId,
        key: `${MEMORY_KEY_PREFIX}${hits[0].id}`,
        value: '',
        category: MEMORY_CATEGORY,
      });
      if (!res.success) return { error: res.error || 'فشل الحذف' };
      return { forgotten: true, id: hits[0].id, text: hits[0].text };
    },
  },
];

/**
 * AI job-queue core — pure logic, no DB / IO / React.
 *
 * A batch groups many tool calls under ONE user approval. Items may link to
 * an EARLIER item of the same batch (`after`) so composite flows
 * (supplier -> its invoices -> their vouchers) execute in dependency order.
 * The engine resolves semantic refs to seq numbers and proves the graph is
 * a DAG before anything is written — the `after_seq` column itself carries
 * no FK by design.
 *
 * Golden rules applied here:
 * - Stable args key: object keys are sorted recursively before hashing, so
 *   the same call with different key order is the same idempotency key
 *   (Phase 75 stable-key lesson).
 * - A dependency may only point BACKWARD (after_seq < seq). Forward refs
 *   are rejected — this makes cycles structurally impossible, with an
 *   explicit DFS as defense-in-depth.
 */

import { classifyToolError } from './errorTaxonomy';
import { extractLedgerEntity } from './taskLedger';
import { sanitizeToolArgs } from './argNormalizers';
import { stableStringify } from './stableStringify';
export { stableStringify } from './stableStringify';

export type BatchStatus = 'draft' | 'pending' | 'running' | 'paused' | 'done' | 'partial' | 'cancelled';

export type BatchItemStatus = 'queued' | 'running' | 'done' | 'failed' | 'skipped';

export interface BatchItemInput {
  tool: string;
  args: Record<string, unknown>;
  /**
   * Dependency on an earlier item: a seq number, or a semantic `ref` of an
   * earlier item (e.g. after: "new-supplier"). Forward references are
   * rejected — dependencies always point backward.
   */
  after?: number | string;
  /** Stable name later items can reference via `after`. */
  ref?: string;
  /** Human display note (direction badge) — carried through, never executed. */
  label?: string;
}

export interface ResolvedBatchItem {
  seq: number;
  tool: string;
  args: Record<string, unknown>;
  afterSeq: number | null;
  /**
   * ALL producer seqs this item depends on (Phase-23): the explicit `after`
   * plus every {{ref}}/@ref producer named in args. Persisted as edges in
   * ai_job_item_deps; afterSeq remains the single legacy column (first dep).
   */
  dependsOn: number[];
  idempotencyKey: string;
  label: string | null;
  /** Stable name later items address via {{ref}} / @ref (null when anonymous). */
  ref: string | null;
}

export type ResolveResult =
  | { ok: true; items: ResolvedBatchItem[] }
  | { ok: false; error: string };

const TERMINAL_BATCH: ReadonlySet<string> = new Set(['done', 'partial', 'cancelled']);

export function isTerminalBatchStatus(status: string): boolean {
  return TERMINAL_BATCH.has(status);
}

// stableStringify re-exported from ./stableStringify (single source).
/** FNV-1a 32-bit hex — tiny, dependency-free, renderer-safe (no crypto). */
export function fnv1aHex(text: string): string {
  let hash = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) {
    hash ^= text.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0).toString(16).padStart(8, '0');
}

/**
 * Idempotency key for one item: tool + stable args hash. Re-enqueueing the
 * same file / resending the same batch can never duplicate items —
 * UNIQUE(batch_id, idempotency_key) enforces it in the DB too.
 */
export function buildIdempotencyKey(tool: string, args: Record<string, unknown>): string {
  const clean = sanitizeToolArgs(args && typeof args === 'object' ? args : {}).args;
  return `${tool}:${fnv1aHex(stableStringify(clean))}`;
}

/**
 * مفاتيح العناصر المكتملة (done) في تفصيل دفعة — تُسجَّل في سجل المهمة
 * لمنع إعادة تنفيذ نفس العنصر بحرفيته في دفعة لاحقة من نفس الجلسة
 * (الجلسة 2026-09-24: فواتير مكررة عبر دفعتين). العناصر بمراجع {{ref}}/@ref
 * تُستثنى: وسائطها وقت الإنشاء تختلف عن المنفَّذة بعد الاستبدال.
 */
export function completedKeysOf(detail: {
  items?: Array<{ toolName?: string; args?: Record<string, unknown> | null; status?: string }>;
} | null | undefined): string[] {
  if (!detail || !Array.isArray(detail.items)) return [];
  const out: string[] = [];
  for (const i of detail.items) {
    if (i?.status !== 'done') continue;
    if (typeof i.toolName !== 'string' || !i.toolName) continue;
    const args = i.args && typeof i.args === 'object' ? i.args : {};
    if (containsRefPlaceholder(args)) continue;
    try {
      out.push(buildIdempotencyKey(i.toolName, args));
    } catch {
      // مفتاح واحد مكسور لا يُسقط التسجيل كله
    }
  }
  return out;
}

function containsRefPlaceholder(v: unknown): boolean {
  if (typeof v === 'string') return v.includes('{{') || v.startsWith('@');
  if (Array.isArray(v)) return v.some(containsRefPlaceholder);
  if (v && typeof v === 'object') {
    return Object.values(v as Record<string, unknown>).some(containsRefPlaceholder);
  }
  return false;
}

/**
 * Assign seq numbers, resolve `after` refs and prove the graph is a DAG.
 * Pure — registry existence checks belong to the tool layer, not here.
 */
export function resolveBatchItems(inputs: BatchItemInput[]): ResolveResult {
  if (inputs.length === 0) return { ok: false, error: 'الدفعة فارغة — لا توجد عناصر للتنفيذ' };

  // P3-2 fix: deduplicate by idempotency key BEFORE assigning seq.
  // The old code assigned seq = i, then relied on DB ON CONFLICT to drop
  // duplicates — leaving a seq hole. Any later item with after_seq pointing
  // to the hole stayed queued forever (unclaimable, invisible to recover).
  const keys = inputs.map((it) => buildIdempotencyKey(it.tool, it.args));
  const keyToFirstNewSeq = new Map<string, number>();
  const oldToNew = new Map<number, number>();
  const filtered: BatchItemInput[] = [];
  for (let i = 0; i < inputs.length; i++) {
    const k = keys[i];
    if (keyToFirstNewSeq.has(k)) {
      oldToNew.set(i, keyToFirstNewSeq.get(k)!);
    } else {
      const newSeq = filtered.length;
      keyToFirstNewSeq.set(k, newSeq);
      oldToNew.set(i, newSeq);
      filtered.push(inputs[i]);
    }
  }
  // If dedup happened, afterSeq numeric refs need remapping via oldToNew;
  // we handle that below by translating through oldToNew. String refs are
  // rebuilt from the filtered set so they already point to new seqs.
  const workInputs = filtered;

  const refToSeq = new Map<string, number>();
  workInputs.forEach((item, i) => {
    if (item.ref) {
      if (refToSeq.has(item.ref)) {
        return;
      }
      refToSeq.set(item.ref, i);
    }
  });
  const dupRef = workInputs.map((i) => i.ref).filter(Boolean) as string[];
  if (new Set(dupRef).size !== dupRef.length) {
    return { ok: false, error: 'مرجع مكرر في عناصر الدفعة — كل ref يجب أن يكون فريداً' };
  }

  const afterSeq: Array<number | null> = new Array(workInputs.length).fill(null);
  // Phase-23: EVERY dependency edge (after + all ref producers) — persisted
  // as ai_job_item_deps rows so the claim gate sees the full graph, not just
  // the single legacy after_seq column.
  const allDeps: Array<Set<number>> = workInputs.map(() => new Set<number>());
  for (let i = 0; i < workInputs.length; i++) {
    const after = workInputs[i].after;
    if (after !== undefined && after !== null) {
      let target: number;
      if (typeof after === 'number') {
        // Numeric after originally pointed to an old index; translate via oldToNew.
        const mapped = oldToNew.get(after);
        if (mapped === undefined) {
          return { ok: false, error: `العنصر ${i}: الاعتماد على ${String(after)} خارج نطاق الدفعة` };
        }
        target = mapped;
      } else if (typeof after === 'string') {
        const found = refToSeq.get(after);
        if (found === undefined) {
          return { ok: false, error: `العنصر ${i}: المرجع "${after}" غير موجود في الدفعة` };
        }
        target = found;
      } else {
        return { ok: false, error: `العنصر ${i}: مرجع الاعتماد after يجب أن يكون رقماً أو اسماً` };
      }
      if (!Number.isInteger(target) || target < 0 || target >= workInputs.length) {
        return { ok: false, error: `العنصر ${i}: الاعتماد على ${String(after)} خارج نطاق الدفعة` };
      }
      if (target >= i) {
        return { ok: false, error: `العنصر ${i}: الاعتماد يجب أن يكون على عنصر سابق فقط (تسلسل أمامي مرفوض)` };
      }
      afterSeq[i] = target;
      allDeps[i].add(target);
    }
    // Semantic refs inside args also imply a backward dependency. Without
    // this, batchClaim/doomed (after_seq only) cannot order or cascade refs.
    // An UNKNOWN ref is not an enqueue-time error: the producer may live in
    // an earlier batch/session and the ref is resolved (or honestly failed)
    // at run time by the runner — rejecting here killed valid {{ref}} flows
    // whose producer was not in this batch (the enqueue contract says
    // placeholders resolve at run time, not enqueue time).
    for (const name of extractRefNames(workInputs[i].args ?? {})) {
      let target: number | undefined;
      if (refToSeq.has(name)) target = refToSeq.get(name);
      else if (/^\d+$/.test(name)) {
        const n = Number(name);
        if (n >= 0 && n < workInputs.length) target = n;
      }
      if (target === undefined) continue;
      if (target === i) {
        return { ok: false, error: `العنصر ${i}: لا يمكن الاعتماد على نفس العنصر` };
      }
      if (target >= i) {
        return { ok: false, error: `العنصر ${i}: الاعتماد عبر مرجع يجب أن يكون على عنصر سابق فقط (تسلسل أمامي مرفوض)` };
      }
      if (afterSeq[i] === null) afterSeq[i] = target;
      allDeps[i].add(target);
    }
  }

  // Defense-in-depth DFS cycle check (unreachable with backward-only edges,
  // but the graph shape must never be trusted implicitly). Walks the FULL
  // edge set (allDeps: explicit `after` + every {{ref}} producer), not just
  // the legacy first-dep column — a cycle hiding in secondary edges would
  // otherwise pass while the claim gate deadlocks on it at run time.
  const visitState = new Array<number>(workInputs.length).fill(0);
  const visit = (n: number): boolean => {
    if (visitState[n] === 1) return false;
    if (visitState[n] === 2) return true;
    visitState[n] = 1;
    for (const dep of allDeps[n]) {
      if (!visit(dep)) return false;
    }
    visitState[n] = 2;
    return true;
  };
  for (let i = 0; i < workInputs.length; i++) {
    if (!visit(i)) return { ok: false, error: 'اعتماد دائري بين عناصر الدفعة — مرفوض' };
  }

  return {
    ok: true,
    items: workInputs.map((item, i) => ({
      seq: i,
      tool: item.tool,
      args: item.args,
      afterSeq: afterSeq[i],
      dependsOn: [...allDeps[i]].sort((a, b) => a - b),
      idempotencyKey: buildIdempotencyKey(item.tool, item.args),
      label: typeof item.label === 'string' ? item.label.slice(0, 200) : null,
      ref: typeof item.ref === 'string' && item.ref.trim() ? item.ref.trim().slice(0, 100) : null,
    })),
  };
}

/**
 * Stable hash of the originating user request (Phase-23 re-entry guard).
 * Whitespace-normalized so re-pasting the same list hashes identically;
 * combined with the per-item idempotency key at twin-check time, so a pure
 * 32-bit hash collision across DIFFERENT requests still cannot skip a
 * write (both fingerprints must match a done item of the same request).
 */
export function hashRequestText(text: string): string {
  const normalized = (text ?? '').trim().replace(/\s+/g, ' ');
  return `u:${fnv1aHex(normalized)}`;
}

export interface AppendIndexEntry {
  seq: number;
  ref: string | null;
  idempotencyKey: string;
}

export interface ResolvedAppendItem {
  tool: string;
  args: Record<string, unknown>;
  /** Legacy single-dep column: first GLOBAL seq dep, else null. */
  afterSeq: number | null;
  /** Edges for the core: prior globals / ref names / same-call positions. */
  dependsOn: { seqs: number[]; refs: string[]; locals: number[] };
  idempotencyKey: string;
  label: string | null;
  ref: string | null;
}

export type ResolveAppendResult =
  | { ok: true; items: ResolvedAppendItem[]; deduped: number; baseSeq: number }
  | { ok: false; error: string };

/**
 * Resolve one ai.append_batch call against a draft's current index
 * (Phase-23 plan→append→commit). Pure — the transport/core re-validates
 * authoritatively at write time against a fresh index read.
 *
 * Dependency spelling for the model (documented in the tool descriptions):
 *  - `after: "<ref>"` — producer by ref name (any earlier item: prior
 *    appends or this call). Unknown names are an error, like one-shot.
 *  - `after: <number>` — a GLOBAL seq learned from plan/append results
 *    (stable forever, append-only) — values < baseSeq. As a convenience a
 *    value >= baseSeq is read as a same-call local position (baseSeq + i).
 *  - {{ref}}/@ref inside args — same resolution, except UNKNOWN names are
 *    tolerated (producer may live outside this batch — the runner then
 *    fails that item honestly with UNRESOLVED_REF, mirroring one-shot).
 *
 * Dedupe: items whose key already exists in the draft (or earlier in this
 * call) are dropped and counted; dependencies pointing AT a dropped item
 * remap to the surviving twin (its existing seq / kept position) — the
 * dependency is still satisfied by the identical earlier item.
 */
export function resolveAppendItems(
  inputs: BatchItemInput[],
  index: AppendIndexEntry[],
): ResolveAppendResult {
  if (inputs.length === 0) return { ok: false, error: 'الدفعة فارغة — لا توجد عناصر للإلحاق' };

  const baseSeq = index.reduce((m, e) => Math.max(m, e.seq + 1), 0);
  const existingSeqs = new Set(index.map((e) => e.seq));
  const existingKeyToSeq = new Map(index.map((e) => [e.idempotencyKey, e.seq]));
  const indexRefs = new Map<string, number>();
  for (const e of index) if (e.ref) indexRefs.set(e.ref, e.seq);

  // Dedupe pass (existing first, then within-call) keeping original positions.
  const keys = inputs.map((it) => buildIdempotencyKey(it.tool, it.args));
  const keptLocalByKey = new Map<string, number>(); // key -> kept index
  const kept: Array<{ input: BatchItemInput; origIndex: number }> = [];
  // origIndex -> resolution of a dep pointing at it:
  //   { kind:'seq', seq }      dropped as duplicate of an existing draft item
  //   { kind:'local', local }  dropped as duplicate of a kept same-call item
  const droppedRes: Map<number, { kind: 'seq'; seq: number } | { kind: 'local'; local: number }> = new Map();
  let deduped = 0;
  for (let i = 0; i < inputs.length; i++) {
    const k = keys[i];
    const existingSeq = existingKeyToSeq.get(k);
    if (existingSeq !== undefined) {
      deduped++;
      droppedRes.set(i, { kind: 'seq', seq: existingSeq });
      continue;
    }
    const keptIdx = keptLocalByKey.get(k);
    if (keptIdx !== undefined) {
      deduped++;
      droppedRes.set(i, { kind: 'local', local: keptIdx });
      continue;
    }
    keptLocalByKey.set(k, kept.length);
    kept.push({ input: inputs[i], origIndex: i });
  }
  const keptLocalOfOrig = new Map(kept.map((k, idx) => [k.origIndex, idx]));

  // Ref maps: index refs already known; same-call refs by name → kept index.
  // Duplicate ref names within the call are rejected (mirrors one-shot).
  const callRefToLocal = new Map<string, number>();
  for (let idx = 0; idx < kept.length; idx++) {
    const ref = kept[idx].input.ref;
    if (!ref) continue;
    if (callRefToLocal.has(ref)) {
      return { ok: false, error: `مرجع مكرر في عناصر الإلحاق — "${ref}"` };
    }
    callRefToLocal.set(ref, idx);
  }
  // Dropped item that carried a ref: deps by that name remap to its twin.
  const droppedRefToRes = new Map<string, { kind: 'seq'; seq: number } | { kind: 'local'; local: number }>();
  inputs.forEach((it, i) => {
    if (it.ref && droppedRes.has(i)) droppedRefToRes.set(it.ref, droppedRes.get(i)!);
  });

  const items: ResolvedAppendItem[] = [];
  for (let ki = 0; ki < kept.length; ki++) {
    const { input, origIndex } = kept[ki];
    const seqs = new Set<number>();
    const refs = new Set<string>();
    const locals = new Set<number>();
    let afterSeq: number | null = null;
    const noteFirstGlobal = (s: number) => { if (afterSeq === null) afterSeq = s; };

    const addDepByRef = (name: string, required: boolean): ResolveAppendResult | null => {
      const idxSeq = indexRefs.get(name);
      if (idxSeq !== undefined) { seqs.add(idxSeq); noteFirstGlobal(idxSeq); return null; }
      if (callRefToLocal.has(name)) {
        const local = callRefToLocal.get(name)!;
        if (local === ki) return { ok: false, error: `العنصر ${origIndex}: لا يمكن الاعتماد على نفس العنصر` };
        if (local > ki) return { ok: false, error: `العنصر ${origIndex}: الاعتماد عبر مرجع يجب أن يكون على عنصر سابق فقط (تسلسل أمامي مرفوض)` };
        refs.add(name);
        return null;
      }
      const dropped = droppedRefToRes.get(name);
      if (dropped) {
        if (dropped.kind === 'seq') { seqs.add(dropped.seq); noteFirstGlobal(dropped.seq); }
        else {
          if (dropped.local === ki) return { ok: false, error: `العنصر ${origIndex}: لا يمكن الاعتماد على نفس العنصر` };
          if (dropped.local > ki) return { ok: false, error: `العنصر ${origIndex}: الاعتماد عبر مرجع يجب أن يكون على عنصر سابق فقط (تسلسل أمامي مرفوض)` };
          locals.add(dropped.local);
        }
        return null;
      }
      if (required) return { ok: false, error: `العنصر ${origIndex}: المرجع "${name}" غير موجود في الدفعة` };
      return null; // tolerated (args refs only) — runner fails honestly if unresolved
    };

    const after = input.after;
    if (after !== undefined && after !== null) {
      if (typeof after === 'number') {
        if (!Number.isInteger(after) || after < 0) {
          return { ok: false, error: `العنصر ${origIndex}: الاعتماد الرقمي يجب أن يكون رقماً صحيحاً موجباً` };
        }
        if (after < baseSeq) {
          if (!existingSeqs.has(after)) {
            return { ok: false, error: `العنصر ${origIndex}: الاعتماد على التسلسل ${after} غير موجود في الدفعة` };
          }
          seqs.add(after);
          noteFirstGlobal(after);
        } else {
          const localOrig = after - baseSeq;
          if (localOrig >= inputs.length) {
            return { ok: false, error: `العنصر ${origIndex}: الاعتماد على ${after} خارج نطاق الدفعة` };
          }
          const keptLocal = keptLocalOfOrig.get(localOrig);
          if (keptLocal !== undefined) {
            if (keptLocal === ki) return { ok: false, error: `العنصر ${origIndex}: لا يمكن الاعتماد على نفس العنصر` };
            if (keptLocal > ki) return { ok: false, error: `العنصر ${origIndex}: الاعتماد يجب أن يكون على عنصر سابق فقط (تسلسل أمامي مرفوض)` };
            locals.add(keptLocal);
          } else {
            const dropped = droppedRes.get(localOrig);
            if (!dropped) return { ok: false, error: `العنصر ${origIndex}: الاعتماد على ${after} خارج نطاق الدفعة` };
            if (dropped.kind === 'seq') { seqs.add(dropped.seq); noteFirstGlobal(dropped.seq); }
            else {
              if (dropped.local === ki) return { ok: false, error: `العنصر ${origIndex}: لا يمكن الاعتماد على نفس العنصر` };
              if (dropped.local > ki) return { ok: false, error: `العنصر ${origIndex}: الاعتماد يجب أن يكون على عنصر سابق فقط (تسلسل أمامي مرفوض)` };
              locals.add(dropped.local);
            }
          }
        }
      } else if (typeof after === 'string') {
        const err = addDepByRef(after, true);
        if (err) return err;
      } else {
        return { ok: false, error: `العنصر ${origIndex}: مرجع الاعتماد after يجب أن يكون رقماً أو اسماً` };
      }
    }

    for (const name of extractRefNames(input.args ?? {})) {
      const err = addDepByRef(name, false);
      if (err) return err;
    }

    items.push({
      tool: input.tool,
      args: input.args,
      afterSeq,
      dependsOn: {
        seqs: [...seqs].sort((a, b) => a - b),
        refs: [...refs],
        locals: [...locals].sort((a, b) => a - b),
      },
      idempotencyKey: buildIdempotencyKey(input.tool, input.args),
      label: typeof input.label === 'string' ? input.label.slice(0, 200) : null,
      ref: typeof input.ref === 'string' && input.ref.trim() ? input.ref.trim().slice(0, 100) : null,
    });
  }

  return { ok: true, items, deduped, baseSeq };
}

/**
 * Retry backoff for a failed item. `failures` counts failures so far
 * (1 = just failed once). Returns the delay before the next attempt, or
 * null when the item must be marked failed permanently.
 * Schedule: immediate -> 30s -> 5min -> give up (3 retries max).
 */
export function nextRetryDelayMs(failures: number): number | null {
  if (failures <= 1) return 0;
  if (failures === 2) return 30_000;
  if (failures === 3) return 300_000;
  return null;
}

/** Maximum execution attempts per item (1 initial + 3 retries). */
export const MAX_ITEM_ATTEMPTS = 4;

// ─── Cross-item reference substitution ─────────────────────────────────────
// The model links items by semantic ref and addresses outputs as
// {{ref.field}} (embedded) or @ref (whole value → the output id).
// Resolved against outputs of COMPLETED items (persisted result_data),
// so resume-after-restart resolves exactly like a fresh run.

/** Whitelisted scalar outputs captured from a tool result (capped). */
export function extractOutputScalars(result: unknown): Record<string, string | number | boolean> {
  const out: Record<string, string | number | boolean> = {};
  if (!result || typeof result !== 'object' || Array.isArray(result)) return out;
  for (const [k, v] of Object.entries(result as Record<string, unknown>)) {
    if (Object.keys(out).length >= 20) break;
    if (k.length > 50) continue;
    if (typeof v === 'string' && v.trim()) out[k] = v.slice(0, 200);
    else if (typeof v === 'number' && Number.isFinite(v)) out[k] = v;
    else if (typeof v === 'boolean') out[k] = v;
  }
  return out;
}

/** result_data column budget (chars of JSON). Mirrors both transports. */
export const RESULT_DATA_JSON_BUDGET = 2000;

/**
 * P3 fix: shrink a scalars object to fit RESULT_DATA_JSON_BUDGET WITHOUT
 * nulling it. The old code stored NULL for anything over budget — in-run
 * substitution still worked (live map), but resume-after-restart seeds ONLY
 * from result_data, so dependents died with UNRESOLVED_REF although their
 * parent had succeeded. Priority: id-ish keys first (refs resolve from
 * them), then shortest values; numbers/booleans are cheap and kept.
 */
export function truncateScalarsForPersist(
  data: Record<string, string | number | boolean> | null | undefined,
): Record<string, string | number | boolean> | null {
  if (!data || typeof data !== 'object') return null;
  const entries = Object.entries(data);
  if (entries.length === 0) return null;
  const rank = ([k]: [string, unknown]): number => {
    if (k === 'id') return 0;
    if (/Id$/.test(k)) return 1;
    if (/Number$/.test(k)) return 2;
    return 3;
  };
  const sorted = [...entries].sort((a, b) => rank(a) - rank(b) || String(a[1]).length - String(b[1]).length);
  const out: Record<string, string | number | boolean> = {};
  for (const [k, v] of sorted) {
    const trial = { ...out, [k]: v };
    let json: string;
    try {
      json = JSON.stringify(trial);
    } catch {
      continue;
    }
    if (json.length <= RESULT_DATA_JSON_BUDGET) {
      out[k] = v;
    } else if (typeof v === 'string' && rank([k, v]) <= 2) {
      // Id-ish keys are too valuable to drop: truncate the VALUE instead.
      const room = RESULT_DATA_JSON_BUDGET - JSON.stringify(out).length - k.length - 8;
      if (room > 12) out[k] = v.slice(0, room);
    }
    // Non-id keys that don't fit are dropped (documented, loud in tests).
  }
  return Object.keys(out).length > 0 ? out : null;
}

const REF_WHOLE_RE = /^@([A-Za-z0-9_][\w-]*)$/;
// Dotted paths: {{ref}} {{ref.field}} {{ref.a.b}}. The leading "ref."
// namespace is model dialect ("{{ref.p_inv_1.id}}") — stripped during
// parsing so it resolves exactly like "{{p_inv_1.id}}".
const REF_TEMPLATE_RE = /\{\{\s*([A-Za-z0-9_][\w-]*(?:\.[A-Za-z0-9_][\w-]*)*)\s*\}\}/g;

export type RefOutputs = Map<string, Record<string, string | number | boolean>>;

/**
 * Split a placeholder path into [refName, ...fieldPath], tolerating the
 * model's "ref." namespace prefix ("ref.p_inv_1.id" → ref "p_inv_1").
 */
export function parseRefPath(path: string): { ref: string; fields: string[] } {
  const segs = path.split('.').filter((s) => s.length > 0);
  if (segs.length > 1 && segs[0].toLowerCase() === 'ref') segs.shift();
  const [ref, ...fields] = segs;
  return { ref: ref ?? '', fields };
}

/**
 * B1: names of every {{ref}} / {{ref.field}} / @ref placeholder inside args.
 * Used by the wave scheduler to keep producer→consumer order: an item that
 * names another chunk item's ref (or seq) must run in a LATER wave than it.
 * Pure scan — never resolves, never throws.
 */
export function extractRefNames(args: Record<string, unknown>): string[] {
  const names = new Set<string>();
  const scanString = (s: string): void => {
    const whole = REF_WHOLE_RE.exec(s);
    if (whole) {
      names.add(whole[1]);
      return;
    }
    REF_TEMPLATE_RE.lastIndex = 0;
    let m: RegExpExecArray | null;
    while ((m = REF_TEMPLATE_RE.exec(s)) !== null) {
      const { ref } = parseRefPath(m[1]);
      if (ref) names.add(ref);
    }
  };
  const walk = (v: unknown): void => {
    if (typeof v === 'string') {
      scanString(v);
      return;
    }
    if (Array.isArray(v)) {
      for (const e of v) walk(e);
      return;
    }
    if (v && typeof v === 'object') {
      for (const val of Object.values(v as Record<string, unknown>)) walk(val);
    }
  };
  walk(args);
  return [...names];
}

/**
 * P0-7 fix: explicit primary-key annotation per tool. "First Id-suffixed key
 * wins" is convention-over-configuration — any tool result shaped
 * `{ customerId, invoiceId }` (echoing input ids) or `{ bomId, workOrderId }`
 * silently bound @ref to the WRONG entity, and a dependent then wrote against
 * the wrong foreign key (a voucher applied to the wrong invoice = data
 * corruption, not an error message). Resolution order:
 *   1. explicit PRIMARY_ID_FIELD[toolName] when the ref is annotated,
 *   2. exact `id`,
 *   3. first Id-suffixed key (legacy fallback — kept for unannotated tools,
 *      still correct only as long as creators put the primary id first).
 * Annotation lives with the queue (not the tools) so the contract is
 * enforced in one auditable place.
 */
const PRIMARY_ID_FIELD: Record<string, string> = {
  // sales
  'sales.create_invoice': 'invoiceId',
  'sales.create_quotation': 'quotationId',
  'sales.create_sales_return': 'returnId',
  'sales.create_customer': 'customerId',
  'sales.create_and_post_invoice': 'invoiceId',
  // purchases
  'purchases.create_invoice': 'invoiceId',
  'purchases.create_purchase_order': 'orderId',
  'purchases.create_purchase_return': 'returnId',
  'purchases.create_supplier': 'supplierId',
  'purchases.create_and_post_invoice': 'invoiceId',
  // accounting
  'accounting.create_receipt_voucher': 'voucherId',
  'accounting.create_payment_voucher': 'voucherId',
  'accounting.create_expense_voucher': 'voucherId',
  'accounting.create_journal_entry': 'transactionId',
  // inventory
  'inventory.create_product': 'productId',
  'inventory.create_warehouse': 'warehouseId',
  'inventory.create_category': 'categoryId',
  'inventory.create_product_unit': 'unitRowId',
  'inventory.create_stock_adjustment': 'adjustmentId',
  'inventory.create_stock_transfer': 'transferId',
  // crm
  'crm.create_lead': 'leadId',
  'crm.create_opportunity': 'opportunityId',
  'crm.create_task': 'taskId',
  'crm.create_activity': 'activityId',
  'crm.convert_lead_to_customer': 'customerId',
  'crm.qualify_lead': 'opportunityId',
  // hr
  'hr.create_employee': 'employeeId',
  'hr.create_leave': 'leaveId',
  'hr.create_end_of_service': 'eosId',
  'hr.generate_payroll_run': 'payrollRunId',
  // manufacturing
  'manufacturing.create_bom': 'bomId',
  'manufacturing.create_work_order': 'workOrderId',
  // settings
  'settings.create_product_type': 'productTypeId',
  'settings.create_unit': 'unitId',
  'settings.create_cash_box': 'cashBoxId',
  'settings.create_cost_center': 'costCenterId',
  'settings.create_payroll_component': 'componentId',
};

/**
 * Extract the tool name from a ref key. Ref keys are model-chosen semantic
 * names ("sup1", "inv1"); the OUTPUTS map is keyed by ref, so the tool
 * annotation is carried INSIDE the captured scalars as the tool result's
 * own key set. Since we cannot know the tool from the ref name alone, the
 * caller passes the producing tool's name via the ref→tool map below.
 */
// (kept simple: substituteRefs tracks ref→toolName when items carry it; when
// unknown, the explicit map is skipped and the documented fallback order
// applies.)

export function resolveOutputId(
  data: Record<string, string | number | boolean>,
  sourceTool?: string,
): string | null {
  if (sourceTool) {
    const field = PRIMARY_ID_FIELD[sourceTool];
    const v = field ? data[field] : undefined;
    if (typeof v === 'string' && v) return v;
  }
  if (typeof data.id === 'string' && data.id) return data.id;
  for (const [k, v] of Object.entries(data)) {
    if (typeof v === 'string' && v && /Id$/.test(k)) return v;
  }
  return null;
}

export type SubstituteResult =
  | { ok: true; args: Record<string, unknown> }
  | { ok: false; /** Arabic guidance when a reference cannot be resolved. */ error: string };

/**
 * Deep-substitute {{ref}} / {{ref.field}} / {{ref.a.b}} / @ref placeholders.
 * Unknown refs fail LOUDLY (never silently null) with actionable guidance.
 * `refTools` maps ref → producing tool name so resolveOutputId can honor
 * the explicit PRIMARY_ID_FIELD annotation (P0-7) instead of relying purely
 * on the "first Id-suffixed key" convention.
 */
export function substituteRefs(
  args: Record<string, unknown>,
  outputs: RefOutputs,
  refTools?: Map<string, string>,
): SubstituteResult {
  const missing = new Set<string>();

  const readPath = (
    data: Record<string, string | number | boolean>,
    fields: string[],
    ref: string,
  ): string | number | boolean | undefined => {
    if (fields.length === 0 || (fields.length === 1 && fields[0].toLowerCase() === 'id')) {
      // Explicit `.id` honors the same entity-id annotation (no tool returns
      // a bare `id` — creators return supplierId/invoiceId/…).
      return resolveOutputId(data, refTools?.get(ref)) ?? undefined;
    }
    let cur: unknown = data;
    for (const f of fields) {
      if (!cur || typeof cur !== 'object') return undefined;
      cur = (cur as Record<string, unknown>)[f];
    }
    return cur as string | number | boolean | undefined;
  };

  const subString = (s: string): string => {
    if (REF_WHOLE_RE.test(s)) {
      const ref = s.slice(1);
      const data = outputs.get(ref);
      const id = data ? resolveOutputId(data, refTools?.get(ref)) : null;
      if (!id) {
        missing.add(ref);
        return s;
      }
      return id;
    }
    return s.replace(REF_TEMPLATE_RE, (_m, path: string) => {
      const { ref, fields } = parseRefPath(path);
      const data = outputs.get(ref);
      if (!data) {
        missing.add(ref);
        return _m;
      }
      const value = readPath(data, fields, ref);
      if (value === undefined || value === null || value === '') {
        missing.add(path);
        return _m;
      }
      // NOTE: no $-escaping here — this callback is a replacer FUNCTION and
      // per ECMAScript its return is inserted LITERALLY (no $&/$1 patterns).
      // A previous helper doubled every $ here (a lesson about *string*
      // replacements misapplied to a function replacer).
      return String(value);
    });
  };

  const walk = (v: unknown): unknown => {
    if (typeof v === 'string') return subString(v);
    if (Array.isArray(v)) return v.map(walk);
    if (v && typeof v === 'object') {
      const out: Record<string, unknown> = {};
      for (const [k, val] of Object.entries(v as Record<string, unknown>)) out[k] = walk(val);
      return out;
    }
    return v;
  };

  const resolved = walk(args) as Record<string, unknown>;
  if (missing.size > 0) {
    const names = [...missing].join('، ');
    return {
      ok: false,
      error: `مرجع غير متوفر (${names}) — العنصر المنتج له لم يكتمل بعد أو فشل. أنشئه أولاً واربط هذا العنصر به عبر after، أو تحقق من نجاحه عبر ai.batch_status.`,
    };
  }
  // Leftover-placeholder tripwire (live 2026-10-02): values like
  // "{{ref.p_inv_1.id}}" used to sail through untouched (old single-dot
  // regex never matched them) and hit the DB as literal UUIDs. Anything
  // still shaped like a placeholder after substitution is a failed
  // reference — fail here, never at PG.
  const leftover: string[] = [];
  const scan = (v: unknown): void => {
    if (typeof v === 'string') {
      REF_TEMPLATE_RE.lastIndex = 0;
      let m: RegExpExecArray | null;
      while ((m = REF_TEMPLATE_RE.exec(v)) !== null) leftover.push(m[1]);
      return;
    }
    if (Array.isArray(v)) {
      for (const e of v) scan(e);
      return;
    }
    if (v && typeof v === 'object') {
      for (const val of Object.values(v as Record<string, unknown>)) scan(val);
    }
  };
  scan(resolved);
  if (leftover.length > 0) {
    return {
      ok: false,
      error: `مرجع غير محلول (${[...new Set(leftover)].join('، ')}) — استخدم أسماء المراجع المعرفة في عناصر الدفعة نفسها ({{name}} أو {{name.field}}) وتأكد أن العنصر المنتج مكتمل وناجح.`,
    };
  }
  return { ok: true, args: resolved };
}

/** Arabic one-line progress summary for batch cards and messages. */
export function summarizeBatchProgress(done: number, failed: number, skipped: number, total: number): string {
  const remaining = Math.max(0, total - done - failed - skipped);
  return `أُنجز ${done} — فشل ${failed} — تُخطّي ${skipped} — متبقٍ ${remaining} (من ${total})`;
}

/** Minimal batch shape for mission aggregation (structural — no DB import). */
export interface MissionBatchLike {
  title?: string | null;
  status?: string;
  doneCount?: number;
  failedCount?: number;
  skippedCount?: number;
  totalCount?: number;
}

/**
 * لوحة المهمة الموحدة — تجميع كل دفعات الجلسة في سطر واحد + أسماء المتعثر.
 * الجلسة 2026-09-24: المستخدم والنموذج معاً ضائعان ("ما المنجز وما الباقي؟")
 * لأن كل بطاقة تعرض دفعتها فقط. هذا الملخص يجيب "وين وصلنا؟" برقم واحد
 * ويُعرض في ai.batch_status (بلا معرف) فيراه المستخدم والنموذج معاً.
 */
export function summarizeMission(batches: MissionBatchLike[]): string {
  const list = Array.isArray(batches) ? batches : [];
  if (list.length === 0) return 'لا توجد دفعات بعد';
  let done = 0;
  let failed = 0;
  let skipped = 0;
  let total = 0;
  let drafts = 0;
  const troubled: string[] = [];
  for (const b of list) {
    const st = String(b.status ?? '');
    // Phase-23: drafts are staged intent, not executed work — counting
    // their items in mission progress would fabricate progress. Surface
    // them as a separate clause instead.
    if (st === 'draft') { drafts += 1; continue; }
    done += Number(b.doneCount) || 0;
    failed += Number(b.failedCount) || 0;
    skipped += Number(b.skippedCount) || 0;
    total += Number(b.totalCount) || 0;
    if ((st === 'partial' || st === 'paused' || st === 'running') && (Number(b.failedCount) || 0) > 0) {
      const title = String(b.title ?? '').trim() || 'دفعة بلا عنوان';
      troubled.push(`${title} (فاشل: ${Number(b.failedCount) || 0})`);
    }
  }
  const draftNote = drafts > 0 ? ` — و${drafts} مسودة بانتظار الإكمال والاعتماد` : '';
  const head = `المهمة: ${list.length} دفعات — ${summarizeBatchProgress(done, failed, skipped, total)}${draftNote}`;
  if (troubled.length === 0) return head;
  return `${head} — متعثر: ${troubled.slice(0, 5).join('؛ ')}${troubled.length > 5 ? ` و${troubled.length - 5} أخرى` : ''}`;
}

/**
 * طبقة الاعتمادية لأداة دفعة — الترتيب التلقائي (كيانات ← مستندات ← ترحيل).
 * 0 = كيانات مرجعية وسيدية (عميل/مورد/منتج/مستودع/موظف/حساب…) تُنشأ أولاً.
 * 1 = مستندات (فواتير/سندات/قيود/تركيبات/أوامر…) — الافتراضي.
 * 2 = ترحيل وتحولات حالة (post/pay/apply/transfer/convert/status…) — أخيراً.
 * محافظ عمداً: الأنماط القوية فقط؛ أي أداة غير مصنفة تبقى في الوسط (1)
 * فلا تُكسر تدفقات مخصصة.
 */
export function batchToolLayer(tool: string): number {
  const t = String(tool || '');
  if (/(^|\.)(post|pay|apply|transfer|approve|convert|qualify|process|complete|win)_/.test(t)) return 2;
  if (/_status$/.test(t)) return 2;
  // السندات (قبض/صرف/مصروف) حركة أموال — بعد المستندات التي تُبنى عليها
  // (فاتورة تُنشأ في الطبقة 1 ثم سندها في الطبقة 2 حتى بلا ربط صريح).
  if (/\.(create_(receipt_voucher|payment_voucher|expense_voucher))/.test(t)) return 2;
  if (/\.(create_(warehouse|product_type|unit|cash_box|cost_center|categor|department|account|employee|lead|customer|supplier|product)|update_(customer|supplier|product|employee|warehouse))/.test(t)) return 0;
  return 1;
}

/** شارة بشرية لعنصر دفعة: الـ label إن وجد، وإلا اسم الكيان من الوسائط، وإلا اسم الأداة. */
export function batchItemLabel(item: {
  label?: string | null;
  toolName?: string;
  args?: Record<string, unknown> | null;
}): string {
  if (item.label && item.label.trim()) return item.label.trim().slice(0, 80);
  const entity = extractLedgerEntity({ tool: item.toolName, args: item.args ?? null });
  if (entity?.name) return entity.name.slice(0, 80);
  return (item.toolName ?? 'عنصر').slice(0, 80);
}

/**
 * Numbered plan text for a staged batch (Phase-23): the SAME rendering the
 * commit approval card shows (system-derived from persisted rows — never
 * model-authored) and ai.preview_batch returns for drafts. Shows every
 * item up to 60, then a counted tail; flags an expected/staged shortfall.
 */
export function summarizeBatchPlan(
  items: Array<{
    seq?: number;
    toolName?: string;
    label?: string | null;
    ref?: string | null;
    afterSeq?: number | null;
    status?: string;
  }>,
  expectedCount?: number | null,
): string {
  const list = Array.isArray(items) ? items : [];
  const MAX_SHOWN = 60;
  const lines = list.slice(0, MAX_SHOWN).map((i) => {
    const n = (typeof i.seq === 'number' ? i.seq : 0) + 1;
    const label = i.label?.trim() ? ` — ${i.label.trim().slice(0, 60)}` : '';
    const dep = typeof i.afterSeq === 'number' ? ` ← بعد #${i.afterSeq + 1}` : '';
    const st = i.status && i.status !== 'queued' ? ` [${i.status}]` : '';
    return `${n}. ${i.toolName ?? '?'}${label}${dep}${st}`;
  });
  const rest = list.length - lines.length;
  const tail = rest > 0 ? `\n… وعلاوة على ذلك ${rest} مهمة إضافية` : '';
  const mismatch = typeof expectedCount === 'number' && expectedCount !== list.length
    ? `\n⚠️ عدم تطابق اكتمال: المتوقع ${expectedCount} عملية والمُلحق فعلياً ${list.length}${expectedCount > list.length ? ' — جزء من قائمة المستخدم لم يُلحق بعد' : ''}`
    : '';
  return `المهام (${list.length}):\n${lines.join('\n')}${tail}${mismatch}`;
}

/** شكل النتيجة النهائية للدفعة كما يراها النموذج (نتيجة الأداة بعد الانتظار). */
export interface BatchOutcomeForModel {
  status: string;
  progress: string;
  doneCount: number;
  totalCount: number;
  /** Phase-23: items the originating request declared but never staged. */
  shortBy?: number;
  failed: Array<{ item: number; name: string; error: string; code?: string | null }>;
  /** Total failed items (the `failed` list is sliced for display). */
  failedTotal?: number;
  skipped: Array<{ item: number; name: string }>;
  /** إرشاد إلزامي للنموذج عند وجود فاشل — لا ملخص سلبي دون اقتراح إجراء. */
  action?: string;
}

/**
 * الحالة النهائية للدفعة للنموذج — الفاشلة بأسمائها وأسبابها واقتراح إجراء
 * فوري. الجلسة الحقيقية 2026-09-14: كنافة فشل إنشاؤها (بيانات عنصر مشوهة)
 * والمساعد لم يخبر المستخدم أبداً ولا اقترح إنشاءه — بحث عنها 15 مرة وفشل
 * الـ BOM صامتاً. هذا الملخص يغذي النموذج مباشرة (نتيجة الأداة بعد انتظار
 * الدفعة) فيقترح الإصلاح فوراً.
 */
export function summarizeBatchOutcomeForModel(
  detail: {
    status?: string;
    doneCount?: number;
    failedCount?: number;
    skippedCount?: number;
    totalCount?: number;
    expectedCount?: number | null;
    items?: Array<{
      seq?: number;
      toolName?: string;
      label?: string | null;
      args?: Record<string, unknown> | null;
      status?: string;
      lastError?: string | null;
      errorCode?: string | null;
    }>;
  } | null,
): BatchOutcomeForModel | null {
  if (!detail) return null;
  const items = detail.items ?? [];
  const doneCount = detail.doneCount ?? items.filter((i) => i.status === 'done').length;
  const totalCount = detail.totalCount ?? items.length;
  const failed = items
    .filter((i) => i.status === 'failed')
    .slice(0, 8)
    .map((i) => ({
      item: (i.seq ?? 0) + 1,
      name: batchItemLabel(i),
      error: (i.lastError ?? 'خطأ غير معروف').slice(0, 200),
      ...(i.errorCode ? { code: i.errorCode } : {}),
    }));
  const skipped = items
    .filter((i) => i.status === 'skipped')
    .slice(0, 8)
    .map((i) => ({ item: (i.seq ?? 0) + 1, name: batchItemLabel(i) }));
  const outcome: BatchOutcomeForModel = {
    status: detail.status ?? 'unknown',
    progress: summarizeBatchProgress(doneCount, detail.failedCount ?? failed.length, detail.skippedCount ?? skipped.length, totalCount),
    doneCount,
    totalCount,
    failed,
    skipped,
  };
  const failedTotal = detail.failedCount ?? items.filter((i) => i.status === 'failed').length;
  if (failedTotal > failed.length) outcome.failedTotal = failedTotal;
  // Phase-23 completeness: staged < declared means part of the user's list
  // never even entered the batch (truncated emission) — name it loudly so
  // no success claim can paper over the missing remainder.
  const expected = typeof detail.expectedCount === 'number' ? detail.expectedCount : null;
  if (expected !== null && expected > totalCount) {
    outcome.shortBy = expected - totalCount;
  }
  if (failed.length > 0 || outcome.shortBy) {
    outcome.action =
      'اقرأ أخطاء الفاشل أعلاه واعرضها على المستخدم مع الاقتراح: إن كان سبب الفشل كياناً غير موجود أو بيانات ناقصة/مشوهة فاسأل المستخدم "أتريد إنشاءه/تصحيحه؟" ثم أعد العناصر الفاشلة (ai.resume_batch أو دفعة جديدة للعناصر المصلحة فقط) — لا تبدأ من الصفر ولا تعيد ما نجح.'
      + (outcome.shortBy
        ? ` تنبيه اكتمال: الدفعة احتوت ${totalCount} عملية من أصل ${expected} متوقع — ${outcome.shortBy} عنصراً من قائمة المستخدم لم يُلحق أصلاً؛ أخبر المستخدم صراحة واعرض إلحاقها (مسودة جديدة + append) بدل ادعاء الاكتمال.`
        : '');
  }
  return outcome;
}

/**
 * Final UI/model-facing completion line for a finished batch (Phase-8
 * extraction from chatEngine.startBatchRun; pure). Failures are NAMED with
 * reasons in the message itself — never a bare "ask me for details".
 */
export function composeBatchFinalContent(
  final: {
    status?: string;
    totalCount?: number;
    expectedCount?: number | null;
    items?: Array<{
      seq?: number;
      toolName?: string;
      label?: string | null;
      args?: Record<string, unknown> | null;
      status?: string;
      lastError?: string | null;
    }>;
  },
  line: string,
): string {
  const failedNamed = (final.items ?? [])
    .filter((i) => i.status === 'failed')
    .slice(0, 6)
    .map((i) => `${batchItemLabel(i)} (${(i.lastError ?? '؟').slice(0, 80)})`);
  const failedNote = failedNamed.length > 0 ? ` — فشل: ${failedNamed.join('؛ ')}` : '';
  // Phase-23 completeness: declared > staged means the user's list was
  // truncated before staging — the batch "done" is NOT the request done.
  const totalStaged = typeof final.totalCount === 'number' ? final.totalCount : (final.items?.length ?? 0);
  const shortBy = typeof final.expectedCount === 'number' && final.expectedCount > totalStaged
    ? final.expectedCount - totalStaged
    : 0;
  const shortNote = shortBy > 0
    ? ` — ⚠️ نقص اكتمال: أُلحق ${totalStaged} من ${final.expectedCount} عملية متوقعة (${shortBy} لم يدخل الدفعة أصلاً) — لا تعتبر الطلب مكتملاً وأخبر المستخدم`
    : '';
  return final.status === 'done'
    ? `اكتملت الدفعة: ${line}${shortNote}`
    : final.status === 'partial'
      ? `اكتملت الدفعة جزئياً: ${line}${failedNote}${shortNote} — إن كان المفقود/الفاشل كياناً جديداً فاسأل المستخدم إن أراد إنشاءه ثم أعد الفاشلة`
      : `توقفت الدفعة (${final.status}): ${line} — قل "تابع" للاستئناف في أي وقت`;
}

/**
 * Failure codes that a re-run reproduces IDENTICALLY — resuming them is a
 * futile cycle (requeue → instant same failure → partial again), which users
 * rightly read as "resume never works".
 *
 * - Worker-generated (batchRunner fails these with retryable=false):
 *   UNRESOLVED_REF (a {{ref}} whose producer never yielded an id),
 *   TIMEOUT_WRITE (the write may already have committed — re-running risks
 *   a duplicate financial document).
 * - Taxonomy families flagged retryable:false (see errorTaxonomy PATTERNS):
 *   state-machine refusals, posted-document guards, duplicates, locked
 *   periods, permission denials. Repeating the same call changes nothing.
 */
export const PERMANENT_ITEM_ERROR_CODES: ReadonlySet<string> = new Set([
  'UNRESOLVED_REF',
  'TIMEOUT_WRITE',
  'INVALID_STATUS_TRANSITION',
  'DOCUMENT_NOT_DRAFT',
  'DOCUMENT_HAS_CHILDREN',
  'DUPLICATE_DOCUMENT',
  'PERIOD_LOCKED',
  'PERMISSION_DENIED',
]);

/** Minimal failed-item shape — structural so callers pass DB rows directly. */
export interface FailedItemInfo {
  seq: number;
  toolName: string;
  label?: string | null;
  lastError?: string | null;
  errorCode?: string | null;
}

export interface FailedPartition {
  /** Failed items worth re-running (transient/unknown errors). */
  retryable: FailedItemInfo[];
  /** Failed items a re-run reproduces verbatim — need user correction first. */
  permanent: FailedItemInfo[];
}

/**
 * Split failed items by whether a resume can help them. Code-first: worker
 * rows always carry error_code; legacy rows with a NULL code keep today's
 * behavior (treated retryable — never refuse a resume we cannot judge).
 */
export function partitionFailedItems(failed: FailedItemInfo[]): FailedPartition {
  const retryable: FailedItemInfo[] = [];
  const permanent: FailedItemInfo[] = [];
  for (const it of failed) {
    const code = (it.errorCode || '').trim();
    if (code && PERMANENT_ITEM_ERROR_CODES.has(code)) permanent.push(it);
    else retryable.push(it);
  }
  return { retryable, permanent };
}

export type ResumePlan =
  | { action: 'retry-and-run' }
  | { action: 'refuse-permanent'; message: string };

/**
 * Decide what a resume should do for a batch with failures. When EVERY
 * failed item is permanent, requeueing only burns a worker cycle to land on
 * the identical partial state — refuse honestly with per-item reasons and
 * fixes instead. Partial permanent + partial retryable still resumes (the
 * retryable ones can progress); the permanent ones will re-fail with their
 * guidance visible on the card.
 */
export function planBatchResume(failed: FailedItemInfo[]): ResumePlan {
  if (failed.length === 0) return { action: 'retry-and-run' };
  const { retryable, permanent } = partitionFailedItems(failed);
  if (retryable.length > 0) return { action: 'retry-and-run' };
  return { action: 'refuse-permanent', message: describePermanentFailures(permanent) };
}

/**
 * Honest Arabic refusal: what failed permanently, WHY re-running cannot fix
 * it, and WHAT TO DO instead — per item, using the taxonomy guidance where
 * the code maps to it.
 */
export function describePermanentFailures(permanent: FailedItemInfo[]): string {
  const lines = permanent.slice(0, 8).map((it) => {
    const head = `#${it.seq + 1} ${it.toolName}${it.label ? ` — ${it.label}` : ''}`;
    const err = (it.lastError || '').trim();
    const hint = permanentFixHint(it.errorCode, err);
    return `${head}\nالسبب: ${err || 'خطأ غير موثّق'}\nالإجراء: ${hint}`;
  });
  const rest = permanent.length > 8 ? `\n… و ${permanent.length - 8} عناصر أخرى بنفس الحالة` : '';
  return [
    `تعذّر الاستئناف التلقائي — ${permanent.length} عنصراً فشلت بأخطاء دائمة: إعادة التشغيل ستعيد نفس الفشل حرفياً. صحّح ما يلي أولاً ثم أنشئ دفعة جديدة أو نفّذ منفرداً:`,
    ...lines,
  ].join('\n') + rest;
}

function permanentFixHint(code: string | null | undefined, rawError: string): string {
  const c = (code || '').trim();
  if (c === 'UNRESOLVED_REF') {
    return 'هذا العنصر يعتمد على مخرجات عنصر سابق ({{ref}}) لم ينتج معرفاً — غالباً لأن العنصر الأب فشل. أصلح الأب أولاً (نفّذه منفرداً وتحقق من نتيجته) أو أعد بناء الدفعة بترتيب صحيح عبر after.';
  }
  if (c === 'TIMEOUT_WRITE') {
    return 'انتهت المهلة أثناء كتابة — الكتابة ربما نُفذت فعلاً في القاعدة. تحقق من وجود المستند عبر أدوات البحث قبل أي إعادة: إعادة التنفيذ قد تخلق مستنداً مكرراً.';
  }
  // Taxonomy-covered codes: reuse the engine's own guidance (single source —
  // errorTaxonomy is pure and imports nothing from this module, so no cycle).
  const hint = classifyToolError(rawError).fixHint;
  return hint || 'راجع سبب الخطأ أعلاه وصحّح المعطيات (معرف/حالة/صلاحية) ثم أعد المحاولة منفرداً.';
}

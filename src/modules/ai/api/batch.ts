import { aiApi } from './index';
import { useAppStore } from '@/core/store';
import { useAuthStore } from '@/modules/auth/store';
import { useAiStore } from '../store';
import { resolveBatchItems, resolveAppendItems, partitionFailedItems, type BatchItemInput } from '../engine/batchQueue';
import { isPostingTool } from '../engine/postGate';
import { getTool } from '../tools/registry';
import { canExecute } from '../engine/toolExecutor';
import type { JobBatchDetail, JobBatchItemInput, JobBatchSummary } from './batchTypes';

/**
 * Renderer client for the AI job queue.
 *
 * Batches group many tool calls under ONE user approval. Items are
 * DAG-validated client-side (fail fast, Arabic errors) before anything is
 * written; per-item RBAC is enforced twice — once here at enqueue (honest
 * upfront error) and again by executeToolCall inside the worker.
 */

export interface EnqueueBatchOptions {
  title?: string;
  kind?: string;
  items: BatchItemInput[];
  /** Declared item total of the originating request (completeness check). */
  expectedCount?: number;
  /** Hash of the originating user request (re-entry twin guard). */
  requestHash?: string;
  /** Phase-24: explicit posting intent of the originating request. */
  postRequested?: boolean;
}

function currentContext(): { companyId: string; userId: string } | null {
  const companyId = useAppStore.getState().activeCompany?.id;
  const userId = useAuthStore.getState().user?.id;
  if (!companyId || !userId) return null;
  return { companyId, userId };
}

export interface BatchContextOverride {
  companyId?: string;
  userId?: string;
}

function resolveContext(override?: BatchContextOverride): { companyId: string; userId: string } | null {
  if (override?.companyId && override?.userId) {
    return { companyId: override.companyId, userId: override.userId };
  }
  return currentContext();
}

/**
 * Every item must name a registered WRITE tool the user is allowed to run.
 * Fail fast here instead of discovering it 40 items into the run (shared by
 * one-shot enqueue and draft appends — same wall, same messages).
 */
function validateBatchItems(items: BatchItemInput[], postRequested?: boolean): string | null {
  for (let i = 0; i < items.length; i++) {
    const tool = getTool(items[i].tool);
    if (!tool) return `العنصر ${i}: أداة غير معروفة ${items[i].tool}`;
    if (tool.dangerLevel === 'read') {
      return `العنصر ${i}: ${items[i].tool} أداة قراءة — الدفعات للعمليات الكتابية فقط`;
    }
    // POST GATE at the client wall (Phase-24): a batch whose originating
    // request did not explicitly ask to post must not even CONTAIN posting
    // items — failing here (before approval) beats failing mid-run. The
    // executor + worker re-check authoritatively from persisted intent.
    if (!postRequested && isPostingTool(tool)) {
      return `العنصر ${i}: ${items[i].tool} أداة ترحيل — والترحيل ممنوع ما لم يطلبه المستخدم صراحة في أمره. أعد الإرسال بأدوات الإنشاء فقط (مسودات)`;
    }
    if (!canExecute(tool)) {
      return `العنصر ${i}: ليس لديك صلاحية ${tool.permission} للأداة ${tool.name}`;
    }
    if (!items[i].args || typeof items[i].args !== 'object') {
      return `العنصر ${i}: الوسائط args يجب أن تكون كائناً`;
    }
  }
  return null;
}

export async function enqueueBatch(
  opts: EnqueueBatchOptions & BatchContextOverride,
): Promise<{
  success: boolean;
  data?: { batchId: string; total: number; inserted: number; deduped: number };
  error?: string;
}> {
  const ctx = resolveContext(opts);
  if (!ctx) return { success: false, error: 'لا توجد شركة نشطة أو مستخدم مسجل' };
  if (opts.items.length === 0) return { success: false, error: 'الدفعة فارغة — لا توجد عناصر للتنفيذ' };
  const invalid = validateBatchItems(opts.items, opts.postRequested);
  if (invalid) return { success: false, error: invalid };

  const resolved = resolveBatchItems(opts.items);
  if (!resolved.ok) return { success: false, error: resolved.error };

  const payloadItems: JobBatchItemInput[] = resolved.items.map((it) => ({
    tool_name: it.tool,
    args: it.args,
    after_seq: it.afterSeq,
    // Phase-23: full edge set (after + every ref producer) — the core
    // persists these to ai_job_item_deps; after_seq alone was lossy.
    ...(it.dependsOn.length > 0 ? { depends_on: { seqs: it.dependsOn } } : {}),
    idempotency_key: it.idempotencyKey,
    label: it.label,
    ref: it.ref,
  }));

  const sessionId = useAiStore.getState().sessionId;
  const res = await aiApi.batchCreate({
    companyId: ctx.companyId,
    userId: ctx.userId,
    title: opts.title?.slice(0, 200) ?? null,
    kind: opts.kind?.slice(0, 40) ?? 'mixed',
    sessionId,
    status: 'pending',
    expectedCount: opts.expectedCount ?? resolved.items.length,
    requestHash: opts.requestHash ?? null,
    postRequested: opts.postRequested === true,
    items: payloadItems,
  });
  if (!res.success || !res.data) return { success: false, error: res.error || 'فشل إنشاء الدفعة' };
  // P2: surface dedup honestly — intra-payload idempotency collisions drop
  // duplicates (ON CONFLICT DO NOTHING); total/inserted now both reflect the
  // DEDUPED count from the transports, and `deduped` tells the model how
  // many of its items were exact duplicates.
  const inserted = res.data.inserted ?? res.data.total;
  return { success: true, data: { batchId: res.data.batchId, total: res.data.total, inserted, deduped: Math.max(0, opts.items.length - inserted) } };
}

export interface PlanBatchOptions {
  title?: string;
  kind?: string;
  /** Declared item total of the originating user request (completeness). */
  expectedCount?: number;
  /** Hash of the originating user request (re-entry twin guard). */
  requestHash?: string;
  /** Phase-24: explicit posting intent of the originating request. */
  postRequested?: boolean;
}

/**
 * Phase-23 plan→append→commit, step 1: create an empty DRAFT batch.
 * Nothing executes from a draft — execution requires commitBatch, which
 * the user approves with the full staged plan on the card.
 */
export async function planBatch(
  opts: PlanBatchOptions & BatchContextOverride,
): Promise<{ success: boolean; data?: { batchId: string }; error?: string }> {
  const ctx = resolveContext(opts);
  if (!ctx) return { success: false, error: 'لا توجد شركة نشطة أو مستخدم مسجل' };
  const sessionId = useAiStore.getState().sessionId;
  const res = await aiApi.batchCreate({
    companyId: ctx.companyId,
    userId: ctx.userId,
    title: opts.title?.slice(0, 200) ?? null,
    kind: opts.kind?.slice(0, 40) ?? 'mixed',
    sessionId,
    status: 'draft',
    expectedCount: opts.expectedCount ?? null,
    requestHash: opts.requestHash ?? null,
    postRequested: opts.postRequested === true,
    items: [],
  });
  if (!res.success || !res.data) return { success: false, error: res.error || 'فشل إنشاء المسودة' };
  return { success: true, data: { batchId: res.data.batchId } };
}

export interface AppendBatchOptions {
  batchId: string;
  items: BatchItemInput[];
  /**
   * Phase-24: posting intent override for validation ONLY. The batch's
   * PERSISTED intent is authoritative — appendBatch re-reads it from the
   * header and uses the stricter of (persisted, passed) so a caller can
   * never widen a draft's posting rights after planning.
   */
  postRequested?: boolean;
}

/**
 * Phase-23, step 2: stage more items into a draft (repeatable, each call a
 * modest model-emitted chunk — no single call ever needs to carry the
 * whole list). Resolution against the draft index happens here (dedupe +
 * dependency translation); the shared core re-validates authoritatively.
 */
export async function appendBatch(
  opts: AppendBatchOptions & BatchContextOverride,
): Promise<{
  success: boolean;
  data?: { appended: number; deduped: number; total: number; firstSeq: number };
  error?: string;
}> {
  const ctx = resolveContext(opts);
  if (!ctx) return { success: false, error: 'لا توجد شركة نشطة أو مستخدم مسجل' };
  if (opts.items.length === 0) return { success: false, error: 'لا توجد عناصر للإلحاق' };
  // Phase-24: the draft header's persisted intent is authoritative for
  // appends (stricter-wins against any caller-passed flag) — read it
  // BEFORE validating so a no-posting draft can never gain posting items.
  const headerRes = await aiApi.batchGet(ctx.companyId, ctx.userId, opts.batchId);
  if (!headerRes.success || !headerRes.data) {
    return { success: false, error: headerRes.error || 'تعذّر قراءة ترويسة الدفعة' };
  }
  const persistedPost = headerRes.data.postRequested === true;
  const effectivePost = persistedPost && opts.postRequested === true;
  const invalid = validateBatchItems(opts.items, effectivePost);
  if (invalid) return { success: false, error: invalid };

  const idx = await aiApi.batchIndex(ctx.companyId, ctx.userId, opts.batchId);
  if (!idx.success || !idx.data) return { success: false, error: idx.error || 'تعذّر قراءة فهرس الدفعة' };
  const resolved = resolveAppendItems(opts.items, idx.data);
  if (!resolved.ok) return { success: false, error: resolved.error };
  if (resolved.items.length === 0) {
    return {
      success: true,
      data: { appended: 0, deduped: resolved.deduped, total: idx.data.length, firstSeq: resolved.baseSeq },
    };
  }
  const payloadItems: JobBatchItemInput[] = resolved.items.map((it) => ({
    tool_name: it.tool,
    args: it.args,
    after_seq: it.afterSeq,
    depends_on: it.dependsOn,
    idempotency_key: it.idempotencyKey,
    label: it.label,
    ref: it.ref,
  }));
  const res = await aiApi.batchAppend({
    companyId: ctx.companyId,
    userId: ctx.userId,
    batchId: opts.batchId,
    items: payloadItems,
  });
  if (!res.success || !res.data) return { success: false, error: res.error || 'فشل إلحاق العناصر' };
  return {
    success: true,
    data: {
      appended: res.data.appended,
      deduped: resolved.deduped + (res.data.deduped ?? 0),
      total: res.data.total,
      firstSeq: res.data.firstSeq,
    },
  };
}

/**
 * Phase-23, step 3: seal a draft (draft → pending). The approval card for
 * ai.commit_batch fires BEFORE this executes (write-tool confirmation), so
 * the human always sees the full staged plan first.
 */
export async function commitBatch(
  batchId: string,
  override?: BatchContextOverride,
): Promise<{ success: boolean; data?: { total: number; expectedCount: number | null }; error?: string }> {
  const ctx = resolveContext(override);
  if (!ctx) return { success: false, error: 'لا توجد شركة نشطة أو مستخدم مسجل' };
  const res = await aiApi.batchCommit({ companyId: ctx.companyId, userId: ctx.userId, batchId });
  if (!res.success || !res.data) return { success: false, error: res.error || 'فشل اعتماد الدفعة' };
  return { success: true, data: { total: res.data.total, expectedCount: res.data.expectedCount } };
}

export async function getBatch(batchId: string, override?: BatchContextOverride): Promise<{
  success: boolean;
  data?: JobBatchDetail;
  error?: string;
}> {
  const ctx = resolveContext(override);
  if (!ctx) return { success: false, error: 'لا توجد شركة نشطة أو مستخدم مسجل' };
  const res = await aiApi.batchGet(ctx.companyId, ctx.userId, batchId);
  if (!res.success || !res.data) return { success: false, error: res.error || 'الدفعة غير موجودة' };
  return { success: true, data: res.data };
}

export async function listBatches(status?: string, override?: BatchContextOverride): Promise<{
  success: boolean;
  data?: JobBatchSummary[];
  error?: string;
}> {
  const ctx = resolveContext(override);
  if (!ctx) return { success: false, error: 'لا توجد شركة نشطة أو مستخدم مسجل' };
  const res = await aiApi.batchList(ctx.companyId, ctx.userId, status);
  if (!res.success || !res.data) return { success: false, error: res.error || 'فشل جلب الدفعات' };
  return { success: true, data: res.data };
}

/** Crash recovery pass — fails stale running items, skips their dependents. */
export async function recoverBatch(
  batchId: string,
  override?: BatchContextOverride,
): Promise<{ success: boolean; data?: { recoveredFailed: number; recoveredSkipped: number; finalStatus: string | null }; error?: string }> {
  const ctx = resolveContext(override);
  if (!ctx) return { success: false, error: 'لا توجد شركة نشطة أو مستخدم مسجل' };
  const res = await aiApi.batchRecover(ctx.companyId, ctx.userId, batchId);
  if (!res.success || !res.data) return { success: false, error: res.error || 'فشل استرداد الدفعة' };
  return { success: true, data: res.data };
}

export interface BatchResumePreflight {
  resumable: boolean;
  status?: string;
  reason?: string;
  pendingItems?: number;
  retryableFailed?: number;
}

/**
 * Is there ACTUALLY something to resume in this batch? Shared by the chat
 * preflight (before minting a resume confirmation card) and the resumable
 * banner. A batch that is done/cancelled/draft, or terminal with nothing
 * queued and no retryable failures, is NOT resumable — offering "resume"
 * for it produced phantom resume cards/lists with nothing behind them.
 */
export async function preflightResumeBatch(
  batchId: string,
  override?: BatchContextOverride,
): Promise<BatchResumePreflight> {
  const ctx = resolveContext(override);
  if (!ctx) return { resumable: false, reason: 'لا توجد شركة نشطة أو مستخدم مسجل' };
  if (!batchId) return { resumable: false, reason: 'batchId مطلوب — استخدم ai.batch_status لعرض الدفعات' };
  let res: Awaited<ReturnType<typeof aiApi.batchGet>> | null = null;
  try {
    res = (await aiApi.batchGet(ctx.companyId, ctx.userId, batchId)) ?? null;
  } catch {
    res = null;
  }
  if (!res || !res.success || !res.data) {
    return { resumable: false, reason: res?.error || 'الدفعة غير موجودة — لا يوجد ما يُستأنف' };
  }
  const d = res.data;
  if (d.status === 'done') return { resumable: false, status: d.status, reason: 'الدفعة مكتملة أصلاً — لا شيء لاستئنافه' };
  if (d.status === 'cancelled') return { resumable: false, status: d.status, reason: 'الدفعة ملغاة — أنشئ دفعة جديدة بدلاً من ذلك' };
  if (d.status === 'draft') {
    return { resumable: false, status: d.status, reason: 'الدفعة مسودة لم تُعتمد بعد — أكمل الإلحاق بـ ai.append_batch ثم اعتمدها بـ ai.commit_batch (ليست قابلة للاستئناف)' };
  }
  const items = d.items ?? [];
  const pendingItems = items.filter((i) => i.status === 'queued' || i.status === 'running').length;
  const failed = items.filter((i) => i.status === 'failed');
  const { retryable } = partitionFailedItems(failed);
  if (d.status === 'pending') {
    if ((d.totalCount ?? items.length) === 0) return { resumable: false, status: d.status, reason: 'الدفعة فارغة — لا شيء لتشغيله' };
    return { resumable: true, status: d.status, pendingItems: Math.max(pendingItems, d.totalCount ?? items.length), retryableFailed: retryable.length };
  }
  if (pendingItems === 0 && retryable.length === 0) {
    const why = failed.length > 0
      ? 'لا جديد للاستئناف — الفاشل بأخطاء دائمة تحتاج تصحيحاً أولاً'
      : 'لا جديد للاستئناف — لا عناصر معلقة ولا فشل قابل لإعادة المحاولة';
    return { resumable: false, status: d.status, reason: why };
  }
  return { resumable: true, status: d.status, pendingItems, retryableFailed: retryable.length };
}

/**
 * Batches that can ACTUALLY be resumed after a restart: running/paused/pending
 * with pending work, or a RECENT partial batch with retryable failures.
 * Drafts are deliberately excluded — a draft was never approved and cannot be
 * "resumed" (resumeBatch refuses it and points at append→commit); listing
 * them as resumable produced a resume banner/buttons with nothing to resume.
 * Old partials (>7 days) are history, not work.
 */
export async function findResumableBatches(): Promise<JobBatchSummary[]> {
  const running = await listBatches('running');
  const paused = await listBatches('paused');
  const pending = await listBatches('pending');
  const partial = await listBatches('partial');
  const weekAgo = Date.now() - 7 * 24 * 3600_000;
  const seen = new Map<string, JobBatchSummary>();
  for (const list of [running.data ?? [], paused.data ?? [], pending.data ?? []]) {
    for (const b of list) {
      if (!seen.has(b.id)) seen.set(b.id, b);
    }
  }
  for (const b of partial.data ?? []) {
    if (b.failedCount <= 0 || seen.has(b.id)) continue;
    const updated = new Date(b.updatedAt).getTime();
    if (Number.isFinite(updated) && updated >= weekAgo) seen.set(b.id, b);
  }
  const out: JobBatchSummary[] = [];
  for (const b of seen.values()) {
    if (b.status === 'pending' && (b.totalCount ?? 0) > 0) {
      out.push(b);
      continue;
    }
    // Verify real resumability (pending work / retryable failures) so the
    // banner never offers resume for a terminal or permanently-failed batch.
    const pre = await preflightResumeBatch(b.id);
    if (pre.resumable) out.push(b);
  }
  return out;
}

export function getBatchContext() {
  return currentContext();
}

async function setStatus(
  batchId: string,
  status: 'paused' | 'running' | 'cancelled',
  override?: BatchContextOverride,
): Promise<{ success: boolean; error?: string }> {
  const ctx = resolveContext(override);
  if (!ctx) return { success: false, error: 'لا توجد شركة نشطة أو مستخدم مسجل' };
  const res = await aiApi.batchSetStatus(ctx.companyId, ctx.userId, batchId, status);
  if (!res.success) return { success: false, error: res.error || 'فشل تحديث حالة الدفعة' };
  return { success: true };
}

/** Pause a running batch — the worker stops claiming; resume any time. */
export function pauseBatch(batchId: string, override?: BatchContextOverride) {
  return setStatus(batchId, 'paused', override);
}

/** Resume a paused batch. */
export function unpauseBatch(batchId: string, override?: BatchContextOverride) {
  return setStatus(batchId, 'running', override);
}

/** Cancel a batch — queued/running items park as skipped. */
export function cancelBatch(batchId: string, override?: BatchContextOverride) {
  return setStatus(batchId, 'cancelled', override);
}

/**
 * تصفير الطابور العام: إلغاء كل الدفعات الحية (بانتظار/تنفيذ/إيقاف) مع
 * ركن معلقها، وإغلاق الدفعات المتعثرة (partial). سجلات المنفذ/الفاشل تبقى
 * للمراجعة — تنتهي فقط قابليتها للاستئناف.
 */
export async function clearQueue(
  override?: BatchContextOverride,
): Promise<{
  success: boolean;
  data?: { cancelled: number; skipped: number; cleared: number };
  error?: string;
}> {
  const ctx = resolveContext(override);
  if (!ctx) return { success: false, error: 'لا توجد شركة نشطة أو مستخدم مسجل' };
  const res = await aiApi.batchClear(ctx.companyId, ctx.userId);
  if (!res.success || !res.data) return { success: false, error: res.error || 'فشل تصفير الطابور' };
  return { success: true, data: res.data };
}

/** Requeue failed items of a partial batch (attempts reset). */
export async function retryFailedBatch(
  batchId: string,
  override?: BatchContextOverride,
): Promise<{ success: boolean; data?: { requeued: number }; error?: string }> {
  const ctx = resolveContext(override);
  if (!ctx) return { success: false, error: 'لا توجد شركة نشطة أو مستخدم مسجل' };
  const res = await aiApi.batchRetryFailed(ctx.companyId, ctx.userId, batchId);
  if (!res.success || !res.data) return { success: false, error: res.error || 'فشل إعادة العناصر الفاشلة' };
  return { success: true, data: res.data };
}

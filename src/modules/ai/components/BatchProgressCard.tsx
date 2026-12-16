import { memo, useCallback, useEffect, useRef, useState } from 'react';
import { AlertTriangle, CheckCircle2, ChevronDown, ChevronUp, ListChecks, Loader2, Pause, Play, RotateCcw, XCircle } from 'lucide-react';
import { useTranslation } from '@/core/i18n/useTranslation';
import { useToastStore } from '@/core/store/toastStore';
import { cn } from '@/core/utils';
import {
  cancelBatch,
  getBatch,
  listBatches,
  pauseBatch,
  retryFailedBatch,
  unpauseBatch,
} from '../api/batch';
import type { JobBatchDetail, JobBatchItem, JobBatchStatus, JobBatchSummary } from '../api/batchTypes';
import { isTerminalBatchStatus } from '../engine/batchQueue';

function itemDot(status: JobBatchItem['status']): string {
  switch (status) {
    case 'done': return 'bg-success-500';
    case 'failed': return 'bg-danger-500';
    case 'running': return 'bg-info-500 animate-pulse';
    case 'skipped': return 'bg-zinc-300 dark:bg-zinc-600';
    case 'queued': return 'bg-zinc-300 dark:bg-zinc-600';
  }
}

/**
 * Live batch progress card (Package D).
 *
 * Rendered under any tool card carrying a batchId (enqueue/resume approvals
 * and resumed runs). Polls the header every 3s while the batch is active —
 * terminal batches render once and stop. Actions hit the same ai:batch-*
 * channels the worker uses (pause/resume/cancel/retry-failed).
 */

const TERMINAL: ReadonlySet<JobBatchStatus> = new Set(['done', 'partial', 'cancelled']);

// ─── Phase-1: one shared header poller for every mounted card ───────────────
// Previously each card ran its own sequential 3s loop and called listBatches()
// independently — five visible cards meant five identical header reads per
// tick over the same IPC/PGlite surface. One module-level loop now fetches the
// headers once and fans them out; per-card detail reloads (terminal flip /
// new failures) stay local. Sequential scheduling and hidden-tab skipping are
// preserved from the per-card loop.
type BatchHeaderListener = (header: JobBatchSummary | null, transportError: boolean) => void;
const batchHeaderListeners = new Map<string, Set<BatchHeaderListener>>();
let batchHeaderTimer: ReturnType<typeof setTimeout> | null = null;
let batchHeaderPolling = false;

function scheduleBatchHeaderPoll() {
  if (batchHeaderTimer || batchHeaderListeners.size === 0) return;
  batchHeaderTimer = setTimeout(() => {
    batchHeaderTimer = null;
    void pollBatchHeaders();
  }, 3000);
}

async function pollBatchHeaders() {
  if (batchHeaderPolling) return;
  batchHeaderPolling = true;
  try {
    if (typeof document !== 'undefined' && document.hidden) return;
    let byId: Map<string, JobBatchSummary> | null = null;
    let transportError = false;
    try {
      const res = await listBatches();
      if (res.success && res.data) {
        byId = new Map(res.data.map((b) => [b.id, b]));
      } else {
        transportError = true;
      }
    } catch {
      transportError = true;
    }
    for (const [batchId, listeners] of [...batchHeaderListeners.entries()]) {
      const header = byId?.get(batchId) ?? null;
      for (const listener of [...listeners]) {
        try {
          listener(header, transportError);
        } catch { /* one card's handler must not starve the others */ }
      }
    }
  } finally {
    batchHeaderPolling = false;
    scheduleBatchHeaderPoll();
  }
}

function subscribeBatchHeader(batchId: string, listener: BatchHeaderListener): () => void {
  let set = batchHeaderListeners.get(batchId);
  if (!set) {
    set = new Set();
    batchHeaderListeners.set(batchId, set);
  }
  set.add(listener);
  scheduleBatchHeaderPoll();
  return () => {
    set?.delete(listener);
    if (set && set.size === 0) batchHeaderListeners.delete(batchId);
    if (batchHeaderListeners.size === 0 && batchHeaderTimer) {
      clearTimeout(batchHeaderTimer);
      batchHeaderTimer = null;
    }
  };
}

function statusStyle(status: JobBatchStatus): string {
  switch (status) {
    case 'done': return 'text-success-700 dark:text-success-300 bg-success-50 dark:bg-success-900/20';
    case 'partial': return 'text-gold-700 dark:text-gold-300 bg-gold-50 dark:bg-gold-900/20';
    case 'cancelled': return 'text-zinc-500 dark:text-zinc-400 bg-zinc-100 dark:bg-zinc-800';
    case 'paused': return 'text-gold-700 dark:text-gold-300 bg-gold-50 dark:bg-gold-900/20';
    case 'running': return 'text-info-700 dark:text-info-300 bg-info-50 dark:bg-info-900/20';
    case 'pending': return 'text-zinc-500 dark:text-zinc-400 bg-zinc-100 dark:bg-zinc-800';
    case 'draft': return 'text-violet-700 dark:text-violet-300 bg-violet-50 dark:bg-violet-900/20';
  }
}

export const BatchProgressCard = memo(function BatchProgressCard({ batchId }: { batchId: string }) {
  const { t } = useTranslation();
  const addToast = useToastStore((s) => s.addToast);
  const [detail, setDetail] = useState<JobBatchDetail | null>(null);
  const [failed, setFailed] = useState(false);
  const [busy, setBusy] = useState<string | null>(null);
  const [showTasks, setShowTasks] = useState(false);

  const load = useCallback(async () => {
    const res = await getBatch(batchId);
    if (res.success && res.data) {
      setDetail(res.data);
      setFailed(false);
      lastSeenRef.current = { status: res.data.status, failedCount: res.data.failedCount };
    } else {
      setFailed(true);
    }
  }, [batchId]);

  useEffect(() => {
    void load();
  }, [load]);

  // Last header state seen — drives "fetch full detail only when something
  // worth showing changed" decisions in the header poll below.
  const lastSeenRef = useRef<{ status: JobBatchStatus; failedCount: number } | null>(null);

  /** Merge header counts/status into the rendered detail (no items churn). */
  const mergeHeader = useCallback((h: JobBatchSummary) => {
    setDetail((prev) => {
      if (!prev) return prev;
      if (
        prev.status === h.status &&
        prev.doneCount === h.doneCount &&
        prev.failedCount === h.failedCount &&
        prev.skippedCount === h.skippedCount &&
        prev.totalCount === h.totalCount
      ) {
        return prev; // no visible change — skip the re-render entirely
      }
      return {
        ...prev,
        status: h.status,
        totalCount: h.totalCount,
        doneCount: h.doneCount,
        failedCount: h.failedCount,
        skippedCount: h.skippedCount,
        updatedAt: h.updatedAt,
      };
    });
  }, []);

  const active = detail !== null && !isTerminalBatchStatus(detail.status) && !TERMINAL.has(detail.status);
  useEffect(() => {
    if (!active) return;
    let cancelled = false;
    // Header-only polling via the shared module loop (above): the full
    // detail (every item WITH its args JSON) is not re-parsed every tick —
    // only the header merges live, and full detail reloads when something
    // worth displaying changed (new failures, terminal flip).
    const onHeader = async (found: JobBatchSummary | null, transportError: boolean) => {
      if (cancelled) return;
      try {
        if (transportError) {
          // P2: listBatches/load rejections (PG unreachable) become the
          // card's honest failed state, never an unhandled rejection.
          setFailed(true);
          return;
        }
        if (!found) {
          await load(); // fell out of the LIMIT-20 window — full read fallback
          return;
        }
        const prev = lastSeenRef.current;
        mergeHeader(found);
        lastSeenRef.current = { status: found.status, failedCount: found.failedCount };
        if (
          (!prev || !isTerminalBatchStatus(prev.status)) &&
          isTerminalBatchStatus(found.status)
        ) {
          await load(); // terminal flip — final items paint once
        } else if (prev && found.failedCount > prev.failedCount) {
          await load(); // new failures — refresh the error texts
        }
      } catch {
        if (!cancelled) setFailed(true);
      }
    };
    const unsubscribe = subscribeBatchHeader(batchId, onHeader);
    return () => {
      cancelled = true;
      unsubscribe();
    };
  }, [active, load, mergeHeader, batchId]);

  const act = useCallback(async (name: string, fn: () => Promise<{ success: boolean; error?: string }>) => {
    setBusy(name);
    try {
      const res = await fn();
      // P2 fix: an unsuccessful action used to look identical to success
      // (busy spinner cleared, nothing said). Surface the honest error.
      if (!res.success) setFailed(true);
      await load();
    } catch {
      setFailed(true);
    } finally {
      setBusy(null);
    }
  }, [load]);

  /**
   * Full resume for a TERMINAL partial batch (failed items, worker gone).
   * Unlike the bare `retryFailedBatch` requeue, this runs the engine's whole
   * resume flow (permanent-failure honesty check → requeue → live worker),
   * so the button actually completes the batch instead of parking it in
   * 'running' with no driver. Engine import is dynamic: chatEngine is heavy
   * and the card must stay light for list rendering.
   */
  const resumeTerminal = useCallback(async () => {
    setBusy('resume');
    try {
      const { getChatEngine } = await import('../engine/chatEngine');
      const res = await getChatEngine().resumeBatchById(batchId);
      if (!res.started) {
        // The engine posted the full reason to the chat; toast a pointer.
        addToast('error', t('ai.batch.resumeBlocked', { default: 'تعذّر الاستئناف — راجع التفاصيل في الدردشة' }));
      }
      await load();
    } catch {
      setFailed(true);
    } finally {
      setBusy(null);
    }
  }, [batchId, load, addToast, t]);

  if (failed && !detail) {
    return (
      <div className="text-xs text-danger-600 dark:text-danger-400 flex items-center gap-1.5">
        <AlertTriangle size={13} />
        {t('ai.batch.loadError')}
      </div>
    );
  }
  if (!detail) {
    return (
      <div className="text-xs text-zinc-400 dark:text-zinc-500 flex items-center gap-1.5">
        <Loader2 size={13} className="animate-spin" />
        {t('ai.batch.progress')}…
      </div>
    );
  }

  const total = Math.max(1, detail.totalCount);
  const donePct = Math.min(100, Math.round((detail.doneCount / total) * 100));
  const failedItems = (detail.items ?? []).filter((i) => i.status === 'failed').slice(0, 3);

  const btn =
    'inline-flex items-center gap-1 px-2.5 py-1.5 text-xs font-medium rounded-xl border transition-all active:scale-95 disabled:opacity-50';

  return (
    <div className="w-full rounded-2xl border border-zinc-200 dark:border-zinc-700 bg-white dark:bg-zinc-800/60 p-3 space-y-2.5">
      <div className="flex items-center justify-between gap-2">
        <span className="text-xs font-semibold text-zinc-700 dark:text-zinc-200 truncate">
          {detail.title || t('ai.batch.progress')}
        </span>
        <span className={cn('text-[11px] font-medium px-2 py-0.5 rounded-full flex-shrink-0', statusStyle(detail.status))}>
          {t(`ai.batch.status_${detail.status}`)}
        </span>
      </div>

      <div
        className="h-2 rounded-full bg-zinc-100 dark:bg-zinc-700 overflow-hidden"
        role="progressbar"
        aria-valuenow={donePct}
        aria-valuemin={0}
        aria-valuemax={100}
      >
        <div
          className={cn(
            'h-full rounded-full transition-all',
            detail.status === 'done' ? 'bg-success-500' : detail.failedCount > 0 ? 'bg-gold-500' : 'bg-primary-500'
          )}
          style={{ width: `${donePct}%` }}
        />
      </div>

      <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-[11px] text-zinc-500 dark:text-zinc-400">
        <span className="inline-flex items-center gap-1">
          <CheckCircle2 size={12} className="text-success-500" />
          {t('ai.batch.done')} {detail.doneCount}
        </span>
        {/* Phase-23 completeness: declared total vs staged — the shortfall
            that used to vanish silently is now on the card itself. */}
        {detail.expectedCount !== null && (
          <span className={cn('inline-flex items-center gap-1', detail.expectedCount > detail.totalCount ? 'text-danger-600 dark:text-danger-400 font-medium' : '')}>
            {t('ai.batch.expected')} {detail.expectedCount}
            {detail.expectedCount > detail.totalCount ? ` — ${t('ai.batch.missing', { default: 'ينقص' })} ${detail.expectedCount - detail.totalCount}` : ''}
          </span>
        )}
        {detail.failedCount > 0 && (
          <span className="inline-flex items-center gap-1">
            <XCircle size={12} className="text-danger-500" />
            {t('ai.batch.failed')} {detail.failedCount}
          </span>
        )}
        {detail.skippedCount > 0 && (
          <span>{t('ai.batch.skipped')} {detail.skippedCount}</span>
        )}
        <span>{t('ai.batch.remaining')} {Math.max(0, detail.totalCount - detail.doneCount - detail.failedCount - detail.skippedCount)}</span>
      </div>

      {failedItems.length > 0 && (
        <ul className="space-y-1">
          {failedItems.map((i) => (
            <li key={i.id} className="text-[11px] text-danger-600 dark:text-danger-400 truncate" title={i.lastError ?? ''}>
              #{i.seq} {i.toolName}: {i.lastError || t('ai.card.unknown')}
            </li>
          ))}
        </ul>
      )}

      {/* Task list with per-item states — "what runs and what happened" */}
      {(detail.items ?? []).length > 0 && (
        <div className="border-t border-zinc-100 dark:border-zinc-700/60 pt-2">
          <button
            onClick={() => {
              // Opening the list needs per-item states the header poll
              // deliberately skips — fetch full detail on demand.
              if (!showTasks) void load();
              setShowTasks((v) => !v);
            }}
            className="w-full flex items-center gap-1.5 text-[11px] font-medium text-zinc-500 dark:text-zinc-400 hover:text-zinc-800 dark:hover:text-zinc-200"
            aria-expanded={showTasks}
          >
            <ListChecks size={12} />
            {t('ai.batch.tasks')} ({detail.items.length})
            <span className="ms-auto">
              {showTasks ? <ChevronUp size={12} /> : <ChevronDown size={12} />}
            </span>
          </button>
          {showTasks && (
            <ul className="mt-1.5 space-y-1 max-h-44 overflow-y-auto pe-0.5">
              {detail.items.map((i) => (
                <li
                  key={i.id}
                  className="flex items-start gap-1.5 text-[11px] text-zinc-600 dark:text-zinc-300"
                  title={i.status === 'failed' && i.lastError ? i.lastError : t(`ai.batch.item_${i.status}`)}
                >
                  <span className={cn('mt-1 w-1.5 h-1.5 rounded-full flex-shrink-0', itemDot(i.status))} aria-hidden="true" />
                  <span className="flex-1 min-w-0">
                    <span className="font-mono">#{i.seq + 1} {i.toolName}</span>
                    {i.label && <span className="text-zinc-500 dark:text-zinc-400"> — {i.label}</span>}
                    {i.status === 'failed' && i.lastError && (
                      <span className="block text-danger-600 dark:text-danger-400 truncate">{i.lastError}</span>
                    )}
                  </span>
                  <span className="flex-shrink-0 text-zinc-400 dark:text-zinc-500">{t(`ai.batch.item_${i.status}`)}</span>
                </li>
              ))}
            </ul>
          )}
        </div>
      )}

      {/* Phase-23: a draft is staged, never runnable — its card offers
          cancellation only; execution starts at ai.commit_batch approval. */}
      {detail.status === 'draft' && (
        <div className="flex flex-wrap gap-1.5 pt-0.5">
          <button
            className={cn(btn, 'border-danger-200 dark:border-danger-800 text-danger-600 dark:text-danger-400 hover:bg-danger-50 dark:hover:bg-danger-900/20')}
            disabled={busy !== null}
            onClick={() => void act('cancel', () => cancelBatch(batchId))}
          >
            {busy === 'cancel' ? <Loader2 size={12} className="animate-spin" /> : <XCircle size={12} />}
            {t('ai.batch.cancel')}
          </button>
        </div>
      )}

      {active && detail.status !== 'draft' && (
        <div className="flex flex-wrap gap-1.5 pt-0.5">
          {detail.status !== 'paused' ? (
            <button
              className={cn(btn, 'border-zinc-200 dark:border-zinc-700 text-zinc-600 dark:text-zinc-300 hover:bg-zinc-50 dark:hover:bg-zinc-700')}
              disabled={busy !== null}
              onClick={() => void act('pause', () => pauseBatch(batchId))}
            >
              {busy === 'pause' ? <Loader2 size={12} className="animate-spin" /> : <Pause size={12} />}
              {t('ai.batch.pause')}
            </button>
          ) : (
            <button
              className={cn(btn, 'border-primary-300 dark:border-primary-700 text-primary-700 dark:text-primary-300 hover:bg-primary-50 dark:hover:bg-primary-950/40')}
              disabled={busy !== null}
              onClick={() => void act('resume', () => unpauseBatch(batchId))}
            >
              {busy === 'resume' ? <Loader2 size={12} className="animate-spin" /> : <Play size={12} />}
              {t('ai.batch.resume')}
            </button>
          )}
          {detail.failedCount > 0 && (
            <button
              className={cn(btn, 'border-zinc-200 dark:border-zinc-700 text-zinc-600 dark:text-zinc-300 hover:bg-zinc-50 dark:hover:bg-zinc-700')}
              disabled={busy !== null}
              onClick={() => void act('retry', () => retryFailedBatch(batchId))}
            >
              {busy === 'retry' ? <Loader2 size={12} className="animate-spin" /> : <RotateCcw size={12} />}
              {t('ai.batch.retryFailed')}
            </button>
          )}
          <button
            className={cn(btn, 'border-danger-200 dark:border-danger-800 text-danger-600 dark:text-danger-400 hover:bg-danger-50 dark:hover:bg-danger-900/20')}
            disabled={busy !== null}
            onClick={() => void act('cancel', () => cancelBatch(batchId))}
          >
            {busy === 'cancel' ? <Loader2 size={12} className="animate-spin" /> : <XCircle size={12} />}
            {busy === 'cancel' ? t('ai.batch.cancelling') : t('ai.batch.cancel')}
          </button>
        </div>
      )}

      {/* Terminal partial with failures: the worker is gone, but the batch
          is resumable — offer the full resume (requeue + live worker), not
          just a requeue that parks it in 'running' with no driver. Phase-23:
          same for APPROVED-but-never-claimed 'pending' batches (approval
          already granted; the first claim flips pending→running itself). */}
      {!active && detail.status === 'pending' && (
        <div className="flex flex-wrap gap-1.5 pt-0.5">
          <button
            className={cn(btn, 'border-primary-300 dark:border-primary-700 text-primary-700 dark:text-primary-300 hover:bg-primary-50 dark:hover:bg-primary-950/40')}
            disabled={busy !== null}
            onClick={() => void resumeTerminal()}
          >
            {busy === 'resume' ? <Loader2 size={12} className="animate-spin" /> : <Play size={12} />}
            {t('ai.batch.resume')}
          </button>
        </div>
      )}

      {!active && detail.status === 'partial' && detail.failedCount > 0 && (
        <div className="flex flex-wrap gap-1.5 pt-0.5">
          <button
            className={cn(btn, 'border-primary-300 dark:border-primary-700 text-primary-700 dark:text-primary-300 hover:bg-primary-50 dark:hover:bg-primary-950/40')}
            disabled={busy !== null}
            onClick={() => void resumeTerminal()}
          >
            {busy === 'resume' ? <Loader2 size={12} className="animate-spin" /> : <RotateCcw size={12} />}
            {t('ai.batch.retryFailed')}
          </button>
        </div>
      )}
    </div>
  );
});

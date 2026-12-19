/**
 * batchAwait — run an approved batch to completion (Phase-10 extraction
 * from chatEngine.startBatchRun/reportBatchProgress).
 *
 * The single approval covers the whole batch: progress lands on the same
 * card/message, the final summary (named failures included) mirrors into
 * UI + LLM history, and the task ledger absorbs the outcome so "استمر"
 * builds on truth. All engine coupling arrives via BatchAwaitDeps — this
 * module owns no engine state, so the flow is unit-testable with fakes.
 */
import { runBatch, batchProgressLine } from './batchRunner';
import { aiApi } from '../api/index';
import { composeBatchFinalContent, completedKeysOf } from './batchQueue';
import type { JobBatchDetail } from '../api/batchTypes';
import type { TaskLedger } from './taskLedger';

export interface BatchAwaitDeps {
  companyId: string;
  userId: string;
  /** Recovery generation captured at call time. */
  epoch: number;
  /** Live recovery generation (abandon when it moves). */
  currentEpoch: () => number;
  shouldStop: () => boolean;
  touchProgress: () => void;
  hasCard: (messageId: string) => boolean;
  pinBatch: (messageId: string, batchId: string) => void;
  updateCard: (
    messageId: string,
    patch: { status?: 'executing' | 'success' | 'error'; resultSummary?: string; batchId?: string },
  ) => void;
  updateMessageContent: (messageId: string, content: string) => void;
  addMessage: (msg: { role: 'assistant'; kind: 'text' | 'error'; content: string }) => void;
  pushHistoryAssistant: (content: string) => void;
  ledger: TaskLedger;
}

/**
 * Report batch progress onto a message: the tool card when the message
 * carries one (approval flows), otherwise the message text itself
 * (resumed runs). Never both — the live BatchProgressCard shows substance.
 */
export function reportBatchProgress(
  deps: BatchAwaitDeps,
  messageId: string,
  status: 'executing' | 'success' | 'error',
  line: string,
): void {
  deps.touchProgress();
  if (deps.hasCard(messageId)) {
    deps.updateCard(messageId, { status, resultSummary: line });
  } else {
    deps.updateMessageContent(messageId, line);
  }
}

/**
 * Run a batch to completion after its single approval. Returns the final
 * detail so the caller (Batch-Await in resolveConfirmation) can feed the
 * true state to the model as the tool result. Stopping the whole engine
 * also stops the worker via shouldStop — the batch row stays resumable.
 */
export async function runBatchToCompletion(
  deps: BatchAwaitDeps,
  batchId: string,
  messageId: string,
): Promise<JobBatchDetail | null> {
  // Pin the batch to its card so MessageBubble renders the live progress
  // card (persisted inside tool_call JSONB — survives reloads). Resume
  // flows own a plain TEXT message (no toolCall) — guard first: an
  // unconditional updateToolCall on a text message either crashes or
  // silently drops the batchId pin (P2).
  if (deps.hasCard(messageId)) {
    deps.pinBatch(messageId, batchId);
  }
  try {
    const final = await runBatch(deps.companyId, deps.userId, batchId, {
      shouldStop: () => deps.shouldStop(),
      // Phase-23: heartbeat during rate-limit/backoff waits so the stall
      // watchdog never kills a healthy batch that is merely waiting.
      onWaitTick: () => deps.touchProgress(),
      onProgress: (detail) => {
        if (deps.epoch !== deps.currentEpoch()) return;
        reportBatchProgress(deps, messageId, 'executing', batchProgressLine(detail));
      },
    });
    if (deps.epoch !== deps.currentEpoch()) {
      // Phase-23 salvage: the turn was abandoned (watchdog/stop/reset)
      // mid-run. Items already executed must STILL enter the ledger's
      // duplicate guard — previously the epoch exit returned before
      // recordFromBatchDetail, so a resend of the same command happily
      // re-executed everything that had already landed. Best-effort
      // re-read; failures here must never sink the (already dead) cycle.
      void (async () => {
        try {
          const res = await aiApi.batchGet(deps.companyId, deps.userId, batchId);
          if (res.success && res.data) {
            deps.ledger.recordFromBatchDetail(res.data);
            deps.ledger.registerCompletedKeys(completedKeysOf(res.data));
          }
        } catch { /* best-effort salvage */ }
      })();
      return null;
    }
    if (!final) {
      deps.updateCard(messageId, { status: 'error', resultSummary: 'تعذّر قراءة حالة الدفعة' });
      return null;
    }
    const line = batchProgressLine(final);
    reportBatchProgress(
      deps,
      messageId,
      final.status === 'done' || final.status === 'partial' ? 'success' : 'error',
      line,
    );
    // Named failures in the message itself — composition in batchQueue.
    const finalContent = composeBatchFinalContent(final, line);
    // No duplicate bubble: the approval card already shows the progress/result
    // and the model receives the full batchOutcome tool result next. Adding a
    // separate assistant message here printed the same summary twice (card +
    // bubble + model reply) and injected an assistant turn BEFORE the pending
    // tool result, breaking the wire order. Resumed runs (no card) update the
    // existing progress message in place instead of appending a second one.
    if (!deps.hasCard(messageId)) {
      deps.updateMessageContent(messageId, finalContent);
      deps.pushHistoryAssistant(finalContent);
    }
    // Task ledger: finished batches enter memory with executed entities
    // and idempotency keys (same item verbatim never re-runs later).
    try {
      deps.ledger.recordFromBatchDetail(final);
      deps.ledger.registerCompletedKeys(completedKeysOf(final));
    } catch { /* memory is best-effort — never sink the cycle */ }
    return final;
  } catch (e) {
    if (deps.epoch !== deps.currentEpoch()) return null;
    const errorText = e instanceof Error ? e.message : String(e);
    reportBatchProgress(deps, messageId, 'error', errorText);
    deps.pushHistoryAssistant(errorText);
    return null;
  }
}
